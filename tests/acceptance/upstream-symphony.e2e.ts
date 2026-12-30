import { mkdir, readdir, readFile, readlink, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { expect } from 'e2e';
import { blood, childPath } from '../support/backend.js';
import { issue } from '../support/upstream-provider.js';
import { test } from '../support/upstream-runtime.js';

// Expectations come from SPEC sections 5-13/17, not the legacy test bodies.
test('upstream respects refreshed state limits on dispatch and retry', async ({ upstream: u }) => {
  const p = u.provider;
  await u.configure({ agent: { max_concurrent_agents: 2, max_concurrent_agents_by_state: { Todo: 1 } } });
  const busy = issue('BUSY-1');
  const moving = issue('MOVE-1', { state: { name: 'In Progress' } });
  p.issues = [busy];
  await u.start();
  await u.worker(busy.id);
  p.beforeRefresh = (ids) => {
    if (ids.includes(moving.id)) moving.state.name = 'Todo';
  };
  p.issues.push(moving);
  await expect.poll(() => moving.state.name).toBe('Todo');
  expect((await u.state()).running.map((r) => r.issue_identifier)).toEqual([busy.id]);

  p.beforeRefresh = undefined;
  moving.state.name = 'In Progress';
  const first = await u.worker(moving.id);
  p.send(first, { exit: 17 });
  await expect.poll(async () => (await u.state()).retrying[0]?.attempt).toBe(1);
  moving.state.name = 'Todo';
  await expect.poll(async () => (await u.request('/api/v1/MOVE-1')).body.last_error).toBe('no available orchestrator slots');
  expect(p.workers).toHaveLength(2);
  busy.state.name = 'Done';
  await expect.poll(() => p.workers.length).toBe(3);
  const resumed = await u.worker(moving.id);
  expect(resumed.turns[0].params.input[0].text).toContain('attempt=2');
  expect((await u.state()).counts.retrying).toBe(0);
});

test('upstream polls pages, routes eligible issues and reconciles real workspaces', async ({ upstream: u }) => {
  const p = u.provider;
  const policy = { type: 'externalSandbox', profile: 'controlled-peer' };
  await u.configure({ agent: { max_concurrent_agents: 2, max_concurrent_agents_by_state: { Todo: 1 } },
    codex: { turn_sandbox_policy: policy } });
  p.issues = [issue('LOW-1', { priority: 3, createdAt: '2025-01-01T00:00:00Z' }),
    issue('NEW-2', { createdAt: '2026-02-01T00:00:00Z' }),
    issue('BLOCKED-1', { priority: 1, inverseRelations: { nodes: [
      { type: 'blocks', issue: { id: 'prerequisite', identifier: 'PRE-1', state: { name: 'Todo' } } },
    ] } }), issue('OLD-1'), issue('UNASSIGNED-1', { assignee: null, priority: 1 }),
    issue('ACTIVE-1', { priority: 4, state: { name: 'In Progress' } }), issue('TERMINAL-1', { state: { name: 'Done' } })];
  const terminal = join(u.workspaces, 'TERMINAL-1');
  await mkdir(terminal, { recursive: true });
  await writeFile(join(terminal, 'leftover'), 'previous runtime');
  p.pollFault = { status: 200, body: { errors: [{ message: 'Controlled poll failure' }] } };
  await u.start();
  await expect.poll(() => u.runtimeLog()).toContain('Failed to fetch from Linear');
  expect((await u.state()).counts.running).toBe(0);
  expect(p.workers).toHaveLength(0);
  p.pollFault = undefined;
  const first = await u.worker('OLD-1');
  expect(first.cwd).toBe(join(u.workspaces, 'OLD-1'));
  expect(first.messages.find((m) => m.method === 'thread/start').params.cwd).toBe(first.cwd);
  expect(first.turns[0].params.sandboxPolicy).toEqual(policy);
  const active = await u.worker('ACTIVE-1');
  expect(p.workers).toHaveLength(2);
  await expect.poll(async () => stat(terminal).then(() => true, () => false)).toBe(false);
  expect(await u.lifecycle('OLD-1')).toBe('created\nbefore\n');
  const poll = p.requests.find((r) => r.variables?.stateNames?.includes('Todo'));
  expect(poll.variables.projectSlug).toBe('upstream-project');
  expect(poll.query).toContain('slugId');
  expect(poll.authenticated).toBe(true);
  expect(first.turns[0].params.input[0].text).toContain('Work OLD-1 / Deliver OLD-1 / upstream / attempt=');
  expect(first.turns[0].params.input[0].text).toContain('created=2026-01-01T00:00:00Z');

  p.issues.find((r) => r.id === 'OLD-1').state.name = 'In Progress';
  await expect.poll(async () => (await u.state()).running.find((r) => r.issue_identifier === 'OLD-1')?.state).toBe('In Progress');
  p.refreshFault = { status: 200, body: { errors: [{ message: 'Tracker temporarily unavailable' }] } };
  const reads = p.requests.length;
  await expect.poll(() => {
    const refresh = p.requests.slice(reads).findIndex((r) => r.variables?.ids);
    return refresh >= 0 && p.requests.slice(reads + refresh + 1).some((r) => r.variables?.stateNames?.includes('Todo'));
  }).toBe(true);
  expect((await u.state()).running.find((r) => r.issue_identifier === 'OLD-1')?.session_id).toBe(`${first.id}-turn-1`);
  expect(first.exited).toBeUndefined();
  p.refreshFault = undefined;
  p.issues.find((r) => r.id === 'ACTIVE-1').state.name = 'Review';
  await u.worker('NEW-2');
  expect(await readFile(join(active.cwd, 'lifecycle.txt'), 'utf8')).toContain('created\nbefore\n');
  p.issues.find((r) => r.id === 'OLD-1').assignee = { id: 'other-worker' };
  await expect.poll(async () => (await u.state()).running.some((r) => r.issue_identifier === 'OLD-1')).toBe(false);
  expect(await u.lifecycle('OLD-1')).toContain('created\nbefore\n');
  p.issues.find((r) => r.id === 'NEW-2').state.name = 'Done';
  await u.worker('LOW-1');
  await expect.poll(async () => stat(join(u.workspaces, 'NEW-2')).then(() => true, () => false)).toBe(false);
  expect(await readFile(join(u.root, 'removed.txt'), 'utf8')).toContain('NEW-2');
  p.issues = p.issues.filter((r) => r.id !== 'LOW-1');
  await expect.poll(async () => (await u.state()).counts.running).toBe(0);
  expect(p.workers).toHaveLength(4);
  p.issues.find((r) => r.id === 'OLD-1').assignee = { id: 'worker' };
  await expect.poll(() => p.workers.length).toBe(5);
  const reassigned = await u.worker('OLD-1');
  expect(reassigned.id).not.toBe(first.id);
  expect((await u.lifecycle('OLD-1')).split('created\n')).toHaveLength(2);
  p.issues.find((r) => r.id === 'BLOCKED-1').inverseRelations.nodes[0].issue.state.name = 'Done';
  await u.worker('BLOCKED-1');
});

test('upstream continues a thread, retries abnormal exits and recovers after restart', async ({ upstream: u }) => {
  const p = u.provider;
  p.issues = [issue('RETRY-1')];
  await u.start();
  const first = await u.worker('RETRY-1');
  await writeFile(join(first.cwd, 'local-progress.txt'), 'preserve worker progress');
  p.send(first, { method: 'turn/completed', params: { threadId: first.id, turn: { id: 'turn-1', status: 'completed' } } });
  await u.worker('RETRY-1', 2);
  expect(first.turns[1].params.threadId).toBe(first.id);
  expect(first.turns[1].params.input[0].text).toContain('Continuation guidance');
  p.send(first, { method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });
  await expect.poll(async () => (await u.state()).retrying[0]?.attempt).toBe(1);
  await expect.poll(() => p.workers.length).toBe(2);
  const second = await u.worker('RETRY-1');
  expect(second.id).not.toBe(first.id);
  expect(second.turns[0].params.input[0].text).toContain('attempt=1');
  expect(await u.lifecycle('RETRY-1')).toBe('created\nbefore\nafter\nbefore\n');
  p.send(second, { exit: 17 });
  await expect.poll(async () => (await u.state()).retrying[0]?.attempt).toBe(2);
  const retry = (await u.request('/api/v1/RETRY-1')).body;
  expect(retry.status).toBe('retrying');
  expect(retry.last_error).toBeTruthy();
  await expect.poll(() => p.workers.length).toBe(3);
  await u.worker('RETRY-1');
  await u.stop();
  const beforeRestart = p.workers.length;
  await u.start();
  await expect.poll(() => p.workers.length).toBe(beforeRestart + 1);
  const recovered = await u.worker('RETRY-1');
  expect(recovered.cwd).toBe(first.cwd);
  expect(await readFile(join(recovered.cwd, 'local-progress.txt'), 'utf8')).toBe('preserve worker progress');
  expect((await u.lifecycle('RETRY-1')).split('created\n')).toHaveLength(2);
});

test('upstream retries in the new workspace root after a reload between turns', async ({ upstream: u }) => {
  const p = u.provider;
  p.issues = [issue('ROOT-1')];
  await u.start();
  const first = await u.worker('ROOT-1');
  const next = join(u.root, 'new-workspaces');
  await u.configure({ workspace: { root: next }, agent: { max_concurrent_agents: 2 } });
  // A second worker in the new root confirms that the reload has taken effect.
  p.issues.push(issue('ROOT-2'));
  expect((await u.worker('ROOT-2')).cwd).toBe(join(next, 'ROOT-2'));
  p.send(first, { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await expect.poll(() => u.runtimeLog()).toContain('workspace_outside_root');
  await expect.poll(() => p.worker('ROOT-1')?.cwd).toBe(join(next, 'ROOT-1'));
  expect(first.turns).toHaveLength(1);
  expect(await u.lifecycle('ROOT-1')).toBe('created\nbefore\n');
});

test('upstream reload keeps the last valid workflow and applies new prompts without restart', async ({ upstream: u }) => {
  const p = u.provider;
  p.issues = [issue('RELOAD-1')];
  await u.start();
  await u.worker('RELOAD-1');
  await u.writeWorkflow('---\ntracker: [\n---\nBroken workflow\n');
  await expect.poll(() => u.runtimeLog()).toContain('keeping last known good configuration');
  p.issues[0].state.name = 'Review';
  p.issues.push(issue('RELOAD-2'));
  const second = await u.worker('RELOAD-2');
  expect(second.turns[0].params.input[0].text).toContain('Work RELOAD-2');
  await u.configure({ polling: { interval_ms: 'invalid' } }, 'Rejected {{ issue.identifier }}');
  await expect.poll(() => u.runtimeLog()).toContain('polling.interval_ms');
  p.issues[1].state.name = 'Review';
  p.issues.push(issue('RELOAD-TYPED'));
  const retained = await u.worker('RELOAD-TYPED');
  expect(retained.turns[0].params.input[0].text).toContain('Work RELOAD-TYPED');
  await u.configure({ agent: { max_concurrent_agents: 2 } }, 'Changed {{ issue.identifier }}');
  p.issues.push(issue('RELOAD-3'));
  const third = await u.worker('RELOAD-3');
  expect(third.turns[0].params.input[0].text).toBe('Changed RELOAD-3');
  expect((await u.state()).counts.running).toBe(2);
  await u.configure({}, '{{ unknown_contract_variable }}');
  for (const row of p.issues) row.state.name = 'Review';
  p.issues.push(issue('BAD-PROMPT-1'));
  await expect.poll(async () => (await u.state()).retrying.some((r) => r.issue_identifier === 'BAD-PROMPT-1'), { timeout: 20000 }).toBe(true);
  expect(p.worker('BAD-PROMPT-1')?.turns.length ?? 0).toBe(0);
});

test('upstream CLI requires operator acknowledgement before starting', async ({ upstream: u }) => {
  await u.start([u.workflow]);
  await expect.poll(() => u.process?.exitCode).toBe(1);
  await expect.poll(() => readFile(u.logPath, 'utf8')).toContain('without any guardrails');
});

for (const remote of blood ? [false, true] : [false]) {
  test(`upstream refuses replaced workspaces before hooks, launch and continuation (${remote ? 'SSH peer' : 'local'})`, async ({ upstream: u }) => {
    const outside = join(u.root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'keep'), 'untouched');
    const swap = 'here=$PWD; cd .. && /bin/mv "$here" "$here.saved" && /bin/ln -s "$ACCEPTANCE_CWD/outside" "$here"';
    await u.configure({
      workspace: { root: remote ? '~/work' : u.workspaces },
      agent: { max_concurrent_agents: 3 },
      hooks: {
        after_create: `case "$PWD" in */SETUP) ${swap} ;; esac`,
        before_run: `case "$PWD" in */LAUNCH) ${swap} ;; *) echo before >> lifecycle.txt ;; esac`,
      },
    });
    if (remote) {
      // The candidate's isolated PATH has no system ssh. Execute its one shell argument locally.
      await writeFile(join(childPath(u.root), 'ssh'), '#!/bin/sh\n[ "$1 $2" = "-T peer" ] || exit 1\nPATH=/usr/bin:/bin exec /bin/sh -c "$3"\n', { mode: 0o755 });
      await mkdir(u.workspaces);
      await symlink(u.workspaces, join(u.root, 'home', 'work'));
      const [header, config, ...rest] = (await readFile(u.workflow, 'utf8')).split('\n');
      await u.writeWorkflow([header, JSON.stringify({ ...JSON.parse(config), worker: { ssh_hosts: ['peer'] } }), ...rest].join('\n'));
    }
    const p = u.provider;
    p.issues = ['SETUP', 'LAUNCH', 'TURN'].map((id) => issue(id));
    await u.start();
    const worker = await u.worker('TURN');
    expect(worker.cwd).toBe(join(u.workspaces, 'TURN'));
    await rename(worker.cwd, worker.cwd + '.saved');
    await symlink(outside, worker.cwd);
    p.send(worker, { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await expect.poll(async () => (await u.state()).counts.retrying).toBe(3);
    expect(p.workers).toHaveLength(1);
    expect(worker.turns).toHaveLength(1);
    for (const row of p.issues) expect(await readlink(join(u.workspaces, row.id))).toBe(outside);
    expect(await readdir(outside)).toEqual(['keep']);
  });
}

test('upstream runs one setup and one retry for overlapping workspace starts', async ({ upstream: u }) => {
  const calls: ServerResponse[] = [];
  const gate = createServer((_req, res) => { calls.push(res); });
  await new Promise<void>((ready) => gate.listen(0, '127.0.0.1', ready));
  try {
    const address = gate.address();
    if (!address || typeof address === 'string') throw new Error('Missing gate address');
    await u.configure({
      agent: { max_concurrent_agents: 3 },
      hooks: { after_create: `set -e
        here=$PWD
        cd ..
        /bin/mv "$here" "$here.saved-$$"
        /bin/mkdir "$here"
        '${process.execPath}' -e 'fetch("http://127.0.0.1:${address.port}").then(r => process.exit(r.ok ? 0 : 17))'` },
    });
    const p = u.provider;
    p.issues = [issue('SAME/1')];
    await u.start();
    for (const [index, alias] of ['SAME_1', 'SAME:1'].entries()) {
      await expect.poll(() => calls.length).toBe(index + 1);
      // Distinct tracker IDs sanitize to the same checkout.
      p.issues.push(issue(alias));
      await expect.poll(() => p.workers.length).toBe(index + 1);
      calls[index].writeHead(index === 0 ? 500 : 200).end();
    }
    await expect.poll(() => p.workers.length).toBe(3);
    expect(calls).toHaveLength(2);
  } finally {
    gate.close();
    gate.closeAllConnections();
  }
});

test('upstream aborts failed bootstrap and run hooks, then recovers with safe cleanup', async ({ upstream: u }) => {
  const p = u.provider;
  p.issues = [issue('HOOK/1')];
  await mkdir(u.workspaces, { recursive: true });
  await writeFile(join(u.workspaces, 'HOOK_1'), 'stale non-directory workspace');
  await u.configure({ hooks: { after_create: 'exit 17' } });
  await u.start();
  await expect.poll(async () => (await u.state()).retrying[0]?.error).toContain('workspace_hook_failed');
  expect(p.workers).toHaveLength(0);
  await u.configure({ hooks: { before_run: 'exit 18' } });
  await expect.poll(async () => (await u.state()).retrying[0]?.error).toContain('before_run');
  expect(p.workers).toHaveLength(0);
  await u.configure({ hooks: { after_run: 'exit 19', before_remove: 'exit 20' } });
  const worker = await u.worker('HOOK_1');
  expect(worker.turns[0].params.title).toContain('HOOK/1');
  p.issues[0].state.name = 'Done';
  p.send(worker, { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await expect.poll(async () => (await u.state()).counts.running).toBe(0);
  // A terminal issue completed by its worker is swept on the next startup.
  await u.stop();
  await u.start();
  await expect.poll(async () => stat(worker.cwd).then(() => true, () => false)).toBe(false);
});

test('upstream stops only the cancelled worker group before workspace removal', async ({ upstream: u }) => {
  // Hold a connection from each child until its process exits. The removal hook records the
  // connections still open when it runs, independently of the candidate's worker bookkeeping.
  const active = new Set<string>();
  const atRemoval = new Map<string, string[]>();
  const afterRuns: string[] = [];
  const server = createServer((req, res) => {
    const [, action, id] = req.url!.split('/');
    if (action === 'after') {
      afterRuns.push(id);
      res.end();
    } else if (action === 'remove') {
      atRemoval.set(id, [...active].sort());
      res.end();
    } else {
      active.add(id);
      res.once('close', () => active.delete(id));
    }
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing peer address');
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const request = (action: string) =>
      `${quote(process.execPath)} -e 'fetch("http://127.0.0.1:${address.port}/${action}/"+require("node:path").basename(process.cwd()))'`;
    const hold = request('hold');
    const peer = `${quote(process.execPath)} ${quote(resolve('tests/support/upstream-worker.mjs'))}`;
    await u.configure({
      tracker: { terminal_states: ['Done', 'Cancelled'] },
      agent: { max_concurrent_agents: 4, max_turns: 1 },
      hooks: {
        after_create: `case "$PWD" in */HOOK-1)
          if [ ! -e started ]; then : > started; ${hold}; fi ;;
          esac
          echo created >> lifecycle.txt`,
        before_run: `case "$PWD" in */HOOK-1) ${hold} ;; esac`,
        after_run: request('after'),
        before_remove: request('remove'),
      },
      codex: { read_timeout_ms: 30000, command: `
        ${hold} </dev/null >/dev/null 2>&1 &
        case "$PWD" in */INIT-1) wait ;; *) exec ${peer} ;; esac` },
    });
    const p = u.provider;
    const ids = ['CANCEL-1', 'HOOK-1', 'INIT-1', 'KEEP-1'];
    p.issues = ids.map((id) => issue(id));
    await u.start();
    const keep = await u.worker('KEEP-1');
    await u.worker('CANCEL-1');
    await expect.poll(() => [...active].sort()).toEqual(ids);

    p.issues[0].state.name = 'Cancelled';
    await expect.poll(() => atRemoval.get('CANCEL-1')).toEqual(['HOOK-1', 'INIT-1', 'KEEP-1']);
    await expect.poll(() => readdir(u.workspaces)).not.toContain('CANCEL-1');
    // Returning immediately must retry the interrupted bootstrap before before_run.
    p.issues[1].assignee = { id: 'other' };
    await expect.poll(() => [...active].sort()).toEqual(['INIT-1', 'KEEP-1']);
    p.issues[1].assignee = { id: 'worker' };
    await expect.poll(() => active.has('HOOK-1')).toBe(true);
    expect(await u.lifecycle('HOOK-1')).toBe('created\n');
    p.issues[1].state.name = 'Done';
    await expect.poll(() => atRemoval.get('HOOK-1')).toEqual(['INIT-1', 'KEEP-1']);
    p.issues[2].assignee = { id: 'other' };
    await expect.poll(() => [...active]).toEqual(['KEEP-1']);
    expect(atRemoval.has('INIT-1')).toBe(false);
    expect(await u.lifecycle('INIT-1')).toContain('created');

    p.send(keep, { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await expect.poll(() => afterRuns).toEqual(['KEEP-1']);
    expect([...active]).toEqual(['KEEP-1']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

for (const scenario of [
  'initialize error', 'startup exit', 'invalid prompt', 'failed turn', 'exit 0', 'exit 17',
  'failed', 'interrupted', 'missing status', 'completed then exit 17',
]) {
  test(`upstream local helper lifetime on ${scenario}`, async ({ upstream: u }) => {
    // The peer waits for its child to open a connection before the scenario starts.
    let connected = false;
    let connections = 0;
    const firstEvent = Promise.withResolvers<'closed' | 'retried'>();
    const server = createServer((_req, res) => res.flushHeaders());
    server.on('connection', (socket) => {
      connections++;
      if (connections > 1) firstEvent.resolve('retried');
      connected = true;
      socket.once('close', () => {
        connected = false;
        firstEvent.resolve('closed');
      });
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing peer address');
      const launch = join(u.root, 'startup.mjs');
      await writeFile(launch, `
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        const helper = spawn(process.execPath, ['-e', \`
          fetch("http://127.0.0.1:${address.port}").then(response => {
            process.send("ready");
            return response.text();
          });
        \`], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        await once(helper, 'message');
        helper.disconnect();
        helper.unref();
        const scenario = ${JSON.stringify(scenario)};
        if (scenario === 'startup exit') process.exit(17);
        if (scenario === 'initialize error') {
          process.stdin.once('data', () => console.log(JSON.stringify({
            id: 1, error: { code: -32000, message: 'Controlled initialization failure' },
          })));
        } else {
          await import(${JSON.stringify(resolve('tests/support/upstream-worker.mjs'))});
        }
      `);
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const prompt = scenario === 'invalid prompt' ? '{{ unknown_contract_variable }}' : undefined;
      await u.configure({ agent: { max_turns: 1 }, codex: { command: `${quote(process.execPath)} ${quote(launch)}` } }, prompt);
      u.provider.issues = [issue('START-1')];
      await u.start();
      if (!['initialize error', 'startup exit', 'invalid prompt'].includes(scenario)) {
        const worker = await u.worker('START-1');
        if (scenario === 'failed turn') {
          u.provider.send(worker, { method: 'turn/failed', params: { turn: { id: 'turn-1', status: 'failed' } } });
        } else if (scenario === 'failed' || scenario === 'interrupted' || scenario === 'missing status') {
          const status = scenario === 'missing status' ? undefined : scenario;
          u.provider.send(worker, { method: 'turn/completed', params: { turn: { id: 'turn-1', status } } });
        } else if (scenario === 'completed then exit 17') {
          u.provider.send(worker, { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }, { exit: 17 });
        } else {
          u.provider.send(worker, { raw: 'unterminated output' }, { exit: scenario === 'exit 0' ? 0 : 17 });
        }
      }
      await expect.poll(async () => (await u.state()).counts.retrying).toBe(1);
      // The retry can be queued before this peer receives the socket close.
      // A failed attempt must lose its helper before the next attempt connects.
      if (scenario === 'completed then exit 17' || scenario === 'missing status') {
        expect(connected).toBe(true);
      } else {
        expect(await firstEvent.promise).toBe('closed');
      }
      expect(connections).toBe(1);
      expect(await u.lifecycle('START-1')).toContain('after');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}
