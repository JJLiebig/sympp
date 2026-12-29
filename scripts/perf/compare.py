"""Compare the two Linux release binaries on copies of one disposable ledger.

After building both releases, run from the root with Python 3.11+ and Node on PATH.
  python3 scripts/perf/compare.py /tmp/comparison --pairs 10
  python3 scripts/perf/compare.py /tmp/with-git --pairs 10 --worktrees
The first command retains the existing missing-checkout recovery workload. The
second prepares real Git worktrees against a local remote. Both use the acceptance
watcher entry points to keep timed background passes from changing the inputs.
"""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import sqlite3
import subprocess
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
PERF = ROOT / "scripts/perf"
ELIXIR = ROOT / "elixir/_build/prod/rel/symphony_elixir/bin/symphony_elixir"
BLOOD = ROOT / "blood/bin/sympp"


def isolated(home):
    tools = home / "bin"
    tools.mkdir()
    for name in ("gh", "hc", "herdr", "codex", "claude", "review-suite", "ssh", "xdg-open"):
        stub = tools / name
        stub.write_text("#!/bin/sh\nexit 127\n")
        stub.chmod(0o700)
    return dict(PATH=f"{tools}:/usr/bin:/bin", HOME=str(home), LANG="C.UTF-8", TMPDIR=str(home),
                SYMPP_HOME=str(home), SYMPP_DATABASE=str(home / "ledger.sqlite3"), SYMPP_LOGS_ROOT=str(home),
                SYMPP_BACKEND_PORT="0", SYMPP_RUNTIME_ARTIFACT="1", SYMPP_RUNTIME_ARTIFACT_ACKNOWLEDGED="1",
                ERL_FLAGS="+S 4:4", RELEASE_DISTRIBUTION="none", RELEASE_TMP=str(home / "release-tmp"),
                GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="file:ssh",
                ALL_PROXY="http://127.0.0.1:1", no_proxy="127.0.0.1,localhost,::1")


def seed_ledger(elixir, scratch):
    home = scratch / "seed"
    home.mkdir()
    code = """
      Code.eval_file("scripts/perf/factory-seed.exs")
      %{rows: [[0, _, _]]} = SymphonyElixir.SymphonyPlusPlus.Repo.query!("PRAGMA wal_checkpoint(TRUNCATE)")
      :ok = Application.stop(:symphony_elixir)
    """
    subprocess.run([elixir, "eval", code], env={**isolated(home), "PERF_SOURCE": str(ROOT)},
                   cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
    return home / "ledger.sqlite3"


def repository(home, env):
    # Same controlled GitHub transport as tests/support/worktree-git.ts.
    repo, remote, peer = home / "checkout", home / "origin.git", home / "git-peer"
    repo.mkdir()

    def git(*args):
        subprocess.run(["git", *args], cwd=repo, env=env, check=True, stdout=subprocess.DEVNULL)

    git("init", "-q", "--bare", "-b", "main", remote)
    git("init", "-q", "-b", "main")
    (repo / "README").write_text("Disposable benchmark\n")
    git("add", "README")
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "Fixture")
    git("remote", "add", "origin", remote)
    git("push", "-q", "-u", "origin", "main")
    peer.write_text(f"#!/bin/sh\nexec git-upload-pack {shlex.quote(str(remote))}\n")
    peer.chmod(0o700)
    git("config", "core.sshCommand", shlex.quote(str(peer)))
    git("remote", "set-url", "origin", "git@github.com:example/symphony-graph-fixtures.git")
    return repo


def wait_ready(server, log):
    local = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + 45
    while server.poll() is None and time.monotonic() < deadline:
        bridge = re.search(rb"^sympp API bridge: http://127\.0\.0\.1:(\d+)\r?\n", log.read_bytes(), re.M)
        if bridge:
            port = bridge[1].decode()
            with local.open(f"http://127.0.0.1:{port}/mcp/readiness", timeout=2) as response:
                if json.load(response)["status"] == "ok":
                    return port
        time.sleep(0.005)
    raise RuntimeError("No ready service. See server.log.")


def usage(pid):
    proc = Path(f"/proc/{pid}")
    fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    ticks = sum(map(int, fields[11:15]))  # User + system including waited-for child processes
    peak = next(line for line in (proc / "status").read_text().splitlines() if line.startswith("VmHWM:"))
    return ticks / os.sysconf("SC_CLK_TCK"), int(peak.split()[1])


def elixir_digest(launcher):
    # The release launcher is a shell script. Identify the compiled application.
    modules = sorted(launcher.parents[1].glob("lib/symphony_elixir-*/ebin/*.beam"))
    if not modules:
        raise ValueError("Expected a packaged Elixir release with compiled Symphony modules")
    digest = hashlib.sha256()
    for module in modules:
        digest.update(hashlib.sha256(module.read_bytes()).digest())
    return digest.hexdigest()


