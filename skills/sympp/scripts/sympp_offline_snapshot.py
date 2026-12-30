"""Copy a SQLite ledger for offline use or verify its offline marker."""

import argparse
from contextlib import closing
from pathlib import Path
import os
import sqlite3
import subprocess
import tempfile


MARKER = "sympp_offline_sandbox"


def readonly(database):
    return sqlite3.connect(Path(database).resolve().as_uri() + "?mode=ro", uri=True)


def marked(database):
    with closing(readonly(database)) as connection:
        return connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (MARKER,)
        ).fetchone() is not None


def verify(database, offline):
    database = Path(database)
    if not database.is_file() or database.stat().st_size == 0:
        raise ValueError("Ledger is missing or empty.")
    if marked(database) != offline:
        raise ValueError(
            "Offline mode requires a marked snapshot; a marked snapshot cannot use --live."
        )


def validate_destination(source, destination, sandbox_root, replace):
    source = Path(source).resolve(strict=True)
    destination = Path(destination)
    root = Path(sandbox_root).resolve()
    resolved = destination.resolve()
    if not resolved.is_relative_to(root) or resolved == root:
        raise ValueError("Snapshot destination must be inside the offline ledger directory.")
    if resolved == source or (destination.exists() and os.path.samefile(source, destination)):
        raise ValueError("Snapshot source and destination must be different files.")
    if destination.exists():
        if not marked(destination):
            raise ValueError("Replacement requires a marked offline snapshot as the destination.")
        if not replace:
            raise ValueError("Sandbox ledger already exists. Stop the viewer and use --replace to replace it.")
    if not source.is_file() or source.stat().st_size == 0:
        raise ValueError("Snapshot source is missing or empty.")
    return source, resolved


def close_destination_sidecars(destination, recover):
    sidecars = [Path(str(destination) + suffix) for suffix in ("-wal", "-shm", "-journal")]
    if not any(path.exists() for path in sidecars):
        return
    message = "Sandbox ledger has SQLite sidecars. Replacement requires a stopped, marked snapshot."
    try:
        if not recover or not marked(destination):
            raise ValueError(message)
        # Recover a stopped viewer's WAL and refuse active WAL owners.
        with closing(sqlite3.connect(destination.as_uri() + "?mode=rw", uri=True, timeout=0)) as previous:
            if previous.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                raise ValueError(message)
    except sqlite3.Error as error:
        raise ValueError(message) from error
    if any(path.exists() for path in sidecars):
        raise ValueError(message)


def snapshot(source, destination, sandbox_root, replace, migrate):
    source, destination = validate_destination(source, destination, sandbox_root, replace)
    close_destination_sidecars(destination, recover=replace)
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, stage = tempfile.mkstemp(prefix=".offline-snapshot-", suffix=".sqlite3", dir=destination.parent)
    os.close(descriptor)
    stage = Path(stage)
    try:
        with closing(readonly(source)) as source_connection, closing(sqlite3.connect(stage)) as target:
            source_connection.backup(target)
            target.execute(f"CREATE TABLE IF NOT EXISTS {MARKER} (created_at TEXT NOT NULL)")
            target.execute(f"DELETE FROM {MARKER}")
            target.execute(f"INSERT INTO {MARKER} VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))")
            target.commit()
        migrate(stage)
        verify(stage, offline=True)
        # The migrator is closed; fold only the staged database's WAL before publication.
        with closing(sqlite3.connect(stage)) as target:
            if target.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                raise ValueError("Migrated sandbox ledger failed SQLite integrity_check.")
            target.execute("PRAGMA journal_mode=DELETE")
        validate_destination(source, destination, sandbox_root, replace)
        close_destination_sidecars(destination, recover=False)
        with stage.open("rb+") as stream:
            os.fsync(stream.fileno())
        if replace:
            os.replace(stage, destination)
        else:
            # A concurrent creation must not be overwritten between validation and publication.
            os.link(stage, destination)
            stage.unlink()
    finally:
        for path in (stage, *(Path(str(stage) + suffix) for suffix in ("-wal", "-shm", "-journal"))):
            path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    check = commands.add_parser("verify")
    check.add_argument("database")
    check.add_argument("--live", action="store_true")
    copy = commands.add_parser(
        "snapshot", description="Copy and migrate a ledger without changing the source.",
        epilog="View with SYMPP_OFFLINE_SANDBOX=1 /path/to/sympp sympp.cockpit --database DESTINATION --port 0.",
    )
    copy.add_argument("source")
    copy.add_argument("destination")
    copy.add_argument("--sandbox-root", required=True)
    copy.add_argument("--replace", action="store_true", help="Replace a stopped copy, discarding its edits.")
    copy.add_argument("--migrate", nargs=argparse.REMAINDER, required=True,
                      help="Pass this last: --migrate /path/to/sympp sympp.offline_migrate")
    args = parser.parse_args()
    try:
        if args.action == "verify":
            verify(args.database, offline=not args.live)
        else:
            if not args.migrate:
                raise ValueError("A migration command is required before publishing a snapshot.")
            snapshot(
                args.source, args.destination, args.sandbox_root, args.replace,
                lambda stage: subprocess.run(
                    [*args.migrate, "--database", str(stage)], check=True,
                    env={**os.environ, "SYMPP_OFFLINE_SANDBOX": "1"},
                ),
            )
    except (OSError, ValueError, sqlite3.Error, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Offline snapshot refused: {error}\n")


if __name__ == "__main__":
    main()
