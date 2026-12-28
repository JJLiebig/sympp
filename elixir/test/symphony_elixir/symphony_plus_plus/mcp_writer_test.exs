Code.require_file("../../support/symphony_plus_plus/mcp_case.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.MCPWriterTest do
  use SymphonyElixir.SymphonyPlusPlus.MCPCase

  alias SymphonyElixir.{FakeGitHubClient, GitHubPullRequestFixtures}
  alias SymphonyElixir.SymphonyPlusPlus.{Dashboard, OperatorAudit, ProductTree}
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{DryClient, MergeReconciler, PullRequest}
  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Repository, WorkPackageLaunch}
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

  test "waiting edits and reports leave a connection for reads and preserve the concurrent change", %{request: request} do
    claim(request)
    unowned = create_work_request!(Repo, %{title: "First edit"})
    MCPHarness.observe_lock_requests()

    assert {:ok, edits} =
             Repository.write(Repo, fn ->
               Repo.update!(Ecto.Changeset.change(request, title: "Committed"))
               edits = for target <- [request, unowned], do: Task.async(fn -> edit_description(target.id) end)
               edits = [Task.async(fn -> call("set_report", request.id, %{"brief" => "Published"}) end) | edits]
               Enum.each(edits, &MCPHarness.assert_lock_requested/1)

               read = Task.async(fn -> call("read_work_request", request.id, %{"view" => "request"}) end)
               assert %{"result" => %{"structuredContent" => %{"work_request" => %{"title" => "Original"}}}} = Task.await(read)
               {:ok, edits}
             end)

    for edit <- edits, do: assert(%{"result" => %{"isError" => false}} = Task.await(edit))
    assert %{human_description: "Updated"} = Repo.reload!(unowned)
    assert %{title: "Committed", human_description: "Updated", report: %{"brief" => %{"text" => "Published"}}} = Repo.reload!(request)
  end

  test "a chief can ask and resolve while an edit holds the writer", %{request: request} do
    ask = %{"work_request_id" => request.id, "question" => "Which target?"}
    assert %{"result" => %{"structuredContent" => %{"ask" => %{"id" => id}}}} = chief("ask", ask)
    MCPHarness.observe_lock_requests()

    assert {:ok, {opening, resolving}} =
             Repository.write(Repo, fn ->
               opening = Task.async(fn -> chief("ask", %{ask | "question" => "Which branch?"}) end)
               resolving = Task.async(fn -> chief("resolve_ask", %{"ask_id" => id, "to" => "withdrawn"}) end)
               MCPHarness.assert_lock_requested(opening)
               MCPHarness.assert_lock_requested(resolving)
               {:ok, {opening, resolving}}
             end)

    assert %{"result" => %{"structuredContent" => %{"ask" => %{"question" => "Which branch?"}}}} = Task.await(opening)
    assert %{"result" => %{"isError" => false}} = Task.await(resolving)
  end

  test "a writer outside the queue returns a retryable busy error without applying the requested change", %{request: request} do
    claim(request)
    {:ok, package} = Requests.add_work_package(Repo, request.id, %{title: "Publish", goal: "Publish"})
    other = create_work_request!(Repo, %{title: "Dependency"})
    target = %{"kind" => "work_request", "id" => other.id}
    id = request.id
    ask = %{"work_request_id" => id, "question" => "Which target?"}
    assert %{"result" => %{"structuredContent" => %{"ask" => %{"id" => ask_id}}}} = chief("ask", ask)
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
    assert_busy(edit_description(id))
    assert_busy(call("create_work_request", new_request()))
    assert_busy(call("move_work_request", id, %{"repo" => "nextide/destination", "rationale" => "Move the project"}))
    assert_busy(call("set_report", id, %{"brief" => "Updated"}))
    assert_busy(call("set_blocker", %{"work_package_id" => package.id, "active" => true, "summary" => "Wait", "blocked_step" => "deliver", "target" => target}))
    assert_busy(chief("ask", Map.put(ask, "question", "Another?")))
    assert_busy(chief("resolve_ask", %{"ask_id" => ask_id, "to" => "withdrawn"}))
    assert_busy(chief("release_work_request", %{"work_request_id" => id}))
    assert_busy(chief("complete_work_request", %{"work_request_id" => id}))
    assert_busy(chief("complete_work_request", %{"work_request_id" => id, "then" => "archive"}))
    assert_busy(chief("complete_work_request", %{"work_request_id" => id, "then" => "delete"}))
    send(writer.pid, :release)
    Task.await(writer)
    assert Repo.reload!(request).human_description == request.human_description
    assert Repo.reload!(request).report == request.report
    assert is_nil(Repo.reload!(request).operator_completed_at)
    refute Repo.get_by(OperatorAudit, target_id: id)
    assert {:ok, _, :held} = Ownership.acquire(Repo, id, test_terminal("owner"))
    assert %{"result" => %{"isError" => false}} = call("set_report", id, %{"brief" => "Retried"})
  end

  defp assert_busy(response) do
    assert %{"error" => %{"code" => -32_000, "data" => %{"code" => "database_busy", "next_action" => "retry"}}} = response
  end

  defp chief(name, args) do
    params = %{"name" => name, "arguments" => args}
    MCPHarness.request(%{"jsonrpc" => "2.0", "id" => 1, "method" => "tools/call", "params" => params}, repo: Repo, terminal: "chief", labels: %{"sympp.role" => "chief"})
  end

  defp new_request do
    %{"repo" => "nextide/repo", "base_branch" => "main", "title" => "New intake", "work_type" => "feature", "description" => "Accept new work"}
  end

  test "intake, moves, blockers and releases wait for a local writer without losing changes", %{request: request} do
    moving = create_work_request!(Repo, %{title: "Moving"})
    releasing = create_work_request!(Repo, %{title: "Releasing"})
    Enum.each([request, moving, releasing], &claim/1)
    {:ok, package} = Requests.add_work_package(Repo, request.id, %{title: "Publish", goal: "Publish"})
    target = %{"kind" => "work_request", "id" => releasing.id}
    blocker = %{"work_package_id" => package.id, "active" => true, "summary" => "Wait", "blocked_step" => "deliver", "target" => target}
    MCPHarness.observe_lock_requests()

    assert {:ok, jobs} =
             Repository.write(Repo, fn ->
               jobs = [
                 Task.async(fn -> call("create_work_request", new_request()) end),
                 Task.async(fn -> call("move_work_request", moving.id, %{"repo" => "nextide/destination", "rationale" => "Move the project"}) end),
                 Task.async(fn -> call("set_blocker", blocker) end),
                 Task.async(fn -> chief("release_work_request", %{"work_request_id" => releasing.id}) end)
               ]

               Enum.each(jobs, &MCPHarness.assert_lock_requested/1)
               {:ok, jobs}
             end)

    for job <- jobs, do: assert(%{"result" => %{"isError" => false}} = Task.await(job))
    assert %{repo: "nextide/destination"} = Repo.reload!(moving)
    assert is_nil(Ownership.owner(Repo, releasing.id))
  end

  test "completion sees the package committed by a preceding writer", %{request: request} do
    claim(request)
    MCPHarness.observe_lock_requests()

    assert {:ok, {job, package}} =
             Repository.write(Repo, fn ->
               job = Task.async(fn -> call("complete_work_request", request.id, %{}) end)
               MCPHarness.assert_lock_requested(job)
               {:ok, package} = Requests.add_work_package(Repo, request.id, %{title: "Last edit", goal: "Publish"})
               {:ok, {job, package}}
             end)

    assert %{"result" => %{"isError" => false}} = Task.await(job)
    assert %DateTime{} = Repo.reload!(request).operator_completed_at
    assert %{outcome: "skipped"} = Repo.get_by!(WorkPackageDelivery, work_package_id: package.id)
  end

  test "a chief completes and follows up in the same queued transaction", %{request: request} do
    MCPHarness.observe_lock_requests()

    for action <- ["archive", "delete"] do
      args = %{"work_request_id" => request.id, "then" => action}

      job =
        Repository.with_writer(Repo, fn ->
          job = Task.async(fn -> chief("complete_work_request", args) end)
          MCPHarness.assert_lock_requested(job)
          job
        end)

      assert %{"result" => %{"isError" => false}} = Task.await(job)
    end

    assert is_nil(Repo.reload(request))

    actions =
      for %OperatorAudit{target_id: id, tool_metadata: %{"then" => action}} <- Repo.all(OperatorAudit), id == request.id, do: action

    assert Enum.sort(actions) == ["archive", "delete"]
  end

  test "recording a revision with a live worker does not call Herdr inside a transaction", %{request: request} do
    claim(request)
    {package, _metadata} = attached_pr(request)
    {:ok, skipped} = Requests.add_work_package(Repo, request.id, %{title: "Skip", goal: "Drop"})
    worker = %{"state" => "live", "labels" => %{"sympp.role" => "worker", "sympp.work_package_id" => package.id}}
    terminals = %{"worker" => worker, "owner" => %{"state" => "live", "labels" => %{}}}
    :ok = Ownership.observe_core(Repo, "test-core", nil, terminals, [package.id], DateTime.utc_now())
    parent = self()
    previous = Application.get_env(:symphony_elixir, :sympp_herdr_core)
    on_exit(fn -> Application.put_env(:symphony_elixir, :sympp_herdr_core, previous) end)

    Application.put_env(:symphony_elixir, :sympp_herdr_core, fn ->
      if Repo.in_transaction?(), do: send(parent, :herdr_in_transaction)
      {:ok, %{core_id: "test-core", terminals: terminals}}
    end)

    assert %{"result" => %{"isError" => false}} = edit_description(request.id)
    refute_received :herdr_in_transaction

    assert {:ok, detail} = Dashboard.work_request_detail(Repo, request.id)
    expected = detail.product_tree |> Jason.encode!() |> Jason.decode!() |> Map.drop(["latest_revision", "execution_graph"])
    assert {:ok, %{latest_revision: %{tree_snapshot: ^expected}}} = ProductTree.tree_for_work_request(Repo, request.id)

    assert %{"result" => %{"isError" => false}} = call("close_work_package", %{"work_package_id" => skipped.id, "outcome" => "skipped"})
    refute_received :herdr_in_transaction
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

  test "a waiting open PR sync cannot qualify a package using the previous dispatch review", %{request: request} do
    claim(request)
    {package, _metadata} = attached_pr(request)
    previous = Application.get_env(:symphony_elixir, :sympp_github_client)
    Application.put_env(:symphony_elixir, :sympp_github_client, FakeGitHubClient)

    on_exit(fn ->
      if previous do
        Application.put_env(:symphony_elixir, :sympp_github_client, previous)
      else
        Application.delete_env(:symphony_elixir, :sympp_github_client)
      end
    end)

    MCPHarness.observe_lock_requests()

    {:ok, {dispatch, sync}} =
      Repository.write(Repo, fn ->
        dispatch = Task.async(fn -> WorkPackageDispatch.dispatch(Repo, request.id, package.id, review_mode: "fast") end)
        MCPHarness.assert_lock_requested(dispatch)

        sync =
          Task.async(fn ->
            metadata = GitHubPullRequestFixtures.metadata(11, "abc1234") |> Map.put("check_summary", %{"status" => "passing"})
            FakeGitHubClient.put_response(request.repo, 11, metadata)
            call("sync_pr", request.id, %{"work_package_id" => package.id, "number" => 11})
          end)

        MCPHarness.assert_lock_requested(sync)
        {:ok, {dispatch, sync}}
      end)

    assert {:ok, %{work_package: %{review_id: review_id}}} = Task.await(dispatch)
    assert is_binary(review_id)
    assert %{"error" => %{"data" => %{"code" => "review_changed"}}} = Task.await(sync)
    assert %{status: "dispatched", review_id: ^review_id} = Repo.reload!(package)
  end

  test "dispatch handoff can finish after a local writer without losing the prepared checkout" do
    {fixture, request, package} = checkout_dispatch()

    {:ok, handoff} =
      Repository.write(Repo, fn ->
        task = Task.async(fn -> WorkPackageLaunch.hand_off(Config.default(repo: Repo), test_terminal("owner"), package, "codex", fixture.repo_root) end)
        pid = task.pid
        assert_receive {:lock_requested, ^pid}, 10_000
        {:ok, task}
      end)

    assert {:ok, %{assignment_file: file, launch_line: line}} = Task.await(handoff)
    assert File.regular?(file)
    assert is_binary(line)
    assert File.dir?(Repo.reload!(package).worktree_path)

    {:ok, refresh} =
      Repository.write(Repo, fn ->
        task = Task.async(fn -> WorkPackageLaunch.refresh_assignments(Repo, request.id, [%{"op" => "update_request"}]) end)
        pid = task.pid
        assert_receive {:lock_requested, ^pid}, 5_000
        {:ok, task}
      end)

    refute Map.has_key?(Task.await(refresh), "assignment_refresh_failed")
  end

  test "a close ahead of registration rolls back the prepared Git checkout" do
    {fixture, _request, package} = checkout_dispatch()
    before = TestSupport.git_output!(fixture.repo_root, ["worktree", "list", "--porcelain"])
    close = fn -> call("close_work_package", %{"work_package_id" => package.id, "outcome" => "abandoned", "rationale" => "Cancelled"}) end
    {ending, result} = handoff_after(fixture, package, close)
    assert %{"result" => %{"isError" => false}} = ending
    assert {:error, {:worktree_record_failed, :stale_dispatch}} = result
    assert %{status: "ended", worktree_path: nil} = Repo.reload!(package)
    assert TestSupport.git_output!(fixture.repo_root, ["worktree", "list", "--porcelain"]) == before
  end

  test "a handoff cannot publish a replacement review with the prior launch line" do
    {fixture, request, package} = checkout_dispatch()
    replay = fn -> WorkPackageDispatch.dispatch(Repo, request.id, package.id, review_mode: "fast", launch_machine: "another") end
    {dispatch, result} = handoff_after(fixture, package, replay)
    assert {:ok, %{work_package: %{review_mode: "fast"}}} = dispatch
    assert {:error, :stale_dispatch} = result
  end

  test "a busy decision can be retried through the writer queue without consuming a sequence", %{request: request} do
    record = fn -> call("record_decision", request.id, %{"decision" => "Keep scope", "rationale" => "Approved", "scope_impact" => "None"}) end
    %{rows: [[path]]} = Repo.query!("SELECT file FROM pragma_database_list WHERE name = 'main'")
    {:ok, writer} = Exqlite.Sqlite3.open(path)

    try do
      :ok = Exqlite.Sqlite3.execute(writer, "BEGIN IMMEDIATE")
      assert %{"error" => %{"code" => -32_000, "data" => %{"code" => "database_busy", "next_action" => "retry"}}} = record.()
    after
      :ok = Exqlite.Sqlite3.close(writer)
    end

    MCPHarness.observe_lock_requests()

    {:ok, retry} =
      Repository.write(Repo, fn ->
        retry = Task.async(record)
        MCPHarness.assert_lock_requested(retry)
        {:ok, retry}
      end)

    assert %{"result" => %{"structuredContent" => %{"decision_log_entry" => %{"sequence" => 1, "id" => id}}}} = Task.await(retry)
    assert {:ok, [%{id: ^id, sequence: 1}]} = Requests.list_decisions(Repo, request.id)
  end

  defp handoff_after(fixture, package, prior) do
    {:ok, {writer, handoff}} =
      Repository.write(Repo, fn ->
        writer = Task.async(prior)
        MCPHarness.assert_lock_requested(writer)
        handoff = Task.async(fn -> WorkPackageLaunch.hand_off(Config.default(repo: Repo), test_terminal("owner"), package, "codex", fixture.repo_root) end)
        pid = handoff.pid
        assert_receive {:lock_requested, ^pid}, 10_000
        {:ok, {writer, handoff}}
      end)

    {Task.await(writer), Task.await(handoff)}
  end

  defp checkout_dispatch do
    fixture = TestSupport.git_repo_fixture!("main")
    previous = System.get_env("CODEX_HOME")
    System.put_env("CODEX_HOME", Path.join(fixture.root, "codex-home"))
    on_exit(fn -> restore_env("CODEX_HOME", previous) end)
    request = create_work_request!(Repo, %{repo: fixture.repo_root})
    {:ok, planned} = Requests.add_work_package(Repo, request.id, %{title: "Checkout", goal: "Prepare", acceptance_criteria: ["Available"]})
    {:ok, %{work_package: package}} = WorkPackageDispatch.dispatch(Repo, request.id, planned.id, review_mode: "none", launch_machine: "testbox")
    claim(request)
    MCPHarness.observe_lock_requests()
    {fixture, request, package}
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
