defmodule SymphonyElixir.SymphonyPlusPlus.ObserverTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.GitHubPullRequestFixtures
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{PullRequest, PullRequestProgress}
  alias SymphonyElixir.SymphonyPlusPlus.MCP.OrchestratorPRSync
  alias SymphonyElixir.SymphonyPlusPlus.Observer
  alias SymphonyElixir.SymphonyPlusPlus.Observer.{Observation, ReviewRefresh}
  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.WorkedOn
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.Planning.ProgressEvent
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Qualification
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{ReviewAuthority, WorkPackage, WorkPackageDelivery}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageActivity
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDispatch
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DeliveryBoard
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository, as: WorkRequestRepository
  alias SymphonyElixir.WorkPackageFactory

  @repo_name "nextide/repo"

  defmodule SyncClient do
    @behaviour SymphonyElixir.SymphonyPlusPlus.GitHub.Client

    @impl true
    def fetch_pull_request(%{number: 941}, _opts) do
      if refresh = Process.get(:display_refresh), do: refresh.()
      {:ok, Map.put(GitHubPullRequestFixtures.metadata(941, "head-a"), "check_summary", %{"status" => Process.get(:ci)})}
    end

    # Stacking reads the other PR after capturing this sync's provider snapshot.
    def fetch_pull_request(%{number: 942}, _opts) do
      if refresh = Process.get(:stacking_refresh), do: refresh.()

      if owner = Process.get(:pause_at_stacking) do
        send(owner, {:snapshot_read, self()})

        receive do
          :resume -> :ok
        end
      end

      {:ok, GitHubPullRequestFixtures.metadata(942, "head-b", merged?: true)}
    end
  end

  setup_all do
    database_path = WorkPackageFactory.database_path()
    start_supervised!({Repo, database: database_path, pool_size: 1})
    assert :ok = WorkPackageRepository.migrate(Repo)
    on_exit(fn -> File.rm(database_path) end)
    {:ok, repo: Repo, database_path: database_path}
  end

  setup %{repo: repo} do
    for table <- ~w(sympp_worked_on sympp_work_package_observations sympp_artifacts sympp_progress_events sympp_product_tree_dependency_edges
                    sympp_work_package_deliveries sympp_worktree_cleanup_queue sympp_work_packages sympp_work_requests) do
      repo.query!("DELETE FROM #{table}")
    end

    :ok
  end

  describe "GitHub" do
    test "manual reads in the same clock tick retain their order even when CI recovers" do
      {:ok, ref} = PullRequest.parse_number(941, @repo_name)
      metadata = GitHubPullRequestFixtures.metadata(941, "head-a")

      [pass, failure, recovery] =
        for status <- ["passing", "failing", "passing"] do
          {:ok, payload} = PullRequest.provider_snapshot(Map.put(metadata, "check_summary", %{"status" => status}), ref, nil)
          %ProgressEvent{actor_type: "chief", payload: Map.put(payload, "observed_at", "2026-12-14T16:00:00.001000Z")}
        end

      assert PullRequestProgress.newer_manual_snapshot?([failure], pass.payload)
      refute PullRequestProgress.newer_manual_snapshot?([pass], failure.payload)
      assert PullRequestProgress.newer_manual_snapshot?([recovery], failure.payload)
      refute PullRequestProgress.newer_manual_snapshot?([failure], recovery.payload)
    end

    test "overlapping manual syncs keep the newer CI result in either write order", %{repo: repo} do
      override_env(:sympp_github_client, SyncClient)
      package = package!(repo, "WP-MANUAL-SYNC")
      attach!(repo, package!(repo, "WP-STACKING"), 942)
      actor = %Actor{id: "t1", type: "orchestrator", idempotency_scope: "terminal:core/t1"}
      owner = self()

      sync = fn ci ->
        Process.put(:ci, ci)
        OrchestratorPRSync.sync(repo, actor, package, %{"number" => 941})
      end

      pause = fn ci ->
        task =
          Task.async(fn ->
            Process.put(:pause_at_stacking, owner)
            sync.(ci)
          end)

        pid = task.pid
        assert_receive {:snapshot_read, ^pid}, 5_000
        task
      end

      resume = fn task ->
        send(task.pid, :resume)
        Task.await(task)
      end

      older = pause.("passing")
      assert {:ok, %{status: "dispatched", readiness_reasons: ["ci_not_green"]}} = sync.("failing")
      assert {:error, :stale_pr_snapshot} = resume.(older)
      assert repo.reload!(package).status == "dispatched"
      assert {:ok, %{payload: %{"check_summary" => %{"status" => "failing"}}}} = current_pr(repo, package.id)

      older = pause.("passing")
      newer = pause.("failing")
      assert {:ok, %{status: "ready"}} = resume.(older)
      assert {:ok, %{status: "dispatched", readiness_reasons: ["ci_not_green"]}} = resume.(newer)
      assert {:ok, %{status: "ready"}} = sync.("passing")
    end

    test "a PR observation cannot create a review hold on a package without a review cycle", %{repo: repo} do
      package = package!(repo, "WP-UNREVIEWED")
      check = ReviewAuthority.read(repo, package)
      attach!(repo, package, 947)
      :ok = sweep(repo, %{{:pr, "nextide", "repo", 947} => {:ok, pr(947, "head-a")}})
      ready = repo.reload!(package)
      assert :ok = ReviewAuthority.replay(repo, ready, package, check, review_mode: "none")

      assert {:error, :review_in_progress} =
               ReviewAuthority.replay(repo, %{ready | review_mode: "fast", review_id: "new"}, package, check, review_mode: "none")

      ended = repo.update!(Ecto.Changeset.change(ready, status: "ended"))

      assert {:error, {:invalid_work_package_status, "ended"}} =
               WorkPackageDispatch.dispatch(repo, ended.work_request_id, ended.id, review_mode: "none")
    end

    test "a PR attachment closes the pre-PR display read window", %{repo: repo} do
      package = package!(repo, "WP-OBS-REVIEW-ATTACH", branch_pattern: "agent/example", review_mode: "fast", review_id: "review-attach")
      :ok = sweep(repo, %{{:branch, "nextide", "repo", "agent/example", "main"} => {:ok, nil}})
      observed = repo.get!(Observation, package.id)
      :ok = Observer.record_display_review(repo, [{package, observed}], :unknown)
      [{_package, displayed}] = Observer.pre_pr_review_candidates(repo, {:request, package.work_request_id})
      assert displayed.stale == ["review"]

      assert {:ok, :ok} =
               repo.transaction(fn ->
                 Qualification.record_pr(repo, Actor.observer(), package, pr_event_payload(939, "head-a"), :unknown)
               end)

      # Only a fresh check of the attached PR can clear the outage.
      :ok = Observer.record_display_review(repo, [{package, displayed}], :not_started)

      assert %Observation{pr_absent: false, stale: ["review"]} = repo.get!(Observation, package.id)
    end

    test "fresh conversation actions follow the worker's availability before and after PR attachment", %{repo: repo} do
      previous_core = Application.get_env(:symphony_elixir, :sympp_herdr_core)
      on_exit(fn -> Application.put_env(:symphony_elixir, :sympp_herdr_core, previous_core) end)

      for pr_status <- ["none", "open"],
          {worker_status, ledger_state} <- [{"working", "live"}, {"idle", "live"}, {"finished", "finished"}, {"finished", "live"}] do
        id = "#{pr_status}-#{worker_status}-#{ledger_state}"
        package = package!(repo, "WP-REV-#{id}", review_mode: "fast", review_id: "review-conversation-#{id}")
        if pr_status == "open", do: attach!(repo, package, 937)

        terminal = %{
          "state" => if(worker_status == "finished", do: "finished", else: "live"),
          "status" => worker_status,
          "labels" => %{"sympp.role" => "worker", "sympp.work_package_id" => package.id}
        }

        terminals = %{"t1" => terminal}
        core = %{core_id: "core-review", terminals: terminals}
        Application.put_env(:symphony_elixir, :sympp_herdr_core, fn -> {:ok, core} end)
        # A core refresh can publish the worker's exit before the ledger reconciles it.
        ledger_terminals = %{"t1" => Map.put(terminal, "state", ledger_state)}
        :ok = Ownership.observe_core(repo, core.core_id, nil, ledger_terminals, [package.id], DateTime.utc_now(:microsecond))

        observation = repo.insert!(%Observation{work_package_id: package.id, pr_absent: pr_status == "none", observed_at: DateTime.utc_now(:microsecond)})
        {reply_actor, reply_action} = if worker_status == "working", do: {"worker", "reply_to_review"}, else: {"orchestrator", "inspect_worker"}

        for {status, actor, action} <- [
              {"awaiting_reply", reply_actor, reply_action},
              {"deadlock", "orchestrator", "resolve_review_deadlock"},
              {"convergence_pause", "orchestrator", "resolve_review_convergence"},
              {"fast_cap", "orchestrator", "restart_mode"}
            ] do
          repo.update!(Ecto.Changeset.change(observation, review: %{"status" => status}))

          assert {:ok, %{work_packages: [slice]}} = DeliveryBoard.project(repo, package.work_request_id)
          assert %{status: ^pr_status} = slice.work_package.pr_signal
          assert %{status: ^worker_status, state: ^ledger_state} = slice.work_package.worker_terminal
          assert %{"waiting_reason" => ^status, "next_actor" => ^actor, "next_action" => ^action} = slice.operational_state.activity_signal
        end

        repo.update!(Ecto.Changeset.change(observation, stale: ["review"]))
        assert {:ok, %{work_packages: [slice]}} = DeliveryBoard.project(repo, package.work_request_id)
        refute slice.operational_state.activity_signal["next_action"] in ["reply_to_review", "resolve_review_deadlock", "resolve_review_convergence", "restart_mode"]
      end
    end

    test "PR discovery clears a review outage recorded during its sweep", %{repo: repo} do
      package = package!(repo, "WP-OBS-REVIEW-RACE", branch_pattern: "agent/example", review_mode: "fast", review_id: "review-race")
      branch = {:branch, "nextide", "repo", "agent/example", "main"}
      :ok = sweep(repo, %{branch => {:ok, nil}})

      review = %{"done" => true, "status" => "passed", "accepted_head" => "head-a"}
      absent = repo.get!(Observation, package.id)
      assert absent.pr_absent
      displayed = repo.update!(Ecto.Changeset.change(absent, review: review))

      discover = fn [^branch] ->
        # A display reader records an outage after the sweep loaded its snapshot.
        :ok = Observer.record_display_review(repo, [{package, displayed}], :unknown)
        %{branch => {:ok, pr(938, "head-a")}}
      end

      :ok = Observer.sweep(repo, snapshot: discover, review: fn "review-race", _route -> {:ok, review} end)

      assert %WorkPackage{status: "ready"} = repo.get!(WorkPackage, package.id)
      assert %Observation{pr: %{"number" => 938}, pr_absent: false, review: ^review, stale: []} = repo.get!(Observation, package.id)
    end

    test "discovery cannot bind another branch at the accepted head", %{repo: repo} do
      package = package!(repo, "WP-BRANCH", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      review = %{"branch" => "agent/original", "done" => true, "status" => "passed", "accepted_head" => "head-a"}
      snapshot = fn [entry] -> %{entry => {:ok, pr(945, "head-a")}} end

      :ok = Observer.sweep(repo, snapshot: snapshot, review: fn "original", _ -> {:ok, review} end)
      assert {:error, :missing_attached_pr} = current_pr(repo, package.id)
      assert repo.reload!(package).status == "dispatched"
    end

    test "a wrong branch cannot discard the only evidence of a live cycle", %{repo: repo} do
      package = package!(repo, "WP-MISSING", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      pending = %{"evidence_id" => "original", "branch" => "agent/original", "status" => "awaiting_reply", "comments" => %{"open" => 1}}
      snapshot = fn [entry] -> %{entry => {:ok, pr(945, "head-a")}} end

      for result <- [{:ok, pending}, :not_started] do
        :ok = Observer.sweep(repo, snapshot: snapshot, review: fn "original", _ -> result end)
        assert {:error, :missing_attached_pr} = current_pr(repo, package.id)
        refute ReviewAuthority.unused?(repo, package.id, :not_started)
      end
    end

    test "a display commit during GitHub lookup cannot discard the first finding from sync", %{repo: repo} do
      package = package!(repo, "WP-SYNC-DISPLAY", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      :ok = sweep(repo, %{{:branch, "nextide", "repo", "agent/example", "main"} => {:ok, nil}})
      displayed = repo.get!(Observation, package.id)
      Process.put(:display_refresh, fn -> Observer.record_display_review(repo, [{package, displayed}], :not_started) end)
      Process.put(:ci, "passing")
      override_env(:sympp_github_client, SyncClient)
      pending = %{review: "original", status: "awaiting_reply", comments: %{open: 1}}
      override_env(:sympp_review_command, fn _, _, _ -> {:ok, {Jason.encode!(pending), 0}} end)

      actor = %Actor{id: "t1", type: "orchestrator", idempotency_scope: "terminal:core/t1"}
      assert {:ok, %{status: "dispatched"}} = OrchestratorPRSync.sync(repo, actor, package, %{"number" => 941})
      refute ReviewAuthority.unused?(repo, package.id, :not_started)
    end

    test "a display outage during stacking cannot erase a finding or authorize a stale sync", %{repo: repo} do
      package = package!(repo, "WP-SYNC-OUTAGE", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      :ok = sweep(repo, %{{:branch, "nextide", "repo", "agent/example", "main"} => {:ok, nil}})
      attach!(repo, package!(repo, "WP-STACKING"), 942)
      displayed = repo.get!(Observation, package.id)
      Process.put(:stacking_refresh, fn -> Observer.record_display_review(repo, [{package, displayed}], :unknown) end)
      Process.put(:ci, "passing")
      override_env(:sympp_github_client, SyncClient)
      pending = %{review: "original", status: "awaiting_reply", comments: %{open: 1}}
      override_env(:sympp_review_command, fn _, _, _ -> {:ok, {Jason.encode!(pending), 0}} end)

      actor = %Actor{id: "t1", type: "orchestrator", idempotency_scope: "terminal:core/t1"}
      assert {:error, :review_changed} = OrchestratorPRSync.sync(repo, actor, package, %{"number" => 941})
      assert {:error, :missing_attached_pr} = current_pr(repo, package.id)
      assert %{stale: ["review"], review: %{"comments" => %{"open" => 1}}} = repo.get!(Observation, package.id)

      override_env(:sympp_review_command, fn _, _, _ -> {:ok, {Jason.encode!(%{error: "unknown review cycle id"}), 2}} end)
      assert {:error, :review_in_progress} = WorkPackageDispatch.dispatch(repo, package.work_request_id, package.id, review_mode: "none")
      assert repo.reload!(package).review_id == "original"
    end

    for stage <- [:discovery, :attached] do
      test "an outage sweep during stacking preserves findings at #{stage}", %{repo: repo} do
        branch = GitHubPullRequestFixtures.metadata(941, "head-a")["head"]["ref"]
        package = package!(repo, "WP-SWEEP-RACE", branch_pattern: branch, review_mode: "fast", review_id: "original")
        root = %{review: "original", branch: branch, status: "done", done: true, accepted_head: "head-a"}
        linked = unquote(stage) == :attached
        id = if linked, do: "successor", else: "original"
        pending = %{review: id, branch: branch, status: "awaiting_reply", comments: %{open: 1}}
        override_env(:sympp_github_client, SyncClient)
        Process.put(:ci, "passing")
        actor = %Actor{id: "t1", type: "orchestrator", idempotency_scope: "terminal:core/t1"}
        sync = fn -> OrchestratorPRSync.sync(repo, actor, repo.reload!(package), %{"number" => 941}) end
        answer = fn review -> {:ok, {Jason.encode!(review), 0}} end

        if linked do
          override_env(:sympp_review_command, fn _, _, _ -> answer.(root) end)
          assert {:ok, %{status: "ready"}} = sync.()
        end

        attach!(repo, package!(repo, "WP-STACKING"), 942)

        override_env(:sympp_review_command, fn _, [_, "--id", cycle | _], _ ->
          if cycle == id, do: answer.(pending), else: answer.(Map.put(root, :superseded_by, %{review: id}))
        end)

        snapshot = fn entries ->
          Map.new(entries, fn
            {:pr, _, _, 942} = entry -> {entry, {:ok, pr(942, "head-b", %{"state" => "closed"})}}
            entry -> {entry, {:ok, pr(941, "head-a", %{"branch" => branch, "draft" => not linked})}}
          end)
        end

        Process.put(:stacking_refresh, fn -> Observer.sweep(repo, snapshot: snapshot, review: fn _, _ -> :unknown end) end)
        assert {:error, :review_changed} = sync.()
        Process.delete(:stacking_refresh)
        assert %{pr: pr, review: %{"evidence_id" => ^id, "comments" => %{"open" => 1}}} = repo.get!(Observation, package.id)
        assert pr["draft"] == not linked

        if linked do
          override_env(:sympp_review_command, fn _, _, _ -> answer.(root) end)
          assert {:ok, %{readiness_reasons: reasons}} = sync.()
          assert "review_unknown" in reasons
          assert "review" in repo.get!(Observation, package.id).stale
        else
          override_env(:sympp_review_command, fn _, _, _ -> {:ok, {Jason.encode!(%{error: "unknown review cycle id"}), 2}} end)
          assert {:error, :review_in_progress} = WorkPackageDispatch.dispatch(repo, package.work_request_id, package.id, review_mode: "none")
        end
      end
    end

    for reader <- [:discovery, :display] do
      test "manual attachment during an outage preserves the delayed #{reader} finding", %{repo: repo} do
        branch = GitHubPullRequestFixtures.metadata(941, "head-a")["head"]["ref"]
        package = package!(repo, "WP-DELAYED", branch_pattern: branch, review_mode: "fast", review_id: "original")
        entry = {:branch, "nextide", "repo", branch, "main"}
        :ok = sweep(repo, %{entry => {:ok, nil}})
        owner = self()
        override_env(:sympp_github_client, SyncClient)

        override_env(:sympp_review_command, fn _, _, _ ->
          if self() == owner do
            :error
          else
            send(owner, {:pending, self()})
            assert_receive :publish, 5_000
            pending = %{review: "original", branch: branch, status: "awaiting_reply", comments: %{open: 1}}
            {:ok, {Jason.encode!(pending), 0}}
          end
        end)

        delayed =
          Task.async(fn ->
            if unquote(reader) == :display do
              Observer.refresh_review_progress(repo, Observer.pre_pr_review_candidates(repo, :all))
            else
              snapshot = fn [^entry] -> %{entry => {:ok, pr(941, "old-head", %{"branch" => branch})}} end
              Observer.sweep(repo, snapshot: snapshot)
            end
          end)

        assert_receive {:pending, pid}, 5_000
        actor = %Actor{id: "t1", type: "orchestrator", idempotency_scope: "terminal:core/t1"}
        Process.put(:ci, "passing")
        assert {:ok, %{status: "dispatched"}} = OrchestratorPRSync.sync(repo, actor, package, %{"number" => 941})
        send(pid, :publish)
        assert :ok = Task.await(delayed)
        assert {:ok, %{payload: %{"head_sha" => "head-a"}}} = current_pr(repo, package.id)
        assert %{stale: ["review"], review: %{"comments" => %{"open" => 1}}} = repo.get!(Observation, package.id)
        override_env(:sympp_review_command, fn _, _, _ -> {:ok, {Jason.encode!(%{error: "unknown review cycle id"}), 2}} end)
        assert {:error, :review_in_progress} = WorkPackageDispatch.dispatch(repo, package.work_request_id, package.id, review_mode: "none")
      end
    end

    test "discovery reads the cycle after a queued display refresh completes", %{repo: repo} do
      package = package!(repo, "WP-QUEUE", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      branch = {:branch, "nextide", "repo", "agent/example", "main"}
      :ok = sweep(repo, %{branch => {:ok, nil}})
      owner = self()

      override_env(:sympp_review_command, fn "python3", _args, _timeout ->
        send(owner, {:reading, self()})

        receive do
          {:respond, response} -> response
        end
      end)

      coordinator = start_supervised!({ReviewRefresh, []})
      :ok = ReviewRefresh.demand(:all)
      assert_receive {:reading, display}, 5_000
      :erlang.trace(coordinator, true, [:receive])
      task = Task.async(fn -> Observer.sweep(repo, snapshot: fn [^branch] -> %{branch => {:ok, pr(946, "head-a")}} end) end)
      assert_receive {:trace, ^coordinator, :receive, {:"$gen_call", _, {:sweep, _}}}, 5_000
      send(display, {:respond, {:ok, {Jason.encode!(%{error: "unknown review cycle id"}), 2}}})
      assert_receive {:reading, discovery}, 5_000
      pending = %{review: "original", status: "awaiting_reply", comments: %{open: 1}}
      send(discovery, {:respond, {:ok, {Jason.encode!(pending), 0}}})
      :ok = Task.await(task)
      assert %Observation{pr_absent: false, review: %{"comments" => %{"open" => 1}}} = repo.get!(Observation, package.id)
      refute ReviewAuthority.unused?(repo, package.id, :not_started)
    end

    test "discovery retains findings a display read saw before the cycle vanished", %{repo: repo} do
      package = package!(repo, "WP-DISCOVER", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      branch = {:branch, "nextide", "repo", "agent/example", "main"}
      :ok = sweep(repo, %{branch => {:ok, nil}})
      displayed = repo.get!(Observation, package.id)
      pending = %{"evidence_id" => "original", "status" => "awaiting_reply", "comments" => %{"open" => 1}}

      discover = fn [^branch] ->
        Observer.record_display_review(repo, [{package, displayed}], {:ok, pending})
        %{branch => {:ok, pr(943, "head-a")}}
      end

      :ok = Observer.sweep(repo, snapshot: discover, review: fn "original", _route -> :not_started end)
      assert %Observation{pr_absent: false, review: %{"status" => "not_started", "last_known" => ^pending}} = repo.get!(Observation, package.id)
      refute ReviewAuthority.unused?(repo, package.id, :not_started)
    end

    test "the first finding on an unchanged PR commits with the loss of readiness", %{repo: repo, database_path: path} do
      package = package!(repo, "WP-ATOMIC", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      snapshot = fn [entry] -> %{entry => {:ok, pr(941, "head-a")}} end
      passed = %{"evidence_id" => "original", "done" => true, "status" => "passed", "accepted_head" => "head-a"}
      :ok = Observer.sweep(repo, snapshot: snapshot, review: fn "original", _ -> {:ok, passed} end)
      ready = repo.reload!(package)
      assert ready.status == "ready"

      sync = delayed_sync(repo, path, ready)
      assert_receive :captured, 5_000
      handler = make_ref()
      event = repo.config()[:telemetry_prefix] ++ [:query]
      :ok = :telemetry.attach(handler, event, &resume_sync/4, {self(), handler, sync})
      on_exit(fn -> :telemetry.detach(handler) end)

      pending = %{"evidence_id" => "original", "status" => "awaiting_reply", "comments" => %{"open" => 1}}
      :ok = Observer.sweep(repo, snapshot: snapshot, review: fn "original", _ -> {:ok, pending} end)
      assert_received {:sync_result, {:error, :review_changed}}
      assert repo.reload!(package).status == "dispatched"
      assert repo.get!(Observation, package.id).review == pending
    end

    test "a mode change invalidates both the first sweep and a delayed pre-PR read", %{repo: repo} do
      override_env(:sympp_review_command, fn "python3", [_script, "--id", id | _], _ -> {:ok, {Jason.encode!(%{review: id, done: true, status: "done"}), 0}} end)

      package = package!(repo, "WP-CHANGE", branch_pattern: "agent/example", review_mode: "fast", review_id: "original")
      branch = {:branch, "nextide", "repo", "agent/example", "main"}

      change = fn mode ->
        {:ok, %{work_package: next}} = WorkPackageDispatch.dispatch(repo, package.work_request_id, package.id, review_mode: mode)
        next
      end

      discover = fn [^branch] ->
        change.("normal")
        %{branch => {:ok, pr(944, "head-a")}}
      end

      passed = %{"evidence_id" => "original", "done" => true, "status" => "passed", "accepted_head" => "head-a"}
      :ok = Observer.sweep(repo, snapshot: discover, review: fn "original", _route -> {:ok, passed} end)
      assert repo.reload!(package).status == "dispatched"
      :ok = sweep(repo, %{branch => {:ok, nil}})
      displayed = repo.get!(Observation, package.id)
      assert is_nil(displayed.review)
      old_package = repo.reload!(package)
      next = change.("deep")
      Observer.record_display_review(repo, [{old_package, displayed}], {:ok, %{"evidence_id" => old_package.review_id, "status" => "awaiting_reply"}})
      assert is_nil(repo.get!(Observation, package.id).review)

      snapshot = fn [^branch] -> %{branch => {:ok, pr(944, "head-a")}} end
      read = fn id, _route -> {:ok, %{passed | "evidence_id" => id}} end
      :ok = Observer.sweep(repo, snapshot: snapshot, review: read)
      assert repo.reload!(next).status == "ready"
    end

    test "a manual sync records current review before the first observation", %{repo: repo} do
      package = package!(repo, "WP-OBS-REVIEW-SYNC", branch_pattern: "agent/example", review_mode: "fast", review_id: "review-sync")
      branch = {:branch, "nextide", "repo", "agent/example", "main"}
      review = %{"done" => true, "status" => "passed", "accepted_head" => "head-a"}
      snapshot = pr_event_payload(940, "head-a")

      sync = fn "review-sync", _route ->
        assert {:ok, :ok} =
                 repo.transaction(fn ->
                   Qualification.record_pr(repo, Actor.observer(), package, snapshot, {:ok, review})
                 end)

        :unknown
      end

      :ok = Observer.sweep(repo, snapshot: fn [^branch] -> %{branch => {:ok, pr(940, "head-a")}} end, review: sync)
      assert %Observation{pr_absent: false, review: ^review, stale: []} = repo.get!(Observation, package.id)

      assert {:ok, :ok} =
               repo.transaction(fn ->
                 Qualification.record_pr(repo, Actor.observer(), package, snapshot, :deferred)
               end)

      assert %Observation{review: ^review, stale: []} = repo.get!(Observation, package.id)
    end

    test "a repeated GitHub failure replaces the safe diagnostic until recovery", %{repo: repo} do
      package = package!(repo, "WP-OBS-FAILURE", status: "ready")
      attach!(repo, package, 910)
      entry = {:pr, "nextide", "repo", 910}
      hold = fn -> Observer.github_hold(repo.get!(Observation, package.id)) end

      sweep(repo, %{entry => {:error, {:rate_limited, 1_800_000_000_000}}})
      assert %{"category" => "rate_limited", "retry_after" => "2027-01-15T08:00:00.000Z"} = hold.()

      sweep(repo, %{entry => {:error, {:unexpected, "private provider details"}}})
      assert %{"failed_at" => at} = failure = hold.()
      assert {:ok, _, 0} = DateTime.from_iso8601(at)
      assert failure == %{"category" => "request_failed", "failed_at" => at, "next_sweep_at" => nil}
      start_supervised!({Observer, repo: repo})
      assert {:ok, _, 0} = DateTime.from_iso8601(hold.()["next_sweep_at"])
      stop_supervised!(Observer)

      sweep(repo, %{entry => {:ok, pr(910, "head-a")}})
      assert is_nil(hold.())

      sweep(repo, %{entry => {:error, :offline}})
      repo.update!(Ecto.Changeset.change(package, status: "ended"))
      assert {:ok, %{work_packages: [ended]}} = DeliveryBoard.project(repo, package.work_request_id)
      assert is_nil(ended.work_package.github_hold)
    end

    test "the sweep uses each package's newest valid attachment in chronological order", %{repo: repo} do
      legacy = package!(repo, "WP-OBS-LEGACY-ATTACHMENT", status: "ready")
      repaired = package!(repo, "WP-OBS-REPAIRED-ATTACHMENT")

      url_only = Map.drop(pr_event_payload(910, "head-a"), ["repository", "number"])
      repair = Map.merge(pr_event_payload(913, "head-r"), %{"source_tool" => "sync_pr", "attachment_repair" => true})
      plain_sync = Map.merge(pr_event_payload(914, "head-s"), %{"source_tool" => "sync_pr", "attachment_repair" => 1})
      malformed = Map.put(pr_event_payload(912, "head-invalid"), "number", 0)

      for {package, created_at, payload} <- [
            {legacy, ~U[2026-11-09 10:00:02.000000Z], url_only},
            {legacy, ~U[2026-11-09 10:00:01.000000Z], pr_event_payload(911, "head-older")},
            {legacy, ~U[2026-11-09 10:00:03.000000Z], malformed},
            {repaired, ~U[2026-11-09 10:00:01.000000Z], Map.delete(repair, "url")},
            {repaired, ~U[2026-11-09 10:00:02.000000Z], plain_sync}
          ] do
        assert {:ok, _event} =
                 PlanningRepository.append_progress_event(repo, %{
                   work_package_id: package.id,
                   summary: "Historical PR evidence",
                   created_at: created_at,
                   payload: payload
                 })
      end

      sweep(repo, %{
        {:pr, "nextide", "repo", 910} => {:ok, pr(910, "head-b", %{"ci" => %{"status" => "unknown"}})},
        {:pr, "nextide", "repo", 913} => {:ok, pr(913, "head-r")}
      })

      assert repo.get!(Observation, legacy.id).pr["head_sha"] == "head-b"
      assert repo.get!(WorkPackage, legacy.id).status == "dispatched"
      assert repo.get!(WorkPackage, repaired.id).status == "ready"
    end

    test "failed delivery closeout rolls back merge evidence and preserves a concurrent blocker", %{repo: repo} do
      package = package!(repo, "WP-OBS-MERGE-CONFLICT", status: "ready")
      attach!(repo, package, 9)

      material = Enum.join([package.work_request_id, package.id, "https://github.com/#{@repo_name}/pull/9", "head-a", "merge-9"], ":")
      delivery_key = "delivery_reconciler:" <> Base.url_encode64(:crypto.hash(:sha256, material), padding: false)
      closeout_key = "work_request_delivery_closeout:#{package.work_request_id}:#{package.id}:#{delivery_key}"

      assert {:ok, _collision} =
               PlanningRepository.append_progress_event(repo, %{
                 work_package_id: package.id,
                 summary: "Pre-existing delivery closeout key",
                 status: "test_merge_evidence_collision",
                 idempotency_key: closeout_key,
                 payload: %{type: "test_collision"}
               })

      merged = pr(9, "head-a", %{"state" => "merged", "merged" => true, "merged_at" => "2026-11-09T10:00:00Z", "merge_commit_sha" => "merge-9"})

      snapshot = fn _entries ->
        assert {:ok, _blocker} =
                 PlanningRepository.append_progress_event(repo, %{
                   work_package_id: package.id,
                   summary: "Integration blocker arrived during sweep",
                   status: "blocked",
                   payload: %{type: "blocker", source_tool: "set_blocker", blocker_id: "hold", active: true}
                 })

        %{{:pr, "nextide", "repo", 9} => {:ok, merged}}
      end

      Observer.sweep(repo, snapshot: snapshot, review: &no_review/2)

      assert WorkPackageActivity.context(repo, package.id).blocker_state.active?
      assert repo.get!(WorkPackage, package.id).status == "ready"
      refute repo.get_by(WorkPackageDelivery, work_package_id: package.id)
      refute Enum.any?(events(repo, package.id), &(&1.status == "github_pr_merged"))
    end

    test "an attached PR merged into base records delivery even if review names another branch", %{repo: repo} do
      package = package!(repo, "WP-OBS-EXTERNAL", review_mode: "fast", review_id: "original")
      attach!(repo, package, 921)
      merged = pr(921, "head-a", %{"state" => "merged", "merged" => true, "merged_at" => "2026-11-09T10:00:00Z", "merge_commit_sha" => "merge-921"})
      snapshot = fn [entry] -> %{entry => {:ok, merged}} end
      review = fn "original", _ -> {:ok, %{"branch" => "agent/original", "status" => "awaiting_reply"}} end
      :ok = Observer.sweep(repo, snapshot: snapshot, review: review)
      assert repo.get_by(WorkPackageDelivery, work_package_id: package.id)
    end

    test "a PR replaced by sync_pr during a sweep is neither re-attached nor recorded as merged", %{repo: repo} do
      package = package!(repo, "WP-OBS-REPLACED")
      attach!(repo, package, 921)
      merged = pr(921, "head-a", %{"state" => "merged", "merged" => true, "merged_at" => "2026-11-09T10:00:00Z", "merge_commit_sha" => "merge-921"})

      replace_during_read = fn entries ->
        attach!(repo, package, 922)
        Map.new(entries, &{&1, {:ok, merged}})
      end

      Observer.sweep(repo, snapshot: replace_during_read, review: &no_review/2)

      assert repo.get!(WorkPackage, package.id).status == "dispatched"
      refute repo.get_by(WorkPackageDelivery, work_package_id: package.id)
      assert {:ok, %{ref: %{number: 922}}} = current_pr(repo, package.id)
      refute Enum.any?(events(repo, package.id), &(&1.status == "github_pr_merged"))
      # The unapplied snapshot isn't stored, so the next sweep reads the package afresh.
      refute repo.get(Observation, package.id)
    end

    test "a newer sync_pr of the same PR during a sweep wins over the sweep's older read", %{repo: repo} do
      package = package!(repo, "WP-OBS-NEWER-SYNC")
      attach!(repo, package, 930, "head-a")

      newer_sync_during_read = fn entries ->
        attach!(repo, package, 930, "head-b")
        Map.new(entries, &{&1, {:ok, pr(930, "head-a")}})
      end

      Observer.sweep(repo, snapshot: newer_sync_during_read, review: &no_review/2)

      assert repo.get!(WorkPackage, package.id).status == "dispatched"
      assert {:ok, %{payload: %{"head_sha" => "head-b"}}} = current_pr(repo, package.id)
      refute repo.get(Observation, package.id)
    end
  end

  describe "terminals" do
    test "terminals the factory's core reports finished end their rows; other cores' rows stay", %{repo: repo} do
      package = package!(repo, "WP-OBS-OWNERS")
      started_at = DateTime.add(DateTime.utc_now(:microsecond), -1, :second)
      seen = owner!(repo, package.work_request_id, "core-1/t1", started_at)
      other_request = package!(repo, "WP-OBS-OWNERS-OTHER").work_request_id
      unseen = owner!(repo, other_request, "core-2/t1", started_at)

      Observer.observe_terminals(repo, {:ok, %{core_id: "core-1", terminals: %{}}})

      assert %WorkedOn{state: "finished", finish_reason: "terminal_finished"} = repo.get!(WorkedOn, seen.id)
      assert %WorkedOn{state: "live"} = repo.get!(WorkedOn, unseen.id)
    end

    test "a terminal that took ownership after the snapshot was read isn't ended by it", %{repo: repo} do
      package = package!(repo, "WP-OBS-LATE-OWNER")
      read_at = DateTime.utc_now(:microsecond)
      late = owner!(repo, package.work_request_id, "core-1/t5", DateTime.add(read_at, 1, :microsecond))

      Ownership.observe_core(repo, "core-1", nil, %{}, [], read_at)

      assert %WorkedOn{state: "live"} = repo.get!(WorkedOn, late.id)
    end
  end

  defp override_env(key, value) do
    previous = Application.fetch_env(:symphony_elixir, key)
    Application.put_env(:symphony_elixir, key, value)

    on_exit(fn ->
      case previous do
        {:ok, original} -> Application.put_env(:symphony_elixir, key, original)
        :error -> Application.delete_env(:symphony_elixir, key)
      end
    end)
  end

  defp delayed_sync(repo, path, package) do
    connection = start_supervised!({repo, database: path, name: nil, pool_size: 1}, id: :sync_repo)
    owner = self()
    override_env(:sympp_github_client, SyncClient)

    override_env(:sympp_review_command, fn "python3", [_script, "--id", id | _], _ ->
      clean = Jason.encode!(%{review: id, status: "done", done: true, accepted_head: "head-a"})
      send(owner, :captured)
      assert_receive :resume, 5_000
      assert repo.reload!(package).status == "dispatched"
      {:ok, {clean, 0}}
    end)

    Task.async(fn ->
      repo.put_dynamic_repo(connection)
      Process.put(:ci, "passing")
      actor = %Actor{id: "t1", type: "orchestrator", idempotency_scope: "terminal:core/t1"}
      OrchestratorPRSync.sync(repo, actor, package, %{"number" => 941})
    end)
  end

  # Let the sync finish on its own connection before the sweep can write again.
  defp resume_sync(_, _, %{query: "commit"}, {owner, handler, sync}) when owner == self() do
    :telemetry.detach(handler)
    send(sync.pid, :resume)
    send(owner, {:sync_result, Task.await(sync)})
  end

  defp resume_sync(_, _, _, _), do: :ok

  # Commit lists default to each PR's own head commit, so PRs share nothing.
  defp sweep(repo, snapshot) do
    Observer.sweep(repo,
      snapshot: fn entries ->
        assert Enum.sort(entries) == Enum.sort(Map.keys(snapshot)), "watched #{inspect(entries)}"
        snapshot
      end,
      review: &no_review/2,
      failing_checks: fn _repository, _head -> {:ok, []} end,
      commits: listed(snapshot)
    )
  end

  # Commit lists by PR number (default: the PR's own head), read at each PR's head.
  defp listed(snapshot) do
    fn prs ->
      Map.new(prs, fn {owner, name, number} = pr ->
        {:ok, %{"head_sha" => head} = read} = Map.fetch!(snapshot, {:pr, owner, name, number})
        {pr, {:ok, %{"head_sha" => head, "base_sha" => read["base_sha"], "base_tip_sha" => read["base_tip_sha"], "commits" => [head]}}}
      end)
    end
  end

  defp no_review(_id, _machine), do: flunk("review read for a package in mode none")

  defp pr(number, head, patch \\ %{}) do
    Map.merge(
      %{
        "repository" => @repo_name,
        "number" => number,
        "url" => "https://github.com/#{@repo_name}/pull/#{number}",
        "state" => "open",
        "draft" => false,
        "merged" => false,
        "head_sha" => head,
        "branch" => "agent/example",
        "base_branch" => "main",
        "ci" => %{"status" => "passing", "completed" => 1, "total" => 1}
      },
      patch
    )
  end

  defp package!(repo, id, overrides \\ []) do
    {review, overrides} = Keyword.split(overrides, [:review_mode, :review_id])

    work_request_id =
      Keyword.get_lazy(overrides, :work_request_id, fn ->
        {:ok, request} =
          WorkRequestRepository.create(repo, %{
            title: "Observe #{id}",
            repo: Keyword.get(overrides, :repo, @repo_name),
            base_branch: "main",
            work_type: "feature",
            human_description: "Observed delivery.",
            constraints: %{},
            desired_dispatch_shape: "single_package"
          })

        request.id
      end)

    {:ok, package} =
      overrides
      |> Keyword.drop([:work_request_id])
      |> Keyword.merge(id: id, work_request_id: work_request_id, kind: "hotfix")
      |> Keyword.put_new(:repo, @repo_name)
      |> WorkPackageFactory.attrs()
      |> then(&WorkPackageRepository.create(repo, &1))

    repo.update!(Ecto.Changeset.change(package, Keyword.put_new(review, :review_mode, "none")))
  end

  defp attach!(repo, package, number, head \\ "head-a") do
    assert {:ok, _event} =
             PlanningRepository.append_progress_event(repo, %{
               work_package_id: package.id,
               summary: "PR attached",
               status: "pr_attached",
               payload: pr_event_payload(number, head)
             })
  end

  defp pr_event_payload(number, head) do
    %{"type" => "pr", "source_tool" => "attach_pr", "url" => "https://github.com/#{@repo_name}/pull/#{number}", "repository" => @repo_name, "number" => number, "head_sha" => head}
  end

  defp owner!(repo, work_request_id, terminal_key, started_at) do
    repo.insert!(%WorkedOn{
      id: "wo-#{System.unique_integer([:positive])}",
      subject_kind: "work_request",
      subject_id: work_request_id,
      terminal_key: terminal_key,
      display_address: terminal_key,
      role: "orchestrator",
      state: "live",
      started_at: started_at
    })
  end

  defp events(repo, package_id) do
    {:ok, events} = PlanningRepository.list_progress_events(repo, package_id)
    events
  end

  defp current_pr(repo, package_id) do
    repo |> events(package_id) |> PullRequestProgress.current_pr_state(["attach_pr"])
  end
end