def run(command, seed, dest, worktrees):
    dest.mkdir()
    node = subprocess.check_output(["node", "-p", "process.execPath"], cwd=ROOT, text=True).strip()
    with tempfile.TemporaryDirectory(prefix="sympp-bench-") as directory:
        home = Path(directory).resolve()
        env = {**isolated(home), "ACCEPTANCE_GITHUB": "http://127.0.0.1:1", "PERF_SOURCE": str(ROOT)}
        db = shutil.copyfile(seed, home / "ledger.sqlite3")
        client = dict(PERF_OUTPUT=str(dest), PERF_COMPARE="1")
        if worktrees:
            client["PERF_CHECKOUT"] = str(repository(home, env))
        with (dest / "server.log").open("wb") as log:
            start = time.perf_counter()
            server = subprocess.Popen(command, env=env, cwd=home, stdin=subprocess.PIPE,
                                      stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                client["PERF_PORT"] = wait_ready(server, dest / "server.log")
                ready = (time.perf_counter() - start) * 1000
                before, _ = usage(server.pid)
                subprocess.run([node, PERF / "factory.mjs"], cwd=home, env={**env, **client},
                               check=True, timeout=300)
                after, peak = usage(server.pid)
            finally:
                # Both watchers use EOF for orderly shutdown and flushing profiles.
                server.stdin.close()
                try:
                    server.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    os.killpg(server.pid, signal.SIGKILL)
                    server.wait()
                    raise
            if server.returncode:
                raise RuntimeError(f"Watcher exited with status {server.returncode}; see {dest / 'server.log'}")
        overhead = dict(watcher_ready_ms=ready, workload_cpu_seconds=after - before, peak_rss_kib=peak)
        (dest / "service.json").write_text(json.dumps(overhead, indent=2))
        return verify(dest, home, db, worktrees, env)


def clock_value(value):
    if not value.endswith("Z") or not datetime.fromisoformat(value).tzinfo:
        raise ValueError("Expected a UTC timestamp")
    return "@time"


def effects(conn, paths, worktrees):
    nodes = conn.execute("""SELECT work_package_id, status, position, title, body FROM sympp_plan_nodes
        WHERE work_package_id LIKE 'WP-PERF-%' ORDER BY work_package_id""").fetchall()
    events = conn.execute("""SELECT work_package_id, status, sequence, summary, actor_type, actor_id,
        idempotency_scope, payload FROM sympp_progress_events
        WHERE work_package_id LIKE 'WP-PERF-%' ORDER BY work_package_id""")
    history = [(*row[:-1], json.loads(row[-1])) for row in events]
    if [(row[0], row[1]) for row in nodes] != [(key, "pending") for key in sorted(paths)]:
        raise ValueError("Expected a pending scope node for each dispatch")
    if [(row[0], row[1]) for row in history] != [(key, "prepared") for key in sorted(paths) if worktrees]:
        raise ValueError("Unexpected checkout history")
    return {"nodes": nodes, "events": history}


def verify(dest, home, db, worktrees, env):
    """Validate effects and compare every reply, including text and structured tool output."""
    with closing(sqlite3.connect(db)) as conn:
        if conn.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or conn.execute("PRAGMA foreign_key_check").fetchall():
            raise ValueError(f"{dest}: inconsistent ledger")
        paths = dict(conn.execute("""SELECT id, worktree_path FROM sympp_work_packages
            WHERE id LIKE 'WP-PERF-%' AND status='dispatched' AND review_mode='none'"""))
        ledger = effects(conn, paths, worktrees)
        (dest / "effects.json").write_text(json.dumps(ledger, indent=2))
    if set(paths) != {f"WP-PERF-{n}" for n in range(1, 61)}:
        raise ValueError(f"{dest}: missing durable dispatches")
    replies = []
    dispatched = set()
    for record in json.loads((dest / "responses.json").read_text()):
        response = json.loads(record["text"])
        if record["method"] == "board":
            # Only these values depend on the wall clock. Keep fixture timestamps.
            response["generated_at"] = clock_value(response["generated_at"])
            if not response.pop("etag"):
                raise ValueError("Expected a board ETag")
            visible = set()
            for item in response["work_request_details"]:
                wr = item["work_request"]
                if wr["id"] == "WR-FIXTURE-FANOUT" and record["concurrency"] == 10:
                    wr["worked_on"]["since"] = clock_value(wr["worked_on"]["since"])
                for wp in item["work_packages"]:
                    if wp["id"] in paths and wp["status"] == "dispatched":
                        visible.add(wp["id"])
                        wp["dispatched_at"] = clock_value(wp["dispatched_at"])
                        wp["board_state"]["entered_at"] = clock_value(wp["board_state"]["entered_at"])
            if visible != dispatched:
                raise ValueError(f"{dest}: stale board after dispatch")
        elif record["method"] == "tools/call":
            data = response["result"]["structuredContent"]
            if "work_package" in data:
                wp = data["work_package"]["id"]
                if data["replay"] or wp in dispatched or wp not in paths:
                    raise ValueError(f"{dest}: unexpected dispatch {wp}")
                dispatched.add(wp)
                if worktrees:
                    if "error" in data:
                        raise ValueError(f"{dest}: {wp} preparation failed: {data['error']['reason']}")
                    tree = Path(data["worktree"]["path"])
                    assignment = Path(data["assignment_file"])
                    if (str(tree) != paths[wp] or not tree.resolve().is_relative_to(home)
                            or not (tree / "README").is_file()):
                        raise ValueError(f"{dest}: incomplete checkout for {wp}")
                    gitdir, ref = subprocess.check_output(
                        ["git", "rev-parse", "--absolute-git-dir", "--symbolic-full-name", "HEAD"],
                        env=env, cwd=tree, text=True).splitlines()
                    if (not Path(gitdir).resolve().is_relative_to(home / "checkout/.git/worktrees")
                            or assignment != Path(gitdir) / "sympp-assignment.md"
                            or ref != "refs/heads/" + data["worktree"]["branch"] or wp not in assignment.read_text()):
                        raise ValueError(f"{dest}: wrong assignment or branch for {wp}")
                    response["assignment"] = assignment.read_text()
                    response = json.loads(json.dumps(response).replace(str(tree), "@tree").replace(str(assignment), "@file"))
                elif data["error"]["reason"] != "target_repo_root_required":
                    raise ValueError(f"{dest}: expected missing checkout")
        replies.append(json.dumps([record["concurrency"], response], sort_keys=True))
    if dispatched != set(paths) or len(replies) != 311:
        raise ValueError(f"{dest}: expected 300 measurements, 11 handshakes and 60 unique dispatches")
    return sorted(replies), ledger


def summarize(dirs):
    samples = defaultdict(list)
    for folder in dirs:
        for name, value in json.loads((folder / "service.json").read_text()).items():
            samples[name].append(value)
        seen = Counter()
        for row in json.loads((folder / "raw.json").read_text()):
            operation, clients = row["operation"], row["concurrency"]
            # The first wave builds the board, first cold and then after writes.
            if operation == "board":
                operation += "_build" if seen[clients] < clients else "_warm"
                seen[clients] += 1
            samples[f"{operation}/{clients}"].append(row["ms"])
    return {name: {"samples": len(values), **{
        f"p{p}": round(sorted(values)[math.ceil(len(values) * p / 100) - 1], 3) for p in (50, 95, 99)
    }} for name, values in samples.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path, help="New directory for measurements and response evidence")
    parser.add_argument("--pairs", type=int, default=3)
    parser.add_argument("--worktrees", action="store_true")
    parser.add_argument("--elixir", type=Path, default=ELIXIR)
    parser.add_argument("--blood", type=Path, default=BLOOD)
    args = parser.parse_args()
    if args.pairs < 1:
        parser.error("--pairs must be positive")
    binaries = {"elixir": args.elixir.resolve(strict=True), "blood": args.blood.resolve(strict=True)}
    watcher = 'Code.eval_file(Path.join(System.fetch_env!("PERF_SOURCE"), "tests/support/watcher.exs"))'
    commands = {"elixir": [binaries["elixir"], "eval", watcher], "blood": [binaries["blood"], "watcher"]}
    dest = args.output.resolve()
    dest.mkdir(parents=True)
    dirs = defaultdict(list)
    with tempfile.TemporaryDirectory(prefix="sympp-seed-") as tmp:
        seed = seed_ledger(binaries["elixir"], Path(tmp))
        metadata = {"worktrees": args.worktrees, "pairs": args.pairs, "cpus": sorted(os.sched_getaffinity(0)),
                    "node": subprocess.check_output(["node", "--version"], text=True).strip(),
                    "git": subprocess.check_output(["git", "--version"], text=True).strip(),
                    "elixir_modules_sha256": elixir_digest(binaries["elixir"]),
                    "blood_sha256": hashlib.sha256(binaries["blood"].read_bytes()).hexdigest(),
                    "seed_sha256": hashlib.sha256(seed.read_bytes()).hexdigest()}
        (dest / "input.json").write_text(json.dumps(metadata, indent=2))
        for i in range(args.pairs):
            paired = {}
            for name in binaries if i % 2 == 0 else reversed(binaries):
                folder = dest / f"{i + 1}-{name}"
                print(folder, flush=True)
                paired[name] = run(commands[name], seed, folder, args.worktrees)
                dirs[name].append(folder)
            if paired["elixir"] != paired["blood"]:
                raise ValueError(f"Pair {i + 1} differs. Inspect responses.json and effects.json before comparing.")
    summary = {name: summarize(runs) for name, runs in dirs.items()}
    (dest / "comparison.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
