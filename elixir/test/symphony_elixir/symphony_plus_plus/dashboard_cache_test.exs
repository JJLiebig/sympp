defmodule SymphonyElixir.SymphonyPlusPlus.DashboardCacheTest do
  use ExUnit.Case, async: false

  import ExUnit.CaptureLog

  alias SymphonyElixir.SymphonyPlusPlus.AgentRuns.AgentRun
  alias SymphonyElixir.SymphonyPlusPlus.Cards
  alias SymphonyElixir.SymphonyPlusPlus.Cards.Card
  alias SymphonyElixir.SymphonyPlusPlus.Dashboard.{Inputs, OperationalProjection}
  alias SymphonyElixir.SymphonyPlusPlus.{DashboardCache, DashboardPubSub, DeploymentObservation, HerdrCore}
  alias SymphonyElixir.SymphonyPlusPlus.MCP.ClientLeases
  alias SymphonyElixir.SymphonyPlusPlus.{OperatorConfig, Repo}
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.{DecisionFeedback, DecisionLogEntry, Repository}

  setup do
    path = Path.join(System.tmp_dir!(), "dashboard-cache-#{System.os_time(:nanosecond)}-#{System.unique_integer([:positive])}.sqlite3")
    {:ok, pid} = Repo.start_link(database: path, name: nil, pool_size: 2, log: false)
    Process.unlink(pid)
    previous = Repo.put_dynamic_repo(pid)
    Repo.query!("CREATE TABLE probe (value TEXT)")
    Repo.query!("INSERT INTO probe VALUES ('recorded')")

    on_exit(fn ->
      Repo.put_dynamic_repo(previous)
      if Process.alive?(pid), do: GenServer.stop(pid)
      :sys.get_state(DashboardCache)
      Enum.each([path, path <> "-wal", path <> "-shm"], &File.rm/1)
    end)

    %{pid: pid, path: path}
  end

  defp payload do
    %{rows: [[value]]} = Repo.query!("SELECT value FROM probe")
    {:ok, %{decision: value}}
  end

  defp release_on_exit(pid) do
    released = :atomics.new(1, [])

    release = fn ->
      if :atomics.exchange(released, 1, 1) == 0, do: send(pid, :continue)
    end

    on_exit(release)
    release
  end

  defp controlled_clock do
    clock = :atomics.new(1, signed: true)
    :atomics.put(clock, 1, System.monotonic_time(:millisecond))
    original_clock = :sys.get_state(DashboardCache).clock
    :sys.replace_state(DashboardCache, &%{&1 | clock: fn -> :atomics.get(clock, 1) end})
    on_exit(fn -> :sys.replace_state(DashboardCache, &%{&1 | clock: original_clock}) end)
    clock
  end

  defp watch(surface, builder) do
    {:ok, cache, ref} = DashboardCache.watch(Repo, [{surface, builder}])
    on_exit(fn -> DashboardCache.unwatch(cache, ref) end)
    {cache, ref}
  end

  defp refresh_watches do
    send(DashboardCache, :refresh_watched)
    :sys.get_state(DashboardCache)
  end

  test "pending feedback reaches its interruption deadline without writes or reads" do
    clock = controlled_clock()
    initial = :atomics.get(clock, 1)
    reviewed_at = DateTime.add(DateTime.utc_now(), -30_000, :millisecond)

    builder = fn ->
      shifted = DateTime.add(reviewed_at, initial - :atomics.get(clock, 1), :millisecond)
      entry = %DecisionLogEntry{reviewed_at: shifted, undelivered_reason: "delivering"}
      {:ok, %{delivery: DecisionFeedback.undelivered_reason(entry)}}
    end

    {_cache, ref} = watch(:time, builder)
    assert_receive {:dashboard_changed, ^ref, _version}
    assert {:ok, old, etag} = DashboardCache.json(Repo, :time, builder)
    assert Jason.decode!(old.identity)["delivery"] == "delivering"

    :atomics.put(clock, 1, initial + 61_000)
    refresh_watches()
    assert_receive {:dashboard_changed, ^ref, _version}
    assert {:ok, fresh, fresh_etag} = DashboardCache.json(Repo, :time, builder)
    assert Jason.decode!(fresh.identity)["delivery"] == "delivery_interrupted"
    refute fresh_etag == etag
  end

  test "card retention and the stale-run deadline each refresh a watched board without a write" do
    assert :ok = Repository.migrate(Repo)
    clock = controlled_clock()
    start = :atomics.get(clock, 1)
    now = DateTime.utc_now(:microsecond)
    card_end = DateTime.add(now, 60 - 86_400, :second)
    Repo.insert!(%Card{id: "ended", terminal_key: "core/terminal", state: "done", ended_at: card_end, observed_at: card_end})
    run = %AgentRun{status: "running", last_seen_at: now}

    builder = fn ->
      at = DateTime.add(now, :atomics.get(clock, 1) - start, :millisecond)
      {:ok, %{cards: Cards.list(Repo, 1, at), stale: OperationalProjection.stale_agent_run?(run, at, 300)}}
    end

    {_cache, ref} = watch(:hydrated, builder)
    assert_receive {:dashboard_changed, ^ref, _initial}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert %{"cards" => [%{"id" => "ended"}], "stale" => false} = Jason.decode!(body.identity)

    :atomics.put(clock, 1, start + 60_010)
    refresh_watches()
    assert_receive {:dashboard_changed, ^ref, _retention}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert %{"cards" => [], "stale" => false} = Jason.decode!(body.identity)

    :atomics.put(clock, 1, start + 300_010)
    refresh_watches()
    assert_receive {:dashboard_changed, ^ref, _stale_run}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert %{"cards" => [], "stale" => true} = Jason.decode!(body.identity)
  end

  test "provider and config changes refresh a watched board without a ledger write", %{path: path} do
    caller = self()
    table = :ets.new(:board_deployment_test, [:public])
    repo = "acme/example"
    config = %{"repos" => %{repo => %{"area" => ["Before"], "deploy_workflows" => %{"dev" => "deploy.yml"}}}}
    config_path = operator_config_file(path, config)
    payload = %{work_request_details: [%{work_request: %{id: repo, repo: repo, completed_at: nil}, work_packages: []}]}

    fetch = fn "repos/acme/example", _options ->
      send(caller, {:deployment_fetch, self()})
      receive do: ({:reply, result} -> result)
    end

    builder = fn ->
      config = OperatorConfig.load()
      area = OperatorConfig.area_path(config, %{repo_remote: repo})
      enriched = DeploymentObservation.enrich(payload, config, async: true, cache_table: table, fetch: fetch)
      {:ok, Map.put(enriched, :area, area)}
    end

    {_cache, ref} = watch(:hydrated, builder)
    assert_receive {:deployment_fetch, request}, 2_000
    on_exit(fn -> send(request, {:reply, {:error, :unavailable}}) end)
    assert_receive {:dashboard_changed, ^ref, _cold}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert %{"area" => ["Before"], "work_request_details" => [%{"work_request" => pending}]} = Jason.decode!(body.identity)
    refute Map.has_key?(pending, "default_branch")

    slot = {:signal, {:default_branch, repo}}
    refresh = :ets.lookup_element(table, {:refreshing, slot}, 2)
    monitor = Process.monitor(refresh)
    send(request, {:reply, {:ok, %{"default_branch" => "main"}}})
    assert_receive {:DOWN, ^monitor, :process, ^refresh, :normal}, 2_000

    case :sys.get_state(DashboardCache).deployment_publication do
      {token, _ready} -> send(DashboardCache, {:publish_deployments, token})
      nil -> :ok
    end

    assert_receive {:dashboard_changed, ^ref, _provider}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert [%{"work_request" => %{"default_branch" => "main"}}] = Jason.decode!(body.identity)["work_request_details"]

    File.write!(config_path, Jason.encode!(put_in(config, ["repos", repo, "area"], ["After"])))
    refresh_watches()
    assert_receive {:dashboard_changed, ^ref, _config}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert %{"area" => ["After"], "work_request_details" => [%{"work_request" => %{"default_branch" => "main"}}]} = Jason.decode!(body.identity)
  end

  defp operator_config_file(path, config) do
    config_path = path <> ".json"
    previous = System.get_env("SYMPP_OPERATOR_CONFIG")
    File.write!(config_path, Jason.encode!(config))
    System.put_env("SYMPP_OPERATOR_CONFIG", config_path)

    on_exit(fn ->
      if previous, do: System.put_env("SYMPP_OPERATOR_CONFIG", previous), else: System.delete_env("SYMPP_OPERATOR_CONFIG")
      File.rm(config_path)
    end)

    config_path
  end

  test "a remote owner becomes unknown when its lease expires and live after a fresh heartbeat" do
    clock = controlled_clock()
    ttl = 60_000
    terminal = "remote-core/t1"
    leases = start_supervised!({ClientLeases, name: :dashboard_test_leases, ttl_ms: ttl, sweep_ms: 120_000})
    assert {:ok, _} = ClientLeases.attach("bridge", leases, terminal)

    builder = fn ->
      live = Inputs.observe({:terminal_liveness, terminal}, fn -> ClientLeases.terminal_live?(terminal, leases) end)
      {:ok, %{live: live}}
    end

    {_cache, ref} = watch(:hydrated, builder)
    assert_receive {:dashboard_changed, ^ref, _version}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert Jason.decode!(body.identity)["live"]

    now = System.monotonic_time(:millisecond)
    :sys.replace_state(leases, &put_in(&1.leases["bridge"].last_seen_ms, now - ttl - 1))
    :atomics.put(clock, 1, now + ttl + 1)
    refresh_watches()
    assert_receive {:dashboard_changed, ^ref, _version}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    refute Jason.decode!(body.identity)["live"]

    :atomics.put(clock, 1, System.monotonic_time(:millisecond))
    assert {:ok, _} = ClientLeases.heartbeat("bridge", leases, terminal)
    assert_receive {:dashboard_changed, ^ref, _version}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert Jason.decode!(body.identity)["live"]
  end

  test "a watched board keeps last-good liveness until expiry and recovers without a ledger write" do
    now = System.monotonic_time(:millisecond)
    command = "test-hc"
    cache_key = {HerdrCore, :snapshot}
    previous_snapshot = :persistent_term.get(cache_key, nil)
    previous_command = Application.get_env(:symphony_elixir, :sympp_herdr_core)

    on_exit(fn ->
      Application.put_env(:symphony_elixir, :sympp_herdr_core, previous_command)
      if previous_snapshot, do: :persistent_term.put(cache_key, previous_snapshot), else: :persistent_term.erase(cache_key)
    end)

    Application.put_env(:symphony_elixir, :sympp_herdr_core, command)
    snapshot = {:ok, %{core_id: "test-core", terminals: %{"t1" => %{"state" => "live"}}}}
    :persistent_term.put(cache_key, {command, now, :unavailable, {now, snapshot}})

    builder = fn ->
      {status, _preview} = HerdrCore.board_worker("test-core", "t1")
      {:ok, %{worker: status}}
    end

    {_cache, ref} = watch(:hydrated, builder)
    assert_receive {:dashboard_changed, ^ref, _initial}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert Jason.decode!(body.identity)["worker"] == "live"

    :persistent_term.put(cache_key, {command, now, :unavailable, {now - 120_001, snapshot}})
    refresh_watches()
    assert_receive {:dashboard_changed, ^ref, _expired}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert Jason.decode!(body.identity)["worker"] == "unknown"

    :persistent_term.put(cache_key, {command, now, snapshot, {now, snapshot}})
    refresh_watches()
    assert_receive {:dashboard_changed, ^ref, _updated}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :hydrated, builder)
    assert Jason.decode!(body.identity)["worker"] == "live"
  end

  test "stalled cold projections isolate writes and other reads, and notify on failure", %{pid: pid} do
    clock = controlled_clock()
    caller = self()

    builder = fn surface ->
      fn ->
        Repo.checkout(fn ->
          send(caller, {:checkout_held, surface, self()})

          receive do
            :continue -> payload()
            :fail -> Repo.query!("SELECT value FROM missing_table")
          end
        end)
      end
    end

    cold = builder.(:browser_checkout)
    {cache, ref} = watch(:browser_checkout, cold)
    browser = :gen_server.send_request(cache, {:json, pid, :browser_checkout, cold})
    native = :gen_server.send_request(cache, {:json, pid, :native_checkout, builder.(:native_checkout)})
    assert_receive {:checkout_held, :browser_checkout, first}
    assert_receive {:checkout_held, :native_checkout, second}
    release_on_exit(first)
    release_second = release_on_exit(second)

    {job_key, job} = Enum.find(:sys.get_state(cache).refreshing, fn {_key, job} -> job.pid == first end)
    Process.cancel_timer(job.read_timer)
    send(cache, {:read_budget_elapsed, job_key, job.sequence})
    assert {:reply, :building} = :gen_server.wait_response(browser, 1_000)

    write =
      Task.async(fn ->
        Repo.put_dynamic_repo(pid)
        Repo.query!("UPDATE probe SET value = 'acknowledged'")
      end)

    assert %{num_rows: 1} = Task.await(write, 1_000)
    independent = :gen_server.send_request(cache, {:json, pid, :independent, &payload/0})
    assert {:reply, {:ok, body, _etag}} = :gen_server.wait_response(independent, 1_000)
    assert Jason.decode!(body.identity)["decision"] == "acknowledged"

    send(first, :fail)
    assert_receive {:dashboard_changed, ^ref, _failed}
    assert {:error, {:storage_failed, _reason}} = DashboardCache.json(Repo, :browser_checkout, cold)

    finished = Process.monitor(second)
    release_second.()
    assert_receive {:DOWN, ^finished, :process, ^second, :normal}, 1_000
    assert {:reply, _response} = :gen_server.wait_response(native, 1_000)

    :atomics.add(clock, 1, 2_000)
    refresh_watches()
    assert_receive {:checkout_held, :browser_checkout, retry}
    release = release_on_exit(retry)
    release.()
    assert_receive {:dashboard_changed, ^ref, _recovered}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :browser_checkout, cold)
    assert Jason.decode!(body.identity)["decision"] == "acknowledged"
  end

  test "external writes during projection catch up to the latest commit", %{path: path} do
    caller = self()

    builder = fn ->
      result = payload()

      if elem(result, 1).decision == "building" do
        send(caller, {:background_projection, self()})
        receive do: (:continue -> :ok)
      end

      result
    end

    assert {:ok, _old, _etag} = DashboardCache.json(Repo, :coalesced, builder)
    {_cache, ref} = watch(:coalesced, builder)
    {_cache, inspector} = watch(:detail, :revision)
    assert_receive {:dashboard_changed, ^inspector, _initial}
    {:ok, writer} = Exqlite.Sqlite3.open(path)
    on_exit(fn -> Exqlite.Sqlite3.close(writer) end)
    :ok = Exqlite.Sqlite3.execute(writer, "UPDATE probe SET value = 'building'")
    refresh_watches()
    assert_receive {:background_projection, worker}
    assert_receive {:dashboard_changed, ^inspector, _external_commit}
    release = release_on_exit(worker)

    for value <- ["intermediate", "latest"] do
      :ok = Exqlite.Sqlite3.execute(writer, "UPDATE probe SET value = '#{value}'")
      refresh_watches()
    end

    release.()
    assert_receive {:dashboard_changed, ^ref, _version}
    assert {:ok, body, _etag} = DashboardCache.json(Repo, :coalesced, builder)
    assert Jason.decode!(body.identity)["decision"] == "latest"
  end

  test "the last disconnect stops probes and catch-up even during a build", %{path: path} do
    caller = self()

    builder = fn ->
      result = payload()
      send(caller, {:build, elem(result, 1).decision, self()})

      if elem(result, 1).decision == "building" do
        receive do: (:continue -> :ok)
      end

      result
    end

    {cache, ref} = watch(:disconnected, builder)
    assert_receive {:dashboard_changed, ^ref, _version}
    assert_receive {:build, "recorded", _worker}

    {:ok, writer} = Exqlite.Sqlite3.open(path)
    on_exit(fn -> Exqlite.Sqlite3.close(writer) end)
    :ok = Exqlite.Sqlite3.execute(writer, "UPDATE probe SET value = 'building'")
    refresh_watches()
    assert_receive {:build, "building", worker}
    release = release_on_exit(worker)
    finished = Process.monitor(worker)

    :ok = DashboardCache.unwatch(cache, ref)
    :sys.get_state(cache)

    log =
      capture_log(fn ->
        :ok = Exqlite.Sqlite3.execute(writer, "UPDATE probe SET value = 'latest'")
        DashboardPubSub.broadcast_changed()
        release.()
        assert_receive {:DOWN, ^finished, :process, ^worker, :normal}
        refresh_watches()
      end)

    refute log =~ "board_revision_probe"
    refute log =~ "board_build"
    refute_received {:build, "latest", _worker}
    assert {:ok, fresh, _etag} = DashboardCache.json(Repo, :disconnected, builder)
    assert Jason.decode!(fresh.identity)["decision"] == "latest"
  end

  test "a failed refresh preserves the last board and coalesces retries across readers", %{pid: pid, path: path} do
    clock = controlled_clock()
    caller = self()

    builder = fn ->
      send(caller, {:current_projection, self()})
      receive do: (:continue -> payload())
    end

    assert {:ok, old, etag} = DashboardCache.json(Repo, :failed, &payload/0)
    assert Jason.decode!(:zlib.gunzip(old.gzip))["decision"] == "recorded"
    {cache, ref} = watch(:failed, builder)
    {:ok, writer} = Exqlite.Sqlite3.open(path)
    on_exit(fn -> Exqlite.Sqlite3.close(writer) end)
    :ok = Exqlite.Sqlite3.execute(writer, "UPDATE probe SET value = 'acknowledged'")
    read = :gen_server.send_request(cache, {:json, pid, :failed, builder})
    assert_receive {:current_projection, worker}
    on_exit(fn -> send(worker, :continue) end)

    joined = :gen_server.send_request(cache, {:json, pid, :failed, builder})
    :sys.get_state(cache)
    Process.exit(worker, :kill)

    for reader <- [read, joined] do
      assert {:reply, {:stale, ^old, ^etag}} = :gen_server.wait_response(reader, 1_000)
    end

    refresh_watches()
    assert {:stale, ^old, ^etag} = DashboardCache.json(Repo, :failed, fn -> flunk("retry during backoff") end)
    refute_received {:current_projection, _duplicate}
    refute_received {:dashboard_changed, ^ref, _version}

    :atomics.add(clock, 1, 2_000)
    refresh_watches()
    assert_receive {:current_projection, retry}
    release = release_on_exit(retry)
    release.()
    assert_receive {:dashboard_changed, ^ref, _recovered}
    assert {:ok, body, new_etag} = DashboardCache.json(Repo, :failed, builder)
    assert Jason.decode!(body.identity)["decision"] == "acknowledged"
    assert Jason.decode!(:zlib.gunzip(body.gzip))["decision"] == "acknowledged"
    refute new_etag == etag
  end
end
