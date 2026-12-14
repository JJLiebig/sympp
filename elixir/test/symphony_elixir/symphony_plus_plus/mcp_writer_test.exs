Code.require_file("../../support/symphony_plus_plus/mcp_case.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.MCPWriterTest do
  use SymphonyElixir.SymphonyPlusPlus.MCPCase

  alias SymphonyElixir.GitHubPullRequestFixtures
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{DryClient, MergeReconciler, PullRequest}
  alias SymphonyElixir.SymphonyPlusPlus.MCP.Repository
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Qualification, WorkPackageDelivery, WorkPackageDispatch}
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository, as: Requests

  setup %{repo: repo} do
    request = create_work_request!(repo, %{title: "Original", repo: "nextide/repo"})

    :ok = Repository.ensure_migrated(repo)
    %{rows: [[path]]} = repo.query!("SELECT file FROM pragma_database_list WHERE name = 'main'")
    second = start_supervised!({repo, database: path, name: nil, pool_size: 1, busy_timeout: 0}, id: :second)
    repo.put_dynamic_repo(second)
    :ok = Repository.ensure_migrated(repo)
    {:ok, request: request}
  end

  test "a waiting edit leaves the spare connection available for reads and preserves the concurrent change", %{request: request} do
    claim(request)
    unowned = create_work_request!(Repo, %{title: "First edit"})
    MCPHarness.observe_lock_requests()

    assert {:ok, edits} =
             Repository.write(Repo, fn ->
               Repo.update!(Ecto.Changeset.change(request, title: "Committed"))
               edits = for target <- [request, unowned], do: Task.async(fn -> edit_description(target.id) end)
               Enum.each(edits, &MCPHarness.assert_lock_requested/1)

               read = Task.async(fn -> call("read_work_request", request.id, %{"view" => "request"}) end)
               assert %{"result" => %{"structuredContent" => %{"work_request" => %{"title" => "Original"}}}} = Task.await(read)
               {:ok, edits}
             end)

    for edit <- edits, do: assert(%{"result" => %{"isError" => false}} = Task.await(edit))
    assert %{human_description: "Updated"} = Repo.reload!(unowned)
    assert %{title: "Committed", human_description: "Updated"} = Repo.reload!(request)
  end

  test "a writer outside the queue returns a retryable busy error with no edit", %{request: request} do
    claim(request)
    parent = self()

    writer =
      Task.async(fn ->
        Repo.transaction(
          fn ->
            send(parent, :locked)
            assert_receive :release, 5_000
          end,
          mode: :immediate
        )
      end)

    assert_receive :locked, 5_000
    assert %{"error" => %{"code" => -32_000, "data" => %{"code" => "database_busy", "next_action" => "retry"}}} = edit_description(request.id)
    send(writer.pid, :release)
    Task.await(writer)
    assert Repo.reload!(request).human_description == request.human_description
  end

  test "an attached merged PR and concurrent identical package closes survive a competing writer", %{request: request} do
    claim(request)
    {package, metadata} = attached_pr(request)
    {:ok, skipped} = Requests.add_work_package(Repo, request.id, %{title: "Skip", goal: "Drop"})
    close = fn -> call("close_work_package", %{"work_package_id" => skipped.id, "outcome" => "skipped"}) end
    MCPHarness.observe_lock_requests()

    {:ok, [merge, first, second]} =
      Repository.write(Repo, fn ->
        tasks = [Task.async(fn -> MergeReconciler.reconcile_work_package(Repo, package.id, client: DryClient, metadata: metadata) end), Task.async(close), Task.async(close)]
        Enum.each(tasks, &MCPHarness.assert_lock_requested/1)
        {:ok, tasks}
      end)

    assert {:ok, %{status: "merged"}} = Task.await(merge)
    assert %{outcome: "pr_merged"} = Repo.get_by!(WorkPackageDelivery, work_package_id: package.id)
    for task <- [first, second], do: assert(%{"result" => %{"isError" => false}} = Task.await(task))
    assert %{outcome: "skipped"} = Repo.get_by!(WorkPackageDelivery, work_package_id: skipped.id)
    assert %{"error" => %{"data" => %{"code" => "delivery_outcome_conflict"}}} = call("close_work_package", %{"work_package_id" => package.id, "outcome" => "skipped"})
  end

  test "an abandoned package cannot be reported as merged after waiting for the writer", %{request: request} do
    claim(request)
    {package, metadata} = attached_pr(request)
    MCPHarness.observe_lock_requests()

    {:ok, {close, merge}} =
      Repository.write(Repo, fn ->
        close = Task.async(fn -> call("close_work_package", %{"work_package_id" => package.id, "outcome" => "abandoned", "rationale" => "Cancelled"}) end)
        MCPHarness.assert_lock_requested(close)
        merge = Task.async(fn -> MergeReconciler.reconcile_work_package(Repo, package.id, client: DryClient, metadata: metadata) end)
        MCPHarness.assert_lock_requested(merge)
        {:ok, {close, merge}}
      end)

    assert %{"result" => %{"isError" => false}} = Task.await(close)
    assert {:ok, %{status: "error", reason: "not_merge_ready"}} = Task.await(merge)
    assert %{outcome: "abandoned"} = Repo.get_by!(WorkPackageDelivery, work_package_id: package.id)
  end

  defp claim(request), do: assert({:ok, _, :acquired} = Ownership.acquire(Repo, request.id, test_terminal("owner")))

  defp attached_pr(request) do
    {:ok, merged} = Requests.add_work_package(Repo, request.id, %{title: "PR", goal: "Merge", acceptance_criteria: ["Close when merged"]})

    {:ok, %{work_package: package}} = WorkPackageDispatch.dispatch(Repo, request.id, merged.id, review_mode: "none")
    {:ok, ref} = PullRequest.parse_number(11, request.repo)
    {:ok, payload} = PullRequest.metadata(GitHubPullRequestFixtures.metadata(11, "abc1234"), ref, nil)
    :ok = Qualification.record_pr(Repo, Actor.from_terminal(test_terminal("owner")), package, payload)
    metadata = GitHubPullRequestFixtures.metadata(11, "abc1234", merged?: true)
    {package, metadata}
  end

  defp edit_description(id), do: call("edit_plan", id, %{"ops" => [%{"op" => "update_request", "description" => "Updated"}]})

  defp call(name, id, args), do: call(name, Map.put(args, "work_request_id", id))

  defp call(name, args) do
    params = %{"name" => name, "arguments" => args}
    MCPHarness.request(%{"jsonrpc" => "2.0", "id" => 1, "method" => "tools/call", "params" => params}, repo: Repo, terminal: "owner")
  end
end
