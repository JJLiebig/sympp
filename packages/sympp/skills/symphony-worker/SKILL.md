---
name: symphony-worker
description: Use when assigned a bounded task or a dispatched sympp WorkPackage: implement it, run its checks and review, and hand back a PR.
---

# sympp Worker

Implement your assignment, run its checks and review, and hand the result to
your parent, who owns the ledger. A dispatched WorkPackage worker makes no sympp
MCP calls: its terminal gets no sympp tools.

## Start

For a dispatched package, read the assignment at the supplied path. Check
dependencies and use the full contract and applicable
decisions for the outcome, constraints and required proof, even when the summary
omits them. If essential context is missing, ask your parent before proceeding
with the affected work. Respect the assigned worktree, paths and stop conditions.
If a PR grows past about 300 added backend lines or 1,000 added UI lines, excluding tests, generated files, lockfiles and snapshots, ask your parent whether to split before going on. Ask again if the counted lines grow materially beyond the size your parent approved.
Branch from the base and target it; never merge or cherry-pick another unmerged
branch. Once handed off, leave the branch alone unless your parent asks.

Outside a WorkPackage, work from your parent's assignment. For a small fix,
return one reviewed, merge-ready PR to the chief. If it needs another PR or a
product decision, hand it back to the chief for an orchestrator.

You settle implementation and review fixes within the approved outcome, paths
and constraints, including CI, lint, tests and merge conflicts. Before adding
anything that materially changes the design, whether your own idea or a review
fix, check it against the WorkRequest's non-goals and recorded decisions and
bring it to your parent with the smallest alternative first. Orchestrators
settle in-scope technical disputes. Route product and authority questions through
your parent. Apply authorized changes to lasting rules at the assigned location.
You can propose a rule but only the human changes lasting intent.

Record check failures your change didn't cause in the evidence. Leave fixes,
skips and waivers to your parent. Never weaken security or checks to get green.

## Messages

Send short messages only when someone must decide or act, or for one final
handoff. Keep progress and receipts on the board or in the evidence record.
Reply to reports, acknowledgements and notices only to decide, unblock or
redirect. After handoff, message only for a material correction or a new
caller-requested action.

Message only your own parent.

Ask your parent once, with evidence and a recommendation, for a decision or
action you need outside the assignment. This includes changes to acceptance,
product behaviour or owned paths, a new dependency, missing access, and an
out-of-scope review request that blocks delivery. Keep working on independent
parts.

## Checks and review

- Run the repository's required tests and static checks, and get CI green.
  Record exact failures and unrun checks in the evidence.
- Run checks yourself, with your own containers, ports and databases. Never
  share them or wait on a lock. Run locally while the workstation has headroom,
  otherwise on CI. For a PR, wait with `gh pr checks --watch --fail-fast --interval 120`;
  if CI publishes an `Early failure` check, it carries the first failures while the job still runs.
  For other runs, use `gh run watch`.
- Run one review at a time. If assigned a Review Suite id, start it once with the
  assignment's command. It points to the current WorkRequest and WorkPackage in the
  assignment, so don't copy them into a brief or restart the review when they change.
  To resume an interrupted cycle, run `review.py --id <id> --cd <worktree>`.
  Wait for numbered findings or the next action. Follow the emitted local review
  action. Skip unsolicited status, help, list or continue probes.
  `done: accepted <short-sha>` is sufficient review evidence for handoff.
- Check findings against the current WorkRequest and WorkPackage in the
  assignment, applicable decisions and actual deployment. Fix demonstrated
  failures of approved outcomes or safeguards. Reject findings that add requirements
  or tighten agreed tolerances. Cite the decision and evidence for a contradiction
  in one line. If evidence challenges the decision's premise,
  send it through your parent to the decision owner. A finding never authorizes a
  larger design.
  Commit and validate the smallest in-scope fixes. Push only when the task has a remote.
  In deep mode, wait for both reviewers and follow the emitted Arena action.
  Reply to every outstanding finding in one call:
  `review.py reply --id <id> '[[[1,3],"fixed","abc1234","how"],[2,"rejected","why"]]'`.
  Use an integer for one finding or group IDs that share the same reply. Use
  seven-character SHAs. Review Suite resumes reviewers and runs any required
  fresh round, deslop and sign-off before returning the next result.
- Include applicable `--focused-validation`, `--full-suite` and `--ci` flags
  in the final reply for the current head. Use `--validation-note` only in the
  same reply as a caller-approved `--full-suite waived` or `--ci waived`, with
  the reason; omit it for replies reporting passes only.
  Use `review.py reply --id <id> '[]'` with those flags if the review is clean
  or validation finishes later.
  For local tasks without a PR or remote, ask your parent for any required
  waivers. Neither a missing remote nor a provider error authorizes a waiver.
- Send deadlocks, fast-mode caps and convergence pauses to your parent with the
  review ID, outcome at risk, reachable failure, effect and recommendation.
  Wait for their decision. Never grant yourself another fix or start a fresh review to reset the count.
- `main` moving never blocks work. Leave a ready branch alone until merge;
  merge `main` in or rebase only to fix a conflict. If the PR's own diff is
  unchanged after that, its review still counts. If it changed, review only
  what changed. Never restart a whole review because `main` moved.

## UI work

Bind the dev server to `0.0.0.0` and publish a URL with this machine's reachable hostname, never `localhost`.

Publish your dev server on your terminal with
`hc label $HC_TERMINAL_ID sympp.preview_url=<url>`, and clear it with an empty
value; in PowerShell, write `$env:HC_TERMINAL_ID`. Post screenshots at
milestones and wait for the human's feedback in your terminal. Record their
decisions in the handoff.

## Handoff

Send one message per PR to your parent (the `parent` in
`hc get $HC_TERMINAL_ID`) with `hc send`:

```text
WorkPackage: <id, or none>
PR: <url, or none>   Head: <seven-character short sha>
What changed:
Acceptance: <evidence per criterion>
Checks: <commands, results, tested head, anything not run>
Review: <Review Suite id and result, or none>
Risks:
```

Work with no PR returns direct evidence and says to close it as
`completed_no_pr`. Never print or commit secrets.
