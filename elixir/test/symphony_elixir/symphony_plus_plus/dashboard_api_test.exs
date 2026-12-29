Code.require_file("../../support/mcp_harness.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.DashboardApiTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest
  import Plug.Conn, only: [put_req_header: 3]

  alias SymphonyElixir.MCPHarness
  alias SymphonyElixir.SymphonyPlusPlus.AgentRuns.AgentRun
  alias SymphonyElixir.SymphonyPlusPlus.Cards.Card
  alias SymphonyElixir.SymphonyPlusPlus.MCP.Repository
  alias SymphonyElixir.SymphonyPlusPlus.OperatorAudit
  alias SymphonyElixir.SymphonyPlusPlus.OperatorSettings.RetentionThrottle
  alias SymphonyElixir.SymphonyPlusPlus.OperatorSettings.Settings, as: OperatorSettings
  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.WorkedOn
  alias SymphonyElixir.SymphonyPlusPlus.Phases.Phase
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Artifact
  alias SymphonyElixir.SymphonyPlusPlus.Planning.PlanNode
  alias SymphonyElixir.SymphonyPlusPlus.Planning.ProgressEvent
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.Repo.MigrationFileLock
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDelivery
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DecisionLogEntry
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest
  alias SymphonyElixir.WorkPackageFactory

  @endpoint SymphonyElixirWeb.Endpoint

  setup_all do
    database_path = WorkPackageFactory.database_path()
    original_database = Application.get_env(:symphony_elixir, :sympp_repo_database)

    start_supervised!({Repo, database: database_path, pool_size: 1})
    assert :ok = WorkPackageRepository.migrate(Repo)
    # Create the WAL ledger before starting the pool that refuses lock waits.
    stop_supervised!(Repo)
    start_supervised!({Repo, database: database_path, pool_size: 5, busy_timeout: 0})
    Application.put_env(:symphony_elixir, :sympp_repo_database, database_path)
    start_test_endpoint()

    on_exit(fn ->
      case original_database do
        nil -> Application.delete_env(:symphony_elixir, :sympp_repo_database)
        value -> Application.put_env(:symphony_elixir, :sympp_repo_database, value)
      end

      File.rm(database_path)
    end)

    {:ok, repo: Repo, database_path: database_path}
  end

  setup %{repo: repo} do
    repo.delete_all(OperatorAudit)
    repo.delete_all(AgentRun)
    repo.delete_all(Artifact)
    repo.delete_all(ProgressEvent)
    repo.delete_all(PlanNode)
    repo.delete_all(Card)
    repo.delete_all(WorkedOn)
    repo.delete_all(WorkPackageDelivery)
    repo.delete_all(WorkPackage)
    repo.delete_all(Phase)
    repo.delete_all(DecisionLogEntry)
    repo.delete_all(SymphonyElixir.SymphonyPlusPlus.Asks.Ask)
    repo.delete_all(WorkRequest)
    repo.delete_all(OperatorSettings)
    RetentionThrottle.reset(repo)
    :ok
  end

  test "Release can commit while Herdr confirms the previous owner's liveness", %{repo: repo} do
    request_id = operator_request_id()
    owner = operator_test_terminal("owner")
    assert {:ok, original, :acquired} = Ownership.acquire(repo, request_id, owner)
    parent = self()

    test_herdr_core(fn ->
      case Process.get(:owner_confirmation) do
        :first_check ->
          Process.put(:owner_confirmation, :confirm)

        :confirm ->
          Process.delete(:owner_confirmation)
          send(parent, {:confirming_owner, self()})
          receive do: (:finish_confirmation -> :ok)

        nil ->
          :ok
      end

      {:ok, %{core_id: owner.core_id, terminals: %{}}}
    end)

    contender =
      Task.async(fn ->
        Process.put(:owner_confirmation, :first_check)
        Ownership.acquire(repo, request_id, operator_test_terminal("contender"))
      end)

    contender_pid = contender.pid
    assert_receive {:confirming_owner, ^contender_pid}, 1_000

    replacement =
      try do
        body = json_response(post(local_operator_conn(), release_path(request_id), %{}), 200)
        assert body["released"]["address"] == "owner"
        assert repo.get!(WorkedOn, original.id).finish_reason == "released_by_operator"
        # Reacquisition by the same terminal creates a different ownership row.
        assert {:ok, replacement, :acquired} = Ownership.acquire(repo, request_id, owner)
        refute replacement.id == original.id
        replacement
      rescue
        error ->
          send(contender_pid, :finish_confirmation)
          Task.await(contender)
          reraise error, __STACKTRACE__
      end

    send(contender_pid, :finish_confirmation)
    assert {:error, {:owned_by_other_terminal, %{"address" => "owner"}}} = Task.await(contender)
    assert Ownership.owner(repo, request_id).id == replacement.id
  end

  test "a locked Release returns a retryable refusal and commits the audit only on success", %{repo: repo, database_path: database_path} do
    request_id = operator_request_id()
    assert {:ok, owner, :acquired} = Ownership.acquire(repo, request_id, operator_test_terminal("owner"))
    path = release_path(request_id)
    {:ok, writer} = Exqlite.Sqlite3.open(database_path)

    try do
      :ok = Exqlite.Sqlite3.execute(writer, "BEGIN IMMEDIATE")

      assert %{"error" => %{"code" => "database_busy", "message" => "The board is busy. Try again."}} =
               json_response(post(local_operator_conn(), path, %{}), 503)

      assert Ownership.owner(repo, request_id).id == owner.id
      assert repo.all(OperatorAudit) == []
    after
      :ok = Exqlite.Sqlite3.close(writer)
    end

    repo.query!("""
    CREATE TRIGGER reject_release_audit BEFORE INSERT ON sympp_operator_audit_events
    BEGIN SELECT RAISE(ABORT, 'test audit insert failure'); END
    """)

    try do
      assert_error_sent(500, fn -> post(local_operator_conn(), path, %{}) end)
      assert Ownership.owner(repo, request_id).id == owner.id
      assert repo.all(OperatorAudit) == []
    after
      repo.query!("DROP TRIGGER reject_release_audit")
    end

    MCPHarness.observe_lock_requests()

    release =
      Repository.with_writer(repo, fn ->
        task = Task.async(fn -> post(local_operator_conn(), path, %{}) end)
        MCPHarness.assert_lock_requested(task)
        assert {:ok, :ok} = repo.transaction(fn -> :ok end, mode: :immediate)
        task
      end)

    assert %{"ok" => true} = json_response(Task.await(release), 200)
    assert is_nil(Ownership.owner(repo, request_id))
    assert %{"error" => %{"code" => "not_owned"}} = json_response(post(local_operator_conn(), path, %{}), 409)
    assert [%OperatorAudit{target_id: ^request_id, tool_metadata: %{"name" => "operator_release_work_request"}}] = repo.all(OperatorAudit)
  end

  test "audited lifecycle changes wait before opening a ledger snapshot", %{repo: repo} do
    id = operator_request_id()
    MCPHarness.observe_lock_requests()

    for action <- ~w(complete archive restore delete) do
      path = "/api/v1/sympp/operator/work-requests/#{id}/#{action}"

      change =
        Repository.with_writer(repo, fn ->
          task = Task.async(fn -> post(local_operator_conn(), path, %{}) end)
          MCPHarness.assert_lock_requested(task)
          task
        end)

      assert %{"ok" => true} = json_response(Task.await(change), 200)
    end

    assert is_nil(repo.get(WorkRequest, id))
    assert length(repo.all(OperatorAudit)) == 4
  end

  test "SQLite contention in post-save retention does not refuse a committed settings update", %{repo: repo} do
    ended_at = ~U[2020-01-01 00:00:00.000000Z]
    card = repo.insert!(%Card{id: "expired-card", terminal_key: "other-core/t1", state: "dismissed", ended_at: ended_at, observed_at: ended_at})
    settings_id = OperatorSettings.settings_id()

    test_herdr_core(fn ->
      # Advance the WAL on a second connection while retention holds its read
      # snapshot. Its attempted delete then hits SQLITE_BUSY_SNAPSHOT.
      writer = Task.async(fn -> repo.query!("UPDATE sympp_cards SET title = ? WHERE id = ?", ["Concurrent update", card.id]) end)
      assert %{num_rows: 1} = Task.await(writer)
      {:ok, %{core_id: "factory-core", terminals: %{}}}
    end)

    response = post(local_operator_conn(), "/api/v1/sympp/operator/settings", %{"card_retention_days" => 14})
    assert %{"ok" => true, "settings" => %{"card_retention_days" => 14}} = json_response(response, 200)
    assert repo.get!(OperatorSettings, settings_id).card_retention_days == 14
    assert repo.get!(Card, card.id).title == "Concurrent update"
    assert [%OperatorAudit{tool_metadata: %{"name" => "operator_update_settings"}}] = repo.all(OperatorAudit)
  end

  test "a subscribed web board receives a committed change and releases its connection on close" do
    hydrated = "/api/v1/sympp/operator/dashboard/hydrated"
    assert %{status: 200} = get(local_operator_conn(), hydrated)
    assert %{status: 200} = get(local_operator_conn(), "/api/v1/sympp/operator/dashboard?surface=archived")
    path = "/api/v1/sympp/operator/dashboard/events"
    handler = {__MODULE__, make_ref()}

    :ok =
      :telemetry.attach(
        handler,
        [:phoenix, :endpoint, :start],
        fn _, _, %{conn: conn}, caller ->
          if conn.request_path == path, do: send(caller, {:dashboard_stream, self()})
        end,
        self()
      )

    on_exit(fn -> :telemetry.detach(handler) end)
    server = start_supervised!({Bandit, plug: @endpoint, ip: {127, 0, 0, 1}, port: 0})
    {:ok, {ip, port}} = ThousandIsland.listener_info(server)
    {:ok, socket} = :gen_tcp.connect(ip, port, [:binary, active: false, packet: :line])

    :ok =
      :gen_tcp.send(socket, [
        "GET ",
        path,
        " HTTP/1.1\r\n",
        "Host: localhost:",
        Integer.to_string(port),
        "\r\n",
        "Sec-Fetch-Site: same-origin\r\n",
        "Sec-Fetch-Mode: cors\r\n\r\n"
      ])

    assert {:ok, "HTTP/1.1 200 " <> _} = :gen_tcp.recv(socket, 0, 1_000)
    assert_receive {:dashboard_stream, stream}
    assert Process.alive?(stream)
    request_id = operator_request_id()
    await_event(socket, "event: dashboard_changed\n")

    body = json_response(get(local_operator_conn(), hydrated), 200)
    assert Enum.any?(body["work_request_details"], &(&1["work_request"]["id"] == request_id))

    ref = Process.monitor(stream)
    :ok = :gen_tcp.close(socket)
    assert_receive {:DOWN, ^ref, :process, ^stream, _reason}, 1_000
  end

  defp await_event(socket, expected) do
    assert {:ok, line} = :gen_tcp.recv(socket, 0, 1_000)
    if line != expected, do: await_event(socket, expected)
  end

  test "Herdr detail reports unavailable storage if the ledger still lacks the ask scope columns" do
    path = "/api/v1/sympp/herdr/work-requests/#{operator_request_id()}"

    # A read-only client may arrive before the first operation that migrates the ledger.
    assert {:error, :restore} =
             Repo.transaction(fn ->
               Repo.query!("ALTER TABLE sympp_asks RENAME COLUMN scope_base TO previous_scope_base")
               assert %{"error" => %{"code" => "storage_failed"}} = json_response(get(local_operator_conn(), path), 503)
               Repo.rollback(:restore)
             end)

    assert json_response(get(local_operator_conn(), path), 200)["work_request"]
  end

  test "the first operator write to a current ledger does not wait for a migration lock" do
    path = WorkPackageFactory.database_path()
    {:ok, prepared} = Repo.start_link(database: path, name: nil, log: false)
    previous_repo = Repo.put_dynamic_repo(prepared)
    assert :ok = WorkPackageRepository.migrate(Repo)
    Repo.put_dynamic_repo(previous_repo)
    GenServer.stop(prepared)
    previous_database = Application.get_env(:symphony_elixir, :sympp_repo_database)
    Application.put_env(:symphony_elixir, :sympp_repo_database, path)

    on_exit(fn ->
      Application.put_env(:symphony_elixir, :sympp_repo_database, previous_database)
      Enum.each([path, path <> "-wal", path <> "-shm"], &File.rm/1)
    end)

    {request, result} =
      MigrationFileLock.run(path, fn ->
        request =
          Task.async(fn ->
            post(local_operator_conn(), "/api/v1/sympp/operator/work-requests", %{
              "title" => "Ready ledger write",
              "human_description" => "Record an operator request on the already current ledger.",
              "repo" => "example/ready",
              "base_branch" => "main"
            })
          end)

        {request, Task.yield(request, 1_000)}
      end)

    if is_nil(result), do: Task.await(request)
    assert {:ok, response} = result
    response = json_response(response, 201)

    {:ok, reader} = Repo.start_link(database: path, name: nil, log: false)
    previous_repo = Repo.put_dynamic_repo(reader)

    try do
      assert Repo.get!(WorkRequest, response["work_request"]["work_request"]["id"]).title == "Ready ledger write"
    after
      Repo.put_dynamic_repo(previous_repo)
      GenServer.stop(reader)
    end
  end

  test "browser board and notification guards reject untrusted origins" do
    cross_origin = local_operator_conn() |> put_req_header("origin", "https://example.invalid")
    assert json_response(get(cross_origin, "/api/v1/sympp/operator/events"), 401)["error"]["code"] == "unauthorized"
    assert json_response(get(cross_origin, "/api/v1/sympp/operator/dashboard/events"), 401)["error"]["code"] == "unauthorized"

    conn = local_operator_conn() |> put_req_header("origin", "http://localhost:3000") |> put_req_header("sec-fetch-site", "cross-site")
    attrs = %{"title" => "Refused request", "repo" => "sympp", "base_branch" => "main"}
    assert json_response(post(conn, "/api/v1/sympp/operator/work-requests", attrs), 401)["error"]["code"] == "unauthorized"

    for {configured, actual} <- [
          {"http://example.com:5174", "http://example.com:5174"},
          {"http://spp.localhost:5174", "http://other.localhost:5174"}
        ] do
      with_local_operator_dashboard_origin(configured, fn ->
        conn =
          local_operator_conn()
          |> put_req_header("origin", actual)
          |> put_req_header("sec-fetch-site", "same-site")
          |> put_req_header("sec-fetch-mode", "cors")
          |> put_req_header("sec-fetch-dest", "empty")
          |> get("/api/v1/sympp/operator/config")

        assert json_response(conn, 401)["error"]["code"] == "unauthorized"
        assert Plug.Conn.get_resp_header(conn, "access-control-allow-origin") == []
      end)
    end
  end

  test "Phoenix request logger filters dashboard session secret parameters" do
    sentinel = "sympp-dashboard-log-secret-sentinel"

    params = %{
      "work_key" => sentinel,
      "work_key_secret" => "#{sentinel}-work-key-secret",
      "grant_secret" => "#{sentinel}-grant-secret",
      "secret" => "#{sentinel}-generic-secret",
      "operator_bootstrap" => "#{sentinel}-operator-bootstrap",
      "work_package_id" => "SYMPP-P10-LOG-FILTER"
    }

    filtered = Phoenix.Logger.filter_values(params)
    filtered_text = inspect(filtered)

    refute filtered_text =~ sentinel
    assert filtered["work_key"] == "[FILTERED]"
    assert filtered["work_key_secret"] == "[FILTERED]"
    assert filtered["grant_secret"] == "[FILTERED]"
    assert filtered["secret"] == "[FILTERED]"
    assert filtered["operator_bootstrap"] == "[FILTERED]"
    assert filtered["work_package_id"] == "SYMPP-P10-LOG-FILTER"
  end

  defp operator_request_id do
    response =
      post(local_operator_conn(), "/api/v1/sympp/operator/work-requests", %{
        "title" => "Release under load",
        "human_description" => "Verify operator Release against a concurrent writer.",
        "repo" => "example/service",
        "base_branch" => "main"
      })

    json_response(response, 201)["work_request"]["work_request"]["id"]
  end

  defp release_path(request_id), do: "/api/v1/sympp/operator/work-requests/#{request_id}/release"

  defp operator_test_terminal(address) do
    core_id = "release-test"
    %Terminal{key: Terminal.key(core_id, address), core_id: core_id, address: address, display_address: address, role: "orchestrator"}
  end

  defp test_herdr_core(fun) do
    old_core = Application.fetch_env(:symphony_elixir, :sympp_herdr_core)
    Application.put_env(:symphony_elixir, :sympp_herdr_core, fun)

    on_exit(fn ->
      case old_core do
        {:ok, value} -> Application.put_env(:symphony_elixir, :sympp_herdr_core, value)
        :error -> Application.delete_env(:symphony_elixir, :sympp_herdr_core)
      end
    end)
  end

  defp local_operator_conn do
    build_conn()
    |> Map.put(:host, "localhost")
    |> Map.put(:remote_ip, {127, 0, 0, 1})
    |> put_req_header("origin", "http://localhost")
  end

  defp start_test_endpoint do
    endpoint_config =
      :symphony_elixir
      |> Application.get_env(SymphonyElixirWeb.Endpoint, [])
      |> Keyword.merge(server: false, secret_key_base: String.duplicate("s", 64), sympp_repo: Repo)

    Application.put_env(:symphony_elixir, SymphonyElixirWeb.Endpoint, endpoint_config)
    start_supervised!({SymphonyElixirWeb.Endpoint, []})
  end

  defp with_local_operator_dashboard_origin(origin, fun) when is_binary(origin) and is_function(fun, 0) do
    endpoint_config = Application.get_env(:symphony_elixir, SymphonyElixirWeb.Endpoint, [])

    Application.put_env(
      :symphony_elixir,
      SymphonyElixirWeb.Endpoint,
      Keyword.put(endpoint_config, :sympp_dashboard_origin, origin)
    )

    try do
      fun.()
    after
      Application.put_env(:symphony_elixir, SymphonyElixirWeb.Endpoint, endpoint_config)
    end
  end
end
