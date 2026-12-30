---
name: sympp
description: Coordinate sympp WorkRequests as a chief or orchestrator, or carry out an assigned task or dispatched WorkPackage as a worker.
---

# sympp

Read the procedure for your role:

- Chief: turns ideas into WorkRequests and settles product calls. [chief](references/symphony-chief/procedure.md)
- Orchestrator: owns one WorkRequest's plan, workers and delivery. [orchestrator](references/symphony-orchestrator/procedure.md)
- Worker: implements one assignment and hands back a PR. [worker](references/symphony-worker/procedure.md)

Ledger work requires the `sympp` MCP tools. Workers make no sympp MCP calls
and return results to their parent. Never fall back to CLI business commands,
direct SQLite or private state files.

If tools are missing, the orchestrator asks its parent. The chief confirms which
running Linux factory to use and follows [connection setup and recovery](connection.md).
Use its SSH host on Windows, macOS or Linux, or loopback on the factory itself.
