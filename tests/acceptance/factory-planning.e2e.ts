import { expect } from 'e2e';
import { execFile } from 'node:child_process';
import { join, delimiter } from 'node:path';
import { promisify } from 'node:util';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { contract } from '../support/factory.js';
import { head, installReviewSuite, pr, prUrl, test } from '../support/delivery.js';
import { git, repository, githubOrigin } from '../support/worktree-git.js';

test('plan edits are atomic, dispatch respects the effective graph and failed handoffs recover within scope', async ({ watched: { root, factory, provider } }) => {
  const repo = await repository(root, 'client');
  await githubOrigin(root, repo, 'example/client');
  const orchestrator = await factory.client();
  const id = await orchestrator.request('Cross-repository rollout', 'main');
  await orchestrator.call('edit_plan', { ops: [{ op: 'update_request', description: 'Original outcome', constraints: { old: 'Original constraint' } }] });
  const secondary = contract('Client implementation', {
    repo: 'example/client', base_branch: 'beta', branch_pattern: 'feat/client',
    goal: "Preserve the operator's $draft and `quoted` input.",
  });
  const invalid = { ...secondary };
  delete invalid.base_branch;
  const add = (...contracts: object[]) => ({ ops: contracts.map((item) => ({ op: 'add_package', ...item })) });
  const refusal = await orchestrator.reject('edit_plan', add(contract('Valid prefix'), invalid), 'invalid_work_package');
  expect(refusal.op_index).toBe(1);
  expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_packages).toEqual([]);

  const [client, api] = await orchestrator.addPackages([secondary, contract('Primary API', { branch_pattern: 'feature/delivery-501' })]);
  expect(await orchestrator.readPackage(id, client)).toMatchObject({ repo: 'example/client', base_branch: 'beta' });
  expect(await orchestrator.readPackage(id, api)).toMatchObject({ repo: 'example/service', base_branch: 'main' });
  await orchestrator.call('edit_plan', { ops: [
    { op: 'set_dependency', from: api, to: client, reason: 'client fixtures', blocked_step: 'Server contract tests' },
    { op: 'set_dependency', from: client, to: api, reason: 'the API schema', blocked_step: 'Client generation' },
  ] });
  await orchestrator.reject('dispatch_work_package', { work_package_id: client }, 'execution_graph_cycle');
  await orchestrator.call('edit_plan', { ops: [{ op: 'remove_dependency', from: client, to: api }] });
  await orchestrator.reject('dispatch_work_package', { work_package_id: api }, 'unmet_work_package_dependencies');

  const edit = (title: string) => ({ ops: [{ op: 'update_package', work_package_id: client, expected_revision: 1, patch: { title } }] });
  await orchestrator.call('edit_plan', edit('Refined client scope'));
  await orchestrator.reject('edit_plan', edit('Lost update'), 'revision_conflict');
  expect(await orchestrator.readPackage(id, client)).toMatchObject({ revision: 2, title: 'Refined client scope' });

  const args = { work_package_id: client, review_mode: 'fast' };
  const failed = await orchestrator.call('dispatch_work_package', args);
  expect(failed.error).toMatchObject({ reason: 'target_repo_root_required', expected_repo: 'example/client' });
  expect(failed.launch_line).toBeUndefined();
  expect((await orchestrator.board(id)).work_packages.find((item: any) => item.id === client))
    .toMatchObject({ status: 'dispatched', next_action: 'run_launch_line' });
  await (await installReviewSuite(factory.home)).cycles({});
  const recovered = await orchestrator.call('dispatch_work_package', { ...args, target_repo_root: repo.checkout, machine: 'factory' });
  expect(recovered.work_package.review_id).toBe(failed.work_package.review_id);
  expect(await git(root, recovered.worktree.path, 'branch', '--show-current')).toBe('feat/client');
  expect(await git(root, recovered.worktree.path, 'rev-parse', 'HEAD')).toBe(await git(root, repo.checkout, 'rev-parse', 'origin/beta'));

  // Run the assignment's real shell quoting against a harmless argv recorder.
  await writeFile(join(root, 'review.py'), '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  const assignment = await readFile(recovered.assignment_file, 'utf8');
  const brief = `Read the current WorkRequest and WorkPackage in ${recovered.assignment_file} before reviewing the diff.`;
  expect(assignment).toContain(secondary.goal);
  const command = assignment.match(/```sh\n([\s\S]*?)\n\s*```/)![1];
  const { stdout } = await promisify(execFile)('sh', ['-c', command], { env: { PATH: `${root}${delimiter}${process.env.PATH}` } });
  expect(JSON.parse(stdout)).toEqual(['--id', recovered.work_package.review_id, '--mode', 'fast', '--cd', recovered.worktree.path, `--review-brief=${brief}`]);

  const [sibling] = await orchestrator.addPackages([{ ...secondary, branch_pattern: 'feat/sibling', acceptance_criteria: ['Restore unsent edits on reconnect.'] }]);
  const other = await orchestrator.call('dispatch_work_package', { ...args, work_package_id: sibling, target_repo_root: repo.checkout });
  const correction = { op: 'update_request', title: 'Corrected request', description: 'Current outcome',
    constraints: { rule: 'Current constraint', password: 'private fixture value' } };
  await orchestrator.reject('edit_plan', { ops: [correction, ...edit('Lost update').ops] }, 'revision_conflict');
  expect(await readFile(recovered.assignment_file, 'utf8')).toBe(assignment);

  // Git detaches HEAD during conflict resolution. The same pointer must still work.
  await git(root, recovered.worktree.path, 'checkout', '--detach');
  await orchestrator.call('edit_plan', { ops: [correction] });
  await git(root, recovered.worktree.path, 'checkout', 'feat/client');
  for (const file of [recovered.assignment_file, other.assignment_file]) {
    const current = await readFile(file, 'utf8');
    for (const text of ['## WorkRequest', 'Corrected request', 'Current outcome', 'Current constraint', '## WorkPackage']) expect(current).toContain(text);
    for (const text of ['Original outcome', 'Original constraint', 'private fixture value']) expect(current).not.toContain(text);
  }
  const siblingBefore = await stat(other.assignment_file, { bigint: true });
  await orchestrator.call('edit_plan', { ops: [{ op: 'update_package', work_package_id: client, expected_revision: 2, patch: { goal: 'Revised client scope' } }] });
  const revised = await readFile(recovered.assignment_file, 'utf8');
  expect(revised).toContain('Revised client scope');
  expect(revised).not.toContain(secondary.goal);
  expect(revised).toContain(command);
  expect((await stat(other.assignment_file, { bigint: true })).ctimeNs).toBe(siblingBefore.ctimeNs);

  await orchestrator.call('edit_plan', { ops: [{ op: 'set_dependency', from: sibling, to: client, reason: 'client bindings', blocked_step: 'Integration' }] });
  await orchestrator.call('edit_plan', { ops: [{ op: 'update_package', work_package_id: client, expected_revision: 3, patch: { title: 'Updated client' } }] });
  const dependent = await readFile(other.assignment_file, 'utf8');
  expect(dependent).toContain(client);
  expect(dependent).not.toContain('Refined client scope');

  await orchestrator.call('edit_plan', { ops: [{ op: 'remove_dependency', from: api, to: client }] });
  expect((await orchestrator.call('dispatch_work_package', { work_package_id: api })).error.expected_repo).toBe('example/service');
  provider.set(501, pr(501, head('a'), { baseRefName: 'main' }));
  expect((await orchestrator.call('sync_pr', { work_package_id: api, url: prUrl(501), head_sha: head('a') })).work_package.status).toBe('ready');
  await orchestrator.reject('edit_plan', { ops: [{ op: 'update_package', work_package_id: api, expected_revision: 1, patch: { title: 'Changed' } }] }, 'contract_frozen');
});
