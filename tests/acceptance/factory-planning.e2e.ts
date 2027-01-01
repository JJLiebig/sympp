import { rejects } from 'node:assert/strict';
import { expect } from 'e2e';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { childPath } from '../support/backend.js';
import { contract, exportProposal } from '../support/factory.js';
import { head, installReviewSuite, pr, prUrl, test } from '../support/delivery.js';
import { git, repository, githubOrigin } from '../support/worktree-git.js';

test('plan edits are atomic, dispatch respects the effective graph and failed handoffs recover within scope', async ({ watched: { root, factory, provider } }) => {
  const repo = await repository(root, "client's $draft");
  await githubOrigin(root, repo, 'example/client');
  const orchestrator = await factory.client();
  const chief = await factory.client('chief', { 'sympp.role': 'chief' });
  const record = async (work_request_id: string, decision: string) =>
    (await chief.call('record_decision', { work_request_id, decision, rationale: 'Keep partial results.', scope_impact: 'Import only.' })).decision_log_entry.id;
  const foreign = await record(await orchestrator.request('Other request'), 'Unrelated import policy.');
  const scope = 'Keep approximate timestamps. A missing second is acceptable. No backfill.';
  const { work_request } = await chief.call('create_work_request', {
    title: 'Cross-repository rollout', repo: 'example/service', base_branch: 'main', work_type: 'feature',
    description: 'Original outcome', constraints: { approved_scope: scope, old: 'Original constraint' },
  });
  const id = work_request.id;
  orchestrator.workRequest = id;
  const decisions = [];
  for (const text of ['Accept estimates.', 'Unrelated metadata.', 'Unrelated fixtures.', 'Keep rounded times.', 'Keep partial dates.', 'Show precision.', 'Keep time zones.']) {
    decisions.push(await record(id, text));
  }
  const review = { type: 'review-suite' };
  const secondary = contract('Client implementation', {
    review_requirement: review,
    repo: 'example/client', base_branch: 'beta', branch_pattern: 'feat/client',
    acceptance_criteria: [`Per Decisions 4–5, 2 seconds of drift are acceptable. Apply Decisions 4–5 and #2. See ${decisions[3]}. Fixtures D2/D3, rows 2 and 3. See ${foreign}.`],
    goal: "Preserve the operator's $draft and `quoted` input.",
  });
  const invalid = { ...secondary };
  delete invalid.base_branch;
  const add = (...contracts: object[]) => ({ ops: contracts.map((item) => ({ op: 'add_package', ...item })) });
  const rejectedPackage = async (args: object, index: number, correction: RegExp) => {
    const { error } = await orchestrator.tool('edit_plan', args);
    expect(error).toMatchObject({ code: -32602, data: {
      code: 'invalid_work_package', op_index: index, message: expect.stringMatching(correction),
      applied: expect.stringContaining('rolled back'),
    } });
    expect(error.message).toBe(`Invalid params: ${error.data.message}`);
    expect(error.message).toContain(`ops[${index}]`);
    expect(error.message).toContain('resend the whole edit');
    expect(error.message).not.toMatch(/é|private-kind|Primary API/);
    return error.data;
  };
  const kindError = await rejectedPackage(add({ ...secondary, kind: 'private-kind' }), 0, /kind.*standard_pr.*hooks/);
  expect(kindError.allowed_kinds).toContain('standard_pr');

  const longTitle = 'é'.repeat(41);
  const titleError = (op_index: number, field: string) => ({
    op_index, validation_errors: [{ field: 'title', message: expect.stringContaining(`put detail in the ${field}`) }],
  });
  expect(await orchestrator.reject('edit_plan', { ops: [{ op: 'update_request', title: longTitle }] }, 'invalid_work_request'))
    .toMatchObject(titleError(0, 'description'));
  await rejectedPackage(add({ ...secondary, review_requirement: { ...review, args: null } }), 0,
    /review_requirement.*omit args or supply an object/);
  const primary = contract('Primary API', { branch_pattern: 'feature/delivery-501' });
  const failedAdd = await rejectedPackage(add(primary, { ...invalid, title: longTitle }), 1,
    /title.*max 40.*goal.*base_branch.*can't be blank/);
  expect(failedAdd.validation_errors).toMatchObject([
    ...titleError(1, 'goal').validation_errors, { field: 'base_branch', reason: 'required' },
  ]);
  expect((await orchestrator.call('read_work_request', { work_request_id: id })).work_packages).toEqual([]);
  const [api, client] = await orchestrator.addPackages([primary, secondary]);
  expect(await orchestrator.readPackage(id, client)).toMatchObject({ repo: 'example/client', base_branch: 'beta', goal: secondary.goal });
  expect(await orchestrator.readPackage(id, api)).toMatchObject({ repo: 'example/service', base_branch: 'main' });
  await orchestrator.call('edit_plan', { ops: [
    { op: 'set_dependency', from: api, to: client, reason: 'client fixtures', blocked_step: 'Server contract tests' },
    { op: 'set_dependency', from: client, to: api, reason: 'the API schema', blocked_step: 'Client generation' },
  ] });
  expect(await orchestrator.reject('dispatch_work_package', { work_package_id: client }, 'execution_graph_cycle'))
    .toMatchObject({ cycles: [[client, api].sort()], next_action: expect.stringContaining('edit_plan with remove_dependency') });
  await orchestrator.call('edit_plan', { ops: [{ op: 'remove_dependency', from: client, to: api }] });
  await orchestrator.reject('dispatch_work_package', { work_package_id: api }, 'unmet_work_package_dependencies');

  const edit = (patch: { title: string, goal?: string }) => ({ ops: [{ op: 'update_package', work_package_id: client, expected_revision: 1, patch }] });
  expect(await rejectedPackage(edit({ title: longTitle }), 0, /title.*max 40.*goal/))
    .toMatchObject(titleError(0, 'goal'));
  const refinedGoal = `${secondary.goal} Keep whitespace.`;
  await orchestrator.call('edit_plan', edit({ title: 'Refined client scope', goal: refinedGoal }));
  await orchestrator.reject('edit_plan', edit({ title: 'Lost update' }), 'revision_conflict');
  expect(await orchestrator.readPackage(id, client)).toMatchObject({ revision: 2, title: 'Refined client scope', goal: refinedGoal });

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
  expect(assignment).toContain(secondary.goal);
  expect(assignment).toContain(scope);
  expect(assignment).toContain('Keep rounded times.');
  expect(assignment).toContain('Keep partial dates.');
  for (const text of ['Unrelated import policy.', 'Unrelated metadata.', 'Unrelated fixtures.', 'Accept estimates.']) expect(assignment).not.toContain(text);
  const command = assignment.match(/```sh\n([\s\S]*?)\n\s*```/)![1];
  const launch = async () => {
    const { stdout } = await promisify(execFile)('sh', ['-c', command], { env: { PATH: childPath(root, root) } });
    const args = JSON.parse(stdout);
    expect(args.slice(0, -1)).toEqual(['--id', recovered.work_package.review_id, '--mode', 'fast', '--cd', recovered.worktree.path]);
    expect(args.at(-1)).toMatch(/^--review-brief=## WorkRequest/);
    return args.at(-1);
  };
  const initial = await launch();
  for (const text of [refinedGoal, scope, secondary.acceptance_criteria[0], 'Keep partial results.', 'Import only.', 'reachable failure']) expect(initial).toContain(text);
  for (const text of ['Run relevant hosted checks.', 'Make no sympp MCP calls', 'completion:', 'contract_revision', recovered.assignment_file]) expect(initial).not.toContain(text);

  const [sibling] = await orchestrator.addPackages([{ ...secondary, branch_pattern: 'feat/sibling' }]);
  const other = await orchestrator.call('dispatch_work_package', { ...args, work_package_id: sibling, target_repo_root: repo.checkout });
  const detail = 'Échéance '.repeat(350) + '$(exit 1) end';
  const correction = { op: 'update_request', title: 'Corrected request', description: 'Current outcome',
    constraints: { approved_scope: 'Require exact timestamps.', rule: 'Current constraint', detail, password: 'private fixture value',
      refs: ['Decisions 1 and 6', 'Decisions 4, 7, and 5'] } };
  await orchestrator.reject('edit_plan', { ops: [correction, ...edit({ title: 'Lost update' }).ops] }, 'revision_conflict');
  expect(await readFile(recovered.assignment_file, 'utf8')).toBe(assignment);

  // Git detaches HEAD during conflict resolution. The same pointer must still work.
  await git(root, recovered.worktree.path, 'checkout', '--detach');
  await orchestrator.call('edit_plan', { ops: [correction] });
  await git(root, recovered.worktree.path, 'checkout', 'feat/client');
  const request = (await chief.call('read_work_request', { view: 'request', work_request_id: id })).work_request;
  expect(request).toMatchObject({ approved_scope: scope, human_description: 'Current outcome', constraints: { rule: 'Current constraint' } });
  expect(request.constraints.approved_scope).toBeUndefined();
  const context = await chief.readPackage(id, client);
  expect(context.approved_scope).toBe(scope);
  expect(context.selected_decisions.map((item: any) => item.id)).toEqual([decisions[0], decisions[3], decisions[4], decisions[5], decisions[6]]);
  for (const file of [recovered.assignment_file, other.assignment_file]) {
    const current = await readFile(file, 'utf8');
    for (const text of ['## WorkRequest', 'Corrected request', 'Current outcome', 'Current constraint', '## WorkPackage']) expect(current).toContain(text);
    expect(current).toContain(scope);
    for (const item of context.selected_decisions) expect(current.split(item.decision)).toHaveLength(2);
    for (const text of ['Require exact timestamps.', 'Original outcome', 'Original constraint', 'private fixture value']) expect(current).not.toContain(text);
  }
  const proposal = await chief.call('ask', { work_request_id: id, ...exportProposal });
  const siblingBefore = await stat(other.assignment_file, { bigint: true });
  await orchestrator.call('edit_plan', { ops: [{ op: 'update_package', work_package_id: client, expected_revision: 2, patch: { goal: 'Revised client scope' } }] });
  const revised = await readFile(recovered.assignment_file, 'utf8');
  expect(revised).toContain('Revised client scope');
  expect(revised).not.toContain(secondary.goal);
  expect(revised).toContain(command);
  expect((await stat(other.assignment_file, { bigint: true })).ctimeNs).toBe(siblingBefore.ctimeNs);

  // A pending choice leaves unrelated edits alone. Approval reaches current review briefs and later dispatch.
  const approval = await orchestrator.operator(`/api/v1/sympp/operator/asks/${proposal.ask.id}/answer`, { answer_choice: 'approve_change' });
  expect(approval.status).toBe(200);
  const amendment = exportProposal.scope_change.change;
  expect((await chief.readPackage(id, client)).approved_scope).toBe(`${scope}\n${amendment}`);
  const [future] = await orchestrator.addPackages([{ ...secondary, branch_pattern: 'feat/export' }]);
  const later = await orchestrator.call('dispatch_work_package', { ...args, work_package_id: future, target_repo_root: repo.checkout });
  for (const file of [recovered.assignment_file, other.assignment_file, later.assignment_file]) {
    const current = await readFile(file, 'utf8');
    expect(current).toContain(scope);
    expect(current).toContain(amendment);
  }

  // The original command reads one current snapshot, including all three edits.
  const refreshed = await launch();
  for (const text of [scope, amendment, 'Revised client scope', 'Current outcome', 'Current constraint', detail, ...context.selected_decisions.map((item: any) => item.decision)]) expect(refreshed).toContain(text);
  for (const text of [secondary.goal, 'Original outcome', 'private fixture value', 'Unrelated fixtures.', 'Require exact timestamps.']) expect(refreshed).not.toContain(text);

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

  const final = await readFile(recovered.assignment_file, 'utf8');
  await writeFile(recovered.assignment_file, final.replace(amendment, ''));
  await rejects(launch(), /Missing or incomplete review brief/);
  await unlink(recovered.assignment_file);
  await rejects(launch(), /Missing or incomplete review brief/);
});
