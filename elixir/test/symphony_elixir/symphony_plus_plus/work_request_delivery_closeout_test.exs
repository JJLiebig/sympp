defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequestDeliveryCloseoutTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.SymphonyPlusPlus.AgentRuns.AgentRun
  alias SymphonyElixir.SymphonyPlusPlus.AgentRuns.Repository, as: AgentRunRepository
  alias SymphonyElixir.SymphonyPlusPlus.Planning.ProgressEvent
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDelivery
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DecisionLogEntry
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DeliveryReconciler
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest
  alias SymphonyElixir.WorkPackageFactory

  defmodule UniqueConflictRepo do
    alias Ecto.Changeset

    def transaction(fun) do
      {:ok, fun.()}
    catch
      {:rollback, reason} -> {:error, reason}
    end

    def exists?(_query), do: true
    def all(_query), do: []
    def delete_all(_query), do: {0, nil}
    def update_all(_query, _updates), do: {0, nil}

    def get(WorkPackage, "WRS-RACE") do
      %WorkPackage{id: "WRS-RACE", work_request_id: "WR-RACE", status: "dispatched"}
    end

    def one(_query) do
      if Process.get(:delivery_unique_conflict_insert_attempted) do
        Process.get(:delivery_unique_conflict_existing)
      end
    end

    def insert(%Changeset{} = changeset) do
      Process.put(:delivery_unique_conflict_insert_attempted, true)

      {:error,
       Changeset.add_error(changeset, :work_package_id, "has already been taken",
         constraint: :unique,
         constraint_name: "sympp_work_request_work_package_deliveries_work_package_id_unique_index"
       )}
    end

    def rollback(reason), do: throw({:rollback, reason})
  end

  setup_all do
    database_path = WorkPackageFactory.database_path()

    start_supervised!({Repo, database: database_path, pool_size: 1})
    assert :ok = Repository.migrate(Repo)

    on_exit(fn -> File.rm(database_path) end)

    {:ok, repo: Repo}
  end

  setup %{repo: repo} do
    repo.delete_all(AgentRun)
    repo.delete_all(ProgressEvent)
    repo.delete_all(WorkPackageDelivery)
    repo.delete_all(WorkPackage)
    repo.delete_all(DecisionLogEntry)
    repo.delete_all(WorkRequest)
    :ok
  end

  test "delivery evidence remains terminal truth after package status drift", %{repo: repo} do
    {work_request, work_package, linked_package} = linked_slice!(repo, status: "ready")

    attrs =
      delivery_attrs(%{
        outcome: "pr_merged",
        idempotency_key: "delivery-terminal-truth",
        pr_url: "https://github.com/nextide/symphony-plus-plus/pull/130",
        pr_number: 130,
        pr_repository: "nextide/symphony-plus-plus",
        pr_merged_at: ~U[2026-05-24 13:00:00.000000Z],
        merge_commit_sha: "abc130"
      })

    assert {:ok, _delivery} = Service.record_work_package_delivery(repo, work_request.id, work_package.id, attrs)
    assert {:ok, _drifted} = WorkPackageRepository.update(repo, linked_package.id, %{status: "dispatched"})

    assert {:error, :work_package_terminal} =
             AgentRunRepository.start_run(repo, %{work_package_id: linked_package.id, status: "starting"})
  end

  test "colliding closeout progress does not bypass validation or terminal mutation", %{repo: repo} do
    {work_request, work_package, linked_package} = linked_slice!(repo, status: "ready")
    delivery_idempotency_key = "delivery-progress-collision"

    assert {:ok, _colliding_event} =
             PlanningRepository.append_progress_event(repo, %{
               work_package_id: linked_package.id,
               summary: "Manual event with a colliding closeout key",
               status: "merged",
               idempotency_key: "work_request_delivery_closeout:#{work_request.id}:#{work_package.id}:#{delivery_idempotency_key}",
               payload: %{
                 type: "manual",
                 source_tool: "operator_note",
                 work_request_id: work_request.id,
                 work_package_id: work_package.id,
                 delivery_id: "not-this-delivery",
                 outcome: "pr_merged",
                 next_status: "merged"
               }
             })

    assert {:error, :idempotency_key_conflict} =
             Service.record_work_package_delivery(
               repo,
               work_request.id,
               work_package.id,
               delivery_attrs(%{
                 outcome: "pr_merged",
                 idempotency_key: delivery_idempotency_key,
                 pr_url: "https://github.com/nextide/symphony-plus-plus/pull/999",
                 pr_number: 999,
                 pr_repository: "nextide/symphony-plus-plus",
                 pr_merged_at: ~U[2026-05-24 15:00:00.000000Z],
                 merge_commit_sha: "fed999"
               })
             )

    assert repo.aggregate(WorkPackageDelivery, :count, :id) == 0
    assert repo.aggregate(ProgressEvent, :count, :id) == 1
    assert repo.get!(WorkPackage, linked_package.id).status == "ready"
  end

  test "accepts exact replay after a concurrent unique conflict" do
    existing = %WorkPackageDelivery{
      work_request_id: "WR-RACE",
      work_package_id: "WRS-RACE",
      outcome: "completed_no_pr",
      idempotency_key: "delivery-race",
      recorded_by: "delivery-worker",
      no_pr_evidence: "Same no-PR evidence."
    }

    Process.put(:delivery_unique_conflict_existing, existing)
    Process.delete(:delivery_unique_conflict_insert_attempted)

    try do
      assert {:ok, {:ok, ^existing}} =
               UniqueConflictRepo.transaction(fn ->
                 Repository.record_work_package_delivery_in_transaction(
                   UniqueConflictRepo,
                   "WR-RACE",
                   "WRS-RACE",
                   delivery_attrs(%{
                     outcome: "completed_no_pr",
                     idempotency_key: "delivery-race",
                     no_pr_evidence: "Same no-PR evidence."
                   })
                 )
               end)
    after
      Process.delete(:delivery_unique_conflict_existing)
      Process.delete(:delivery_unique_conflict_insert_attempted)
    end
  end

  test "delivery outcomes are scoped to their WorkPackage WorkRequest", %{repo: repo} do
    work_request = create_work_request!(repo)
    sibling_request = create_work_request!(repo, id: "WR-DELIVERY-SIBLING")
    work_package = create_work_package!(repo, work_request, id: "WRS-DELIVERY-SCOPED")

    assert {:error, :not_found} =
             CanonicalWorkPackageFixtures.end_work_package(
               repo,
               sibling_request.id,
               work_package.id,
               delivery_attrs(%{
                 outcome: "completed_no_pr",
                 no_pr_evidence: "Wrong WorkRequest must not claim this slice."
               })
             )

    assert repo.aggregate(WorkPackageDelivery, :count, :id) == 0

    successor_slice = create_work_package!(repo, sibling_request, id: "WRS-DELIVERY-CROSS-SUCCESSOR")

    assert {:error, :not_found} =
             CanonicalWorkPackageFixtures.end_work_package(
               repo,
               work_request.id,
               work_package.id,
               delivery_attrs(%{
                 outcome: "superseded",
                 successor_work_package_id: successor_slice.id,
                 superseded_reason: "Wrong WorkRequest successor must not be linked."
               })
             )

    assert repo.aggregate(WorkPackageDelivery, :count, :id) == 0
  end

  test "historical sync PR evidence can use merge reconciliation strong fields", %{repo: repo} do
    {_work_request, _work_package, linked_package} =
      linked_slice!(repo,
        work_request_id: "WR-RECONCILE-HISTORICAL-MERGE",
        repo: "nextide/repo",
        work_package_id: "WP-RECONCILE-HISTORICAL-MERGE",
        status: "ready"
      )

    append_legacy_merged_pr_evidence!(repo, linked_package, 906, "head-906")

    assert {:ok, %{status: "applied", reason: "github_pr_merged", applied_count: 1}} = DeliveryReconciler.reconcile_work_package(repo, linked_package.id)

    assert [delivery] = repo.all(WorkPackageDelivery)
    assert DateTime.compare(delivery.pr_merged_at, ~U[2026-05-24 12:00:00Z]) == :eq
    assert delivery.merge_commit_sha == "merge-sha-906"
  end

  test "repaired sync PR evidence can drive merged delivery reconciliation", %{repo: repo} do
    {_work_request, _work_package, linked_package} =
      linked_slice!(repo,
        work_request_id: "WR-RECONCILE-REPAIRED-SYNC-MERGE",
        repo: "nextide/repo",
        work_package_id: "WP-RECONCILE-REPAIRED-SYNC-MERGE",
        status: "ready"
      )

    append_repaired_merged_pr_evidence!(repo, linked_package, 907, "head-907")

    assert {:ok, %{status: "applied", reason: "github_pr_merged", applied_count: 1}} = DeliveryReconciler.reconcile_work_package(repo, linked_package.id)
    assert repo.get_by!(WorkPackageDelivery, work_package_id: linked_package.id).merge_commit_sha == "merge-sha-907"
  end

  test "later sync for a replaced PR does not become the active closeout PR", %{repo: repo} do
    {_work_request, _work_package, linked_package} =
      linked_slice!(repo,
        work_request_id: "WR-RECONCILE-REPLACED-PR",
        repo: "nextide/repo",
        work_package_id: "WP-RECONCILE-REPLACED-PR",
        status: "ready"
      )

    append_replaced_pr_evidence!(repo, linked_package)

    assert {:ok, %{applied_count: 0, status: "skipped", reason: "no_structured_pr_merge_evidence"}} =
             DeliveryReconciler.reconcile_work_package(repo, linked_package.id)

    assert repo.aggregate(WorkPackageDelivery, :count, :id) == 0
    assert repo.get!(WorkPackage, linked_package.id).status == "ready"
  end

  test "decision-log prose does not infer no-PR completion", %{repo: repo} do
    {work_request, _work_package, linked_package} =
      linked_slice!(repo,
        work_request_id: "WR-RECONCILE-NO-PR-PROSE",
        repo: "nextide/repo",
        work_package_id: "WP-RECONCILE-NO-PR-PROSE",
        status: "dispatched"
      )

    assert {:ok, _decision} =
             Repository.record_decision(repo, work_request.id, %{
               source_type: "orchestrator",
               created_by: "orchestrator-1",
               decision: "Slice completed without PR.",
               rationale: "Operator prose only.",
               scope_impact: "Advisory note."
             })

    assert {:ok, %{applied_count: 0, status: "skipped", reason: "no_structured_pr_merge_evidence"}} =
             DeliveryReconciler.reconcile_work_package(repo, linked_package.id)

    assert repo.aggregate(WorkPackageDelivery, :count, :id) == 0
    assert repo.get!(WorkPackage, linked_package.id).status == "dispatched"
  end

  defp append_legacy_merged_pr_evidence!(repo, package, number, head) do
    pr = pr_payload(number, head)
    append!(repo, package, "pr_attached", Map.put(pr, :source_tool, "attach_pr"))
    append!(repo, package, "pr_synced", Map.merge(pr, %{source_tool: "sync_pr", merge_state: %{merged: true}}))

    append!(
      repo,
      package,
      "github_pr_merged",
      Map.merge(pr, %{
        type: "github_pr_merge_reconciliation",
        source_tool: "operator_sync_prs",
        merged: true,
        merged_at: "2026-05-24T12:00:00Z",
        merge_commit_sha: "merge-sha-#{number}"
      })
    )
  end

  defp append_repaired_merged_pr_evidence!(repo, package, number, head) do
    append!(repo, package, "pr_synced", Map.merge(merged_payload(number, head), %{attachment_repair: true}))
  end

  defp append_replaced_pr_evidence!(repo, package) do
    for {number, head} <- [{100, "old-head"}, {101, "new-head"}] do
      append!(repo, package, "pr_attached", Map.put(pr_payload(number, head), :source_tool, "attach_pr"))
    end

    append!(repo, package, "pr_synced", merged_payload(100, "old-head"))
  end

  defp pr_payload(number, head) do
    %{
      type: "pr",
      url: "https://github.com/nextide/repo/pull/#{number}",
      repository: "nextide/repo",
      number: number,
      head_sha: head,
      base_branch: "main"
    }
  end

  defp merged_payload(number, head) do
    Map.merge(pr_payload(number, head), %{
      source_tool: "sync_pr",
      merged_at: "2026-05-24T12:00:00Z",
      merge_commit_sha: "merge-sha-#{number}",
      merge_state: %{merged: true}
    })
  end

  defp append!(repo, package, status, payload) do
    assert {:ok, _event} =
             PlanningRepository.append_progress_event(repo, %{
               work_package_id: package.id,
               summary: status,
               status: status,
               payload: payload
             })
  end

  defp linked_slice!(repo, overrides) do
    kind = Keyword.get(overrides, :kind, "mcp")
    status = Keyword.get(overrides, :status, "dispatched")
    request_id = Keyword.get_lazy(overrides, :work_request_id, fn -> "WR-DELIVERY-#{System.unique_integer([:positive])}" end)

    work_request = create_work_request!(repo, id: request_id, repo: Keyword.get(overrides, :repo, "nextide/example"))
    work_package_id = Keyword.get(overrides, :work_package_id, "WP-#{request_id}")
    work_package = create_work_package!(repo, work_request, id: work_package_id, kind: kind)

    work_package =
      repo.update!(
        Ecto.Changeset.change(work_package,
          status: status,
          dispatched_at: DateTime.utc_now(:microsecond)
        )
      )

    {work_request, work_package, work_package}
  end

  defp create_work_request!(repo, overrides \\ []) do
    assert {:ok, work_request} = Repository.create(repo, work_request_attrs(overrides))
    work_request
  end

  defp create_work_package!(repo, work_request, overrides) do
    attrs = WorkPackageFactory.attrs(Keyword.merge([repo: work_request.repo, status: "planned"], overrides))
    assert {:ok, work_package} = CanonicalWorkPackageFixtures.add_work_package(repo, work_request.id, attrs)
    work_package
  end

  defp work_request_attrs(overrides) do
    defaults = %{
      id: "WR-DELIVERY-#{System.unique_integer([:positive])}",
      title: "Close delivered WorkRequest slices",
      repo: "nextide/example",
      base_branch: "main",
      work_type: "feature",
      human_description: "Record closeout truth for delivered slices.",
      constraints: %{"allowed_paths" => ["elixir/lib"], "forbidden_paths" => [], "requires_secret" => false},
      desired_dispatch_shape: "orchestrator_led_feature_branch"
    }

    Enum.into(overrides, defaults)
  end

  defp delivery_attrs(overrides) do
    defaults = %{
      idempotency_key: "delivery-#{System.unique_integer([:positive])}",
      recorded_by: "delivery-worker"
    }

    Enum.into(overrides, defaults)
  end
end
