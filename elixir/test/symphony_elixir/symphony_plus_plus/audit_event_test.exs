defmodule SymphonyElixir.SymphonyPlusPlus.AuditEventTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.Planning.ProgressEvent
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Renderer
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Service, as: PlanningService
  alias SymphonyElixir.SymphonyPlusPlus.Planning.State
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.WorkPackageFactory

  setup_all do
    database_path = WorkPackageFactory.database_path()

    start_supervised!({Repo, database: database_path, pool_size: 5})
    assert :ok = PlanningRepository.migrate(Repo)

    on_exit(fn -> File.rm(database_path) end)

    {:ok, repo: Repo}
  end

  test "progress rendering escapes audit metadata" do
    state = %State{
      progress_events: [
        %ProgressEvent{
          id: "progress-render",
          work_package_id: "SYMPP-P1-005",
          summary: "Raw append",
          status: "recorded",
          sequence: 1,
          actor_id: "worker-render",
          actor_type: "`worker`\n# actor",
          agent_run_id: "`run`\n# injected",
          payload: %{},
          created_at: ~U[2026-05-01 10:00:00Z]
        }
      ],
      progress_events_omitted_count: 0
    }

    assert {:ok, progress_markdown} = Renderer.render_state(state, "progress.md")

    assert progress_markdown =~ "Actor: source:"
    assert progress_markdown =~ "`` `worker` # actor ``"
    refute progress_markdown =~ "Agent run:"
    refute progress_markdown =~ "`` `run` # injected ``"
    refute progress_markdown =~ "\n# injected"
    refute progress_markdown =~ "\n# actor"
  end

  test "idempotency keys and provenance are scoped to each input path", %{repo: repo} do
    assert {:ok, work_package} = WorkPackageRepository.create(repo, WorkPackageFactory.attrs(id: "SYMPP-P1-005", kind: "mcp"))

    assert {:ok, first_event} =
             PlanningRepository.append_audit_progress_event_for_work_package(repo, actor("box/t1"), work_package.id, %{
               idempotency_key: "progress:terminal-scoped",
               summary: "Terminal scoped",
               payload: %{terminal: "one"}
             })

    assert {:ok, second_event} =
             PlanningRepository.append_audit_progress_event_for_work_package(repo, actor("box/t2"), work_package.id, %{
               idempotency_key: "progress:terminal-scoped",
               summary: "Other terminal",
               status: "blocked",
               payload: %{terminal: "two"}
             })

    assert first_event.id != second_event.id
    assert first_event.idempotency_scope == "terminal:core/t1"
    assert second_event.idempotency_scope == "terminal:core/t2"

    assert {:ok, event} =
             PlanningService.append_progress_event(repo, %{
               work_package_id: work_package.id,
               idempotency_key: "progress:terminal-scoped",
               summary: "Direct provenance",
               actor_id: "forged-worker",
               actor_type: "orchestrator",
               idempotency_scope: "terminal:forged",
               agent_run_id: "forged-run"
             })

    assert %ProgressEvent{actor_id: nil, actor_type: nil, idempotency_scope: "direct", agent_run_id: nil} = repo.get!(ProgressEvent, event.id)

    assert {:ok, replayed_event} =
             PlanningService.append_progress_event(repo, %{
               work_package_id: work_package.id,
               idempotency_key: "progress:terminal-scoped",
               summary: "Direct provenance replay",
               idempotency_scope: "terminal:forged"
             })

    assert replayed_event.id == event.id
    assert repo.aggregate(ProgressEvent, :count) == 3
  end

  defp actor(address) do
    [_core_name, terminal] = String.split(address, "/")
    %Actor{id: address, type: "orchestrator", idempotency_scope: "terminal:core/" <> terminal}
  end
end
