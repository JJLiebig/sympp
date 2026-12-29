defmodule SymphonyElixir.SymphonyPlusPlus.WorktreeCleanupQueueTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.GitHubPullRequestFixtures
  alias SymphonyElixir.SymphonyPlusPlus.AgentRuns.AgentRun
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{DryClient, MergeReconciler}
  alias SymphonyElixir.SymphonyPlusPlus.Observer
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Lifecycle
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeCleanupQueue
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeCleanupQueue.Entry
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeLifecycle
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository, as: WorkRequestRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest
  alias SymphonyElixir.TestSupport
  alias SymphonyElixir.WorkPackageFactory

  setup_all do
    database_path = WorkPackageFactory.database_path()
    start_supervised!({Repo, database: database_path, pool_size: 1})
    assert :ok = WorkPackageRepository.migrate(Repo)
    on_exit(fn -> File.rm(database_path) end)
    {:ok, repo: Repo}
  end

  setup %{repo: repo} do
    repo.delete_all(Entry)
    repo.delete_all(WorkPackage)
    repo.delete_all(WorkRequest)
    :ok
  end

  @tag skip: match?({:win32, _}, :os.type())
  test "a cleanup batch retains only the checkout of an exact live dispatched worker", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-cleanup-worker")
    home = use_codex_home!(fixture.root)
    command = install_herdr_stub!(fixture.root)
    assert :ok = WorktreeCleanupQueue.reconcile(repo)
    refute File.exists?(command <> ".calls")

    [live, other] =
      for id <- ["keep", "remove"] do
        package = prepared_package!(repo, fixture.repo_root, home, id, "fix/cleanup-#{id}")
        ended = repo.update!(Ecto.Changeset.change(package, status: "ended", launch_machine: "machine"))
        assert :ok = Lifecycle.apply_terminal_effects(repo, ended)
        ended
      end

    terminals =
      for package <- [live, other] do
        %{address: "machine/#{package.id}", name: live.id, state: "live", labels: %{"sympp.role" => "worker", "sympp.work_package_id" => package.id}}
      end

    File.write!(command <> ".reply", Jason.encode!(%{id: 1, result: %{terminals: terminals}}) <> "\n")
    assert :ok = WorktreeCleanupQueue.reconcile(repo, base_backoff_ms: 60_000)
    assert [%Entry{attempts: 1, last_error: ":active_runtime"} = entry] = repo.all(Entry)
    assert entry.work_package_id == live.id
    assert File.dir?(live.worktree_path)
    refute File.exists?(other.worktree_path)
    assert :ok = WorktreeCleanupQueue.reconcile(repo)
    assert File.read!(command <> ".calls") == "scan\n"

    File.write!(command <> ".reply", Jason.encode!(%{id: 1, result: %{terminals: []}}) <> "\n")
    repo.update!(Ecto.Changeset.change(entry, next_attempt_at: nil))
    assert :ok = WorktreeCleanupQueue.reconcile(repo)
    assert repo.all(Entry) == []
    refute File.exists?(live.worktree_path)
  end

  @tag skip: match?({:win32, _}, :os.type())
  test "only failed stops start a five-minute limit and a fresh heartbeat still protects the checkout", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-cleanup-limit")
    home = use_codex_home!(fixture.root)
    command = install_herdr_stub!(fixture.root)
    package = prepared_package!(repo, fixture.repo_root, home, "stuck", "fix/cleanup-limit")
    ended = repo.update!(Ecto.Changeset.change(package, status: "ended", launch_machine: "machine"))
    assert :ok = Lifecycle.apply_terminal_effects(repo, ended)
    terminal = %{address: "machine/stuck", name: package.id, state: "live", labels: %{"sympp.role" => "worker", "sympp.work_package_id" => package.id}}
    File.write!(command <> ".reply", Jason.encode!(%{id: 1, result: %{terminals: [terminal]}}) <> "\n")

    assert :ok = Observer.observe_terminals(repo, :unavailable)
    refute File.exists?(command <> ".stops")
    assert is_nil(repo.one!(Entry).first_stop_failed_at)

    File.write!(command <> ".get", Jason.encode!(terminal))
    assert :ok = Observer.observe_terminals(repo, :unavailable)
    assert %DateTime{} = first = repo.one!(Entry).first_stop_failed_at
    assert :ok = Observer.observe_terminals(repo, :unavailable)
    assert File.read!(command <> ".stops") == "machine/stuck\nmachine/stuck\n"
    assert repo.one!(Entry).first_stop_failed_at == first

    deadline = DateTime.add(first, 300, :second)
    assert :ok = WorktreeCleanupQueue.reconcile(repo, now: DateTime.add(deadline, -1, :microsecond), base_backoff_ms: 60_000)
    assert repo.one!(Entry).next_attempt_at == deadline
    assert File.dir?(package.worktree_path)

    run = repo.insert!(AgentRun.create_changeset(%{work_package_id: package.id, status: "running"}))
    assert :ok = WorktreeCleanupQueue.reconcile(repo, now: deadline)
    assert File.dir?(package.worktree_path)
    assert DateTime.after?(repo.one!(Entry).next_attempt_at, deadline)

    repo.update!(Ecto.Changeset.change(run, status: "stopped"))
    assert :ok = WorktreeCleanupQueue.reconcile(repo, now: repo.one!(Entry).next_attempt_at)
    assert repo.all(Entry) == []
    refute File.exists?(package.worktree_path)
  end

  test "a merge wakes cleanup after the delivery transaction commits", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-cleanup-merge")
    home = use_codex_home!(fixture.root)
    {_request, package} = prepared_linked_package!(repo, fixture.repo_root, home, "WR-CLEANUP-MERGE", "fix/cleanup-merge")
    url = "https://github.com/#{package.repo}/pull/42"
    metadata = GitHubPullRequestFixtures.metadata(42, "head", merged?: true) |> Map.put("html_url", url)
    payload = %{"type" => "pr", "source_tool" => "attach_pr", "url" => url, "repository" => package.repo, "number" => 42, "head_sha" => "head"}

    assert {:ok, _} = PlanningRepository.append_progress_event(repo, %{work_package_id: package.id, status: "pr_attached", summary: "PR attached", payload: payload})

    # The queue may consume every pre-commit wake before another connection can see the row.
    Process.register(self(), WorktreeCleanupQueue)
    handler = {__MODULE__, make_ref()}
    :ok = :telemetry.attach(handler, repo.config()[:telemetry_prefix] ++ [:query], &observe_commit/4, self())
    on_exit(fn -> :telemetry.detach(handler) end)
    assert {:ok, %{status: "merged"}} = MergeReconciler.reconcile_work_package(repo, package.id, client: DryClient, metadata: metadata)
    assert [%Entry{}] = repo.all(Entry)
    {:messages, messages} = Process.info(self(), :messages)
    assert :committed in messages
    assert List.last(Enum.filter(messages, &(&1 in [:committed, {:"$gen_cast", :wake}]))) == {:"$gen_cast", :wake}
  end

  defp observe_commit(_, _, %{query: query}, caller) when query in ["commit", "COMMIT"] and caller == self(), do: send(caller, :committed)
  defp observe_commit(_, _, _, _), do: :ok

  test "transient filesystem obstruction stays queued and clears after recovery", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-cleanup-queue-retry")
    codex_home = use_codex_home!(fixture.root)
    package = prepared_package!(repo, fixture.repo_root, codex_home, "WP-CLEANUP-RETRY", "fix/cleanup-retry")

    assert :ok = WorktreeCleanupQueue.enqueue_terminal(repo, package, codex_home: codex_home)
    assert repo.all(Entry) == []

    ended = repo.update!(Ecto.Changeset.change(package, status: "ended"))
    assert :ok = Lifecycle.apply_terminal_effects(repo, ended)
    assert [%Entry{attempts: 0}] = repo.all(Entry)

    unavailable_root = fixture.repo_root <> "-unavailable"
    File.rename!(fixture.repo_root, unavailable_root)

    assert :ok = WorktreeCleanupQueue.reconcile(repo, codex_home: codex_home, base_backoff_ms: 1, max_backoff_ms: 1)
    assert [%Entry{attempts: 1, next_attempt_at: %DateTime{}} = entry] = repo.all(Entry)
    assert File.dir?(package.worktree_path)

    File.rename!(unavailable_root, fixture.repo_root)
    repo.update!(Ecto.Changeset.change(entry, next_attempt_at: ~U[2000-01-01 00:00:00.000000Z]))

    assert :ok = WorktreeCleanupQueue.reconcile(repo, codex_home: codex_home, base_backoff_ms: 1, max_backoff_ms: 1)
    assert repo.all(Entry) == []
    refute File.exists?(package.worktree_path)
    assert repo.get!(WorkPackage, package.id).worktree_path == nil
  end

  test "supervised startup resumes an archived request cleanup", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-cleanup-queue-startup")
    codex_home = use_codex_home!(fixture.root)
    {request, package} = prepared_linked_package!(repo, fixture.repo_root, codex_home, "WR-CLEANUP-STARTUP", "fix/cleanup-startup")

    assert {:ok, _delivery} =
             CanonicalWorkPackageFixtures.end_work_package(repo, request.id, package.id, %{
               outcome: "completed_no_pr",
               idempotency_key: "cleanup-startup-delivered",
               no_pr_evidence: "Completed work resumes queued cleanup after archive."
             })

    assert {:ok, _archived} = WorkRequestService.archive(repo, request.id)
    assert [%Entry{}] = repo.all(Entry)

    name = Module.concat(__MODULE__, StartupReconciler)

    reconciler_opts =
      [repo: repo, name: name, cleanup_opts: [codex_home: codex_home], base_backoff_ms: 1]

    reconciler = start_supervised!({WorktreeCleanupQueue, reconciler_opts})
    # The startup continuation finishes before the server answers a system message.
    :sys.get_state(reconciler)

    assert repo.all(Entry) == []
    refute File.exists?(package.worktree_path)
  end

  test "request deletion keeps cleanup after the owning rows are gone", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-cleanup-queue-delete")
    codex_home = use_codex_home!(fixture.root)
    {request, package} = prepared_linked_package!(repo, fixture.repo_root, codex_home, "WR-CLEANUP-DELETE", "fix/cleanup-delete")

    assert {:ok, deleted_id} = WorkRequestService.delete(repo, request.id)
    assert deleted_id == request.id
    assert repo.get(WorkRequest, request.id) == nil
    assert repo.get(WorkPackage, package.id) == nil
    assert [%Entry{work_package_id: package_id}] = repo.all(Entry)
    assert package_id == package.id

    assert :ok = WorktreeCleanupQueue.reconcile(repo, codex_home: codex_home)
    assert repo.all(Entry) == []
    refute File.exists?(package.worktree_path)
  end

  test "never-started archive and later retention leave a prepared worktree and history intact", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-never-started-cleanup")
    codex_home = use_codex_home!(fixture.root)
    {request, package} = prepared_linked_package!(repo, fixture.repo_root, codex_home, "WR-NEVER-CLEANUP", "fix/never-started")
    repo.update!(Ecto.Changeset.change(package, status: "planned"))
    now = DateTime.utc_now(:microsecond)
    repo.update!(Ecto.Changeset.change(request, inserted_at: DateTime.add(now, -90, :day)))

    assert {:ok, %{archived_ids: [id]}} = WorkRequestService.retention_pass(repo, now: now, delete_after_days: 1)
    assert id == request.id
    assert repo.get!(WorkRequest, id).archive_reason == "never_started"

    assert {:ok, %{deleted_ids: []}} = WorkRequestService.retention_pass(repo, now: DateTime.add(now, 100, :day), delete_after_days: 1)
    assert repo.get!(WorkRequest, id).archive_reason == "never_started"
    assert repo.get!(WorkPackage, package.id).worktree_path == package.worktree_path
    assert repo.all(Entry) == []
    assert :ok = WorktreeCleanupQueue.reconcile(repo, codex_home: codex_home)
    assert File.dir?(package.worktree_path)

    assert {:ok, restored} = WorkRequestService.restore(repo, id)
    assert restored.archived_at == nil
    assert repo.all(Entry) == []
    assert File.dir?(package.worktree_path)
  end

  test "offline background reconciliation preserves existing cleanup obligations and source trees", %{repo: repo} do
    fixture = TestSupport.git_repo_fixture!("main", prefix: "sympp-offline-cleanup")
    codex_home = use_codex_home!(fixture.root)
    {_request, package} = prepared_linked_package!(repo, fixture.repo_root, codex_home, "WR-OFFLINE", "fix/offline")
    repo.update!(Ecto.Changeset.change(package, status: "ended"))
    assert :ok = WorktreeCleanupQueue.enqueue_terminal(repo, %{package | status: "ended"}, codex_home: codex_home)
    [obligation] = repo.all(Entry)
    before = File.ls!(package.worktree_path)
    previous = System.get_env("SYMPP_OFFLINE_SANDBOX")
    System.put_env("SYMPP_OFFLINE_SANDBOX", "1")

    try do
      assert :ok = WorktreeCleanupQueue.reconcile(repo, codex_home: codex_home)
      assert repo.all(Entry) == [obligation]
      assert File.ls!(package.worktree_path) == before

      assert {:error, :offline_sandbox} = WorktreeLifecycle.prepare(repo, "missing", %{}, [])
      assert {:error, :offline_sandbox} = WorktreeLifecycle.cleanup(repo, "missing", [])
      assert {:error, :offline_sandbox} = WorktreeLifecycle.validate_cleanup(repo, "missing", [])
      assert {:error, :offline_sandbox} = WorktreeLifecycle.cleanup_obligation(package, [])
      assert {:error, :offline_sandbox} = WorktreeLifecycle.cleanup_obligation(repo, obligation, [])
    after
      if previous, do: System.put_env("SYMPP_OFFLINE_SANDBOX", previous), else: System.delete_env("SYMPP_OFFLINE_SANDBOX")
    end
  end

  defp prepared_linked_package!(repo, repo_root, codex_home, request_id, branch) do
    assert {:ok, request} = WorkRequestRepository.create(repo, work_request_attrs(request_id))
    package = prepared_package!(repo, repo_root, codex_home, "#{request_id}-WP", branch, work_request_id: request.id)
    {request, package}
  end

  defp prepared_package!(repo, repo_root, codex_home, id, branch, overrides \\ []) do
    assert {:ok, package} =
             WorkPackageRepository.create(repo, WorkPackageFactory.attrs(Keyword.merge([id: id], overrides)))

    assert {:ok, prepared} =
             WorktreeLifecycle.prepare(
               repo,
               package.id,
               %{"repo_root" => repo_root, "base_branch" => "main", "branch" => branch},
               codex_home: codex_home
             )

    prepared.work_package
  end

  defp work_request_attrs(id) do
    %{
      id: id,
      title: id,
      repo: "nextide/example",
      base_branch: "main",
      work_type: "feature",
      human_description: "Test durable cleanup.",
      constraints: %{},
      desired_dispatch_shape: "single_package"
    }
  end

  defp install_herdr_stub!(root) do
    command = Path.join(root, "hc")
    previous = Application.get_env(:symphony_elixir, :sympp_herdr_core)
    on_exit(fn -> Application.put_env(:symphony_elixir, :sympp_herdr_core, previous) end)
    Application.put_env(:symphony_elixir, :sympp_herdr_core, command)

    File.write!(command, """
    #!/bin/sh
    case "$1" in
      server) echo scan >> "$0.calls"; echo '{"core":{"id":"test-core"}}' ;;
      connect) read -r request && exec cat "$0.reply" ;;
      get) test -f "$0.get" && exec cat "$0.get" || exit 1 ;;
      kill) echo "$2" >> "$0.stops"; exit 1 ;;
    esac
    """)

    File.chmod!(command, 0o755)
    command
  end

  defp use_codex_home!(root) do
    codex_home = Path.join(root, "codex-home")
    previous = System.get_env("CODEX_HOME")
    System.put_env("CODEX_HOME", codex_home)
    on_exit(fn -> if(previous, do: System.put_env("CODEX_HOME", previous), else: System.delete_env("CODEX_HOME")) end)
    codex_home
  end
end
