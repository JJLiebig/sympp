Code.require_file(Path.expand("../../support/symphony_plus_plus/dashboard_fixture_database_test.exs", __DIR__))

defmodule SymphonyElixir.SymphonyPlusPlus.DashboardApiTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest
  import Plug.Conn, only: [put_req_header: 3]

  alias SymphonyElixir.SymphonyPlusPlus.AgentRuns.AgentRun
  alias SymphonyElixir.SymphonyPlusPlus.Cards.Card
  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub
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

  defmodule BusyRepo do
    @moduledoc false

    def all(_query), do: raise(%Exqlite.Error{message: "database is locked"})
    def one(_query), do: raise(%Exqlite.Error{message: "database is locked"})
    def get(_schema, _id), do: raise(%Exqlite.Error{message: "database is locked"})
  end

  defmodule CountingRepo do
    @moduledoc false

    alias SymphonyElixir.SymphonyPlusPlus.Repo

    def all(query) do
      count_artifact_list_query(query)
      Repo.all(query)
    end

    def one(query), do: Repo.one(query)
    def get(queryable, id), do: Repo.get(queryable, id)
    def transaction(fun), do: Repo.transaction(fun)

    def counter(counter), do: :persistent_term.put({__MODULE__, :counter}, counter)
    def clear_counter, do: :persistent_term.erase({__MODULE__, :counter})

    defp count_artifact_list_query(%Ecto.Query{from: %{source: {"sympp_artifacts", _schema}}, order_bys: [_ | _]}) do
      case :persistent_term.get({__MODULE__, :counter}, nil) do
        nil -> :ok
        counter -> Agent.update(counter, &(&1 + 1))
      end
    end

    defp count_artifact_list_query(_query), do: :ok
  end

  defmodule WorkRequestCardCountingRepo do
    @moduledoc false

    alias SymphonyElixir.SymphonyPlusPlus.Repo

    @counted_tables [
      "sympp_work_requests",
      "sympp_asks",
      "sympp_work_request_decision_logs",
      "sympp_work_packages",
      "sympp_work_package_deliveries"
    ]

    def all(query) do
      count_query(query)
      Repo.all(query)
    end

    def one(query), do: Repo.one(query)
    def get(queryable, id), do: Repo.get(queryable, id)
    def transaction(fun), do: Repo.transaction(fun)

    def counter(counter), do: :persistent_term.put({__MODULE__, :counter}, counter)
    def clear_counter, do: :persistent_term.erase({__MODULE__, :counter})

    defp count_query(%Ecto.Query{from: %{source: {table, _schema}}}) when table in @counted_tables do
      case :persistent_term.get({__MODULE__, :counter}, nil) do
        nil -> :ok
        counter -> Agent.update(counter, &Map.update(&1, table, 1, fn count -> count + 1 end))
      end
    end

    defp count_query(_query), do: :ok
  end

  defmodule DashboardQueryCountingRepo do
    @moduledoc false

    alias SymphonyElixir.SymphonyPlusPlus.Repo

    @counter_key {__MODULE__, :query_count}

    def reset, do: Process.put(@counter_key, 0)
    def count, do: Process.get(@counter_key, 0)

    def all(query), do: counted(fn -> Repo.all(query) end)
    def one(query), do: counted(fn -> Repo.one(query) end)
    def get(queryable, id), do: counted(fn -> Repo.get(queryable, id) end)
    def get!(queryable, id), do: counted(fn -> Repo.get!(queryable, id) end)
    def query(sql, params), do: counted(fn -> Repo.query(sql, params) end)
    def update_all(query, updates), do: counted(fn -> Repo.update_all(query, updates) end)
    def transaction(fun), do: Repo.transaction(fun)

    defp counted(fun) do
      Process.put(@counter_key, count() + 1)
      fun.()
    end
  end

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
    repo.delete_all(WorkPackage)
    repo.delete_all(Phase)
    repo.delete_all(DecisionLogEntry)
    repo.delete_all(SymphonyElixir.SymphonyPlusPlus.Asks.Ask)
    repo.delete_all(WorkRequest)
    repo.delete_all(OperatorSettings)
    RetentionThrottle.reset(repo)
    :ok
  end

  test "hydrated dashboard rejects unsupported methods" do
    assert json_response(post(build_conn(), "/api/v1/sympp/operator/dashboard/hydrated", %{}), 405) ==
             %{"error" => %{"code" => "method_not_allowed", "message" => "Method not allowed"}}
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

    assert %{"ok" => true} = json_response(post(local_operator_conn(), path, %{}), 200)
    assert is_nil(Ownership.owner(repo, request_id))
    assert %{"error" => %{"code" => "not_owned"}} = json_response(post(local_operator_conn(), path, %{}), 409)
    assert [%OperatorAudit{target_id: ^request_id, tool_metadata: %{"name" => "operator_release_work_request"}}] = repo.all(OperatorAudit)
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

  test "an unchanged web board receives delivery completion and releases its connection on close" do
    hydrated = "/api/v1/sympp/operator/dashboard/hydrated"
    assert %{status: 200} = response = get(local_operator_conn(), hydrated)
    assert %{status: 200} = get(local_operator_conn(), "/api/v1/sympp/operator/dashboard?surface=archived")
    [etag] = Plug.Conn.get_resp_header(response, "etag")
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
    :ok = DashboardPubSub.broadcast_delivery_completed()
    await_event(socket, "event: dashboard_changed\n")

    assert %{status: 304, resp_body: ""} =
             local_operator_conn()
             |> put_req_header("if-none-match", etag)
             |> get(hydrated)

    ref = Process.monitor(stream)
    :ok = :gen_tcp.close(socket)
    assert_receive {:DOWN, ^ref, :process, ^stream, _reason}, 1_000
  end

  defp await_event(socket, expected) do
    assert {:ok, line} = :gen_tcp.recv(socket, 0, 1_000)
    if line != expected, do: await_event(socket, expected)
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

  test "operator notification stream rejects cross-origin requests and unsupported methods" do
    conn = local_operator_conn() |> put_req_header("origin", "https://example.invalid")
    assert json_response(get(conn, "/api/v1/sympp/operator/events"), 401)["error"]["code"] == "unauthorized"
    assert json_response(post(local_operator_conn(), "/api/v1/sympp/operator/events", %{}), 405)["error"]["code"] == "method_not_allowed"
  end

  test "localhost requests without same-origin browser metadata are rejected" do
    with_local_operator_endpoint(fn ->
      conn =
        build_conn()
        |> Map.put(:host, "localhost")
        |> Map.put(:remote_ip, {127, 0, 0, 1})

      assert %{"error" => %{"code" => "unauthorized"}} =
               json_response(
                 post(conn, "/api/v1/sympp/operator/work-requests", %{
                   "title" => "Cross-origin request",
                   "repo" => "sympp",
                   "base_branch" => "main"
                 }),
                 401
               )
    end)
  end

  test "configured nonlocal dashboard origin is rejected" do
    with_local_operator_endpoint(fn ->
      with_local_operator_dashboard_origin("http://example.com:5174", fn ->
        conn =
          build_conn()
          |> Map.put(:host, "127.0.0.1")
          |> Map.put(:remote_ip, {127, 0, 0, 1})
          |> put_req_header("origin", "http://example.com:5174")
          |> put_req_header("sec-fetch-site", "same-site")
          |> put_req_header("sec-fetch-mode", "cors")
          |> put_req_header("sec-fetch-dest", "empty")
          |> get("/api/v1/sympp/operator/config")

        assert %{"error" => %{"code" => "unauthorized"}} = json_response(conn, 401)
      end)
    end)
  end

  test "local-looking cross-origin requests do not become local operator" do
    with_local_operator_endpoint(fn ->
      conn =
        build_conn()
        |> Map.put(:host, "localhost")
        |> Map.put(:remote_ip, {127, 0, 0, 1})
        |> put_req_header("origin", "http://localhost:3000")
        |> put_req_header("sec-fetch-site", "cross-site")

      assert %{"error" => %{"code" => "unauthorized"}} =
               json_response(
                 post(conn, "/api/v1/sympp/operator/work-requests", %{
                   "title" => "Cross-origin request",
                   "repo" => "sympp",
                   "base_branch" => "main"
                 }),
                 401
               )
    end)
  end

  test "configured dashboard origin rejects a different localhost hostname" do
    with_local_operator_endpoint(fn ->
      with_local_operator_dashboard_origin("http://spp.localhost:5174", fn ->
        conn =
          build_conn()
          |> Map.put(:host, "127.0.0.1")
          |> Map.put(:remote_ip, {127, 0, 0, 1})
          |> put_req_header("origin", "http://other.localhost:5174")
          |> put_req_header("sec-fetch-site", "same-site")
          |> put_req_header("sec-fetch-mode", "cors")
          |> put_req_header("sec-fetch-dest", "empty")
          |> get("/api/v1/sympp/operator/config")

        assert %{"error" => %{"code" => "unauthorized"}} = json_response(conn, 401)
        assert Plug.Conn.get_resp_header(conn, "access-control-allow-origin") == []
      end)
    end)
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

  defp with_local_operator_endpoint(fun) when is_function(fun, 0) do
    endpoint_config = Application.get_env(:symphony_elixir, SymphonyElixirWeb.Endpoint, [])

    try do
      fun.()
    after
      Application.put_env(:symphony_elixir, SymphonyElixirWeb.Endpoint, endpoint_config)
    end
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
