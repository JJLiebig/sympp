Code.require_file("../../support/mcp_harness.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.MCPHTTPTransportMinimalTest do
  use ExUnit.Case, async: false

  import SymphonyElixir.MCPHarness, only: [assert_lock_requested: 1, observe_lock_requests: 0, reverse_queued_lock: 1]

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{
    Config,
    FailedCall,
    HTTPStateStore,
    HTTPTransport,
    LedgerNamespace,
    Server
  }

  alias SymphonyElixir.SymphonyPlusPlus.OperatorSettings.Settings, as: OperatorSettings
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.WorkPackageFactory

  setup_all do
    database_path = WorkPackageFactory.database_path()

    start_supervised!({Repo, database: database_path, pool_size: 1})
    if Process.whereis(HTTPStateStore) == nil, do: start_supervised!(HTTPStateStore)
    assert :ok = WorkPackageRepository.migrate(Repo)

    on_exit(fn -> File.rm(database_path) end)

    {:ok, config: Config.default(mode: :http, repo: Repo)}
  end

  setup %{config: config} do
    reset_server_response_state()
    HTTPStateStore.reset!()

    config.repo.delete_all(OperatorSettings)
    config.repo.delete_all(WorkPackage)
    config.repo.delete_all(FailedCall.Count)

    observe_lock_requests()
  end

  test "initialize only marks state trusted when the internal daemon config opts in", %{config: config} do
    assert {:ok, ordinary} = HTTPTransport.handle(config, initialize_request("ordinary-init"), client_key: "ordinary-client")
    assert %Server{local_daemon_trusted: false} = HTTPStateStore.get(config, "ordinary-client", ordinary.state_key)

    trusted_config = Config.default(mode: :http, repo: Repo, local_daemon_trusted: true)

    assert {:ok, trusted} = HTTPTransport.handle(trusted_config, initialize_request("trusted-init"), client_key: "trusted-client")
    assert %Server{local_daemon_trusted: true} = HTTPStateStore.get(trusted_config, "trusted-client", trusted.state_key)
  end

  test "raced missing existing state is not recreated as a placeholder", %{config: config} do
    {:ok, init} = HTTPTransport.handle(config, initialize_request("init"), client_key: "client-a")
    parent = self()

    holder =
      Task.async(fn ->
        HTTPStateStore.update_with_status(
          config,
          "client-a",
          init.state_key,
          default_server_fun(config, init.state_key),
          fn server ->
            send(parent, {:holding_update, self()})

            receive do
              :release_update -> :ok
            after
              1_000 -> raise "timed out waiting to release update"
            end

            {:held, server}
          end
        )
      end)

    assert_receive {:holding_update, holder_pid}

    raced_transport =
      Task.async(fn ->
        HTTPTransport.handle(config, tools_list_request("raced-tools"), client_key: "client-a", state_key: init.state_key)
      end)

    assert_lock_requested(raced_transport)

    delete = Task.async(fn -> HTTPStateStore.delete(config, "client-a", init.state_key) end)

    assert_lock_requested(delete)
    reverse_queued_lock(store_key(config, "client-a", init.state_key))
    send(holder_pid, :release_update)

    assert Task.await(holder) == {:held, :stored}
    assert Task.await(delete) == :ok
    assert {:ok, lost} = Task.await(raced_transport)
    assert lost.status == :error
    assert lost.state_key == nil
    assert get_in(lost.response, ["error", "data", "reason"]) == "state_update_lost"
    assert HTTPStateStore.get(config, "client-a", init.state_key) == nil
  end

  defp initialize_request(id) do
    %{
      "jsonrpc" => "2.0",
      "id" => id,
      "method" => "initialize",
      "params" => %{
        "protocolVersion" => "2025-03-26",
        "clientInfo" => %{"name" => "sympp-http-transport-minimal-test-client", "version" => "0.1.0"},
        "capabilities" => %{}
      }
    }
  end

  defp tools_list_request(id), do: %{"jsonrpc" => "2.0", "id" => id, "method" => "tools/list", "params" => %{}}

  defp reset_server_response_state do
    handle_state_agent = Module.concat(Server, HandleState)

    case Process.whereis(handle_state_agent) do
      nil -> :ok
      _pid -> reset_handle_state_agent(handle_state_agent)
    end
  end

  defp reset_handle_state_agent(handle_state_agent) do
    Agent.update(handle_state_agent, fn _store -> %{} end)
  catch
    :exit, _reason -> :ok
  end

  defp default_server_fun(config, state_key) do
    fn -> Server.new(config, state_key: state_key) end
  end

  defp store_key(%Config{} = config, client_key, state_key) do
    {config.mode, LedgerNamespace.key(config), client_key, state_key}
  end
end
