defmodule Mix.Tasks.Sympp.CockpitTest do
  use ExUnit.Case, async: false

  alias Mix.Tasks.Sympp.Cockpit, as: CockpitTask
  alias Mix.Tasks.Sympp.OfflineMigrate
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{Api, DefaultClient}
  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Config, Server, Stdio}
  alias SymphonyElixir.SymphonyPlusPlus.Observer
  alias SymphonyElixir.SymphonyPlusPlus.OfflineSandbox
  alias SymphonyElixir.SymphonyPlusPlus.OperatorDashboardOpener
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.RepoIdentity
  alias SymphonyElixir.WorkPackageFactory
  alias SymphonyElixirWeb.Endpoint

  setup do
    Mix.Task.reenable("sympp.cockpit")
    previous_shell = Mix.shell()
    previous_database = Application.get_env(:symphony_elixir, :sympp_repo_database)
    previous_endpoint_config = Application.get_env(:symphony_elixir, Endpoint, [])
    previous_dashboard_origin = System.get_env("SYMPP_DASHBOARD_ORIGIN")
    previous_open_dashboard = System.get_env("SYMPP_OPEN_DASHBOARD")
    previous_defer_dashboard_open = System.get_env("SYMPP_DEFER_DASHBOARD_OPEN")

    Mix.shell(Mix.Shell.Process)
    System.delete_env("SYMPP_DASHBOARD_ORIGIN")
    System.delete_env("SYMPP_OPEN_DASHBOARD")
    System.delete_env("SYMPP_DEFER_DASHBOARD_OPEN")
    ensure_cockpit_dashboard_asset!()

    on_exit(fn ->
      Mix.shell(previous_shell)
      restore_env(:sympp_repo_database, previous_database)
      Application.put_env(:symphony_elixir, Endpoint, previous_endpoint_config)
      restore_system_env("SYMPP_DASHBOARD_ORIGIN", previous_dashboard_origin)
      restore_system_env("SYMPP_OPEN_DASHBOARD", previous_open_dashboard)
      restore_system_env("SYMPP_DEFER_DASHBOARD_OPEN", previous_defer_dashboard_open)
      stop_endpoint()
    end)

    :ok
  end

  test "cockpit and Repo refuse unprotected snapshots and offline boot disables probes" do
    database = WorkPackageFactory.database_path()
    previous = System.get_env("SYMPP_OFFLINE_SANDBOX")
    {:ok, connection} = Exqlite.Sqlite3.open(database)
    :ok = Exqlite.Sqlite3.execute(connection, "CREATE TABLE sympp_offline_sandbox (created_at TEXT NOT NULL)")
    :ok = Exqlite.Sqlite3.close(connection)

    try do
      System.delete_env("SYMPP_OFFLINE_SANDBOX")
      assert {:ok, opts} = CockpitTask.parse_args_for_test(["--database", database, "--port", "0", "--open-dashboard"])

      assert_raise RuntimeError, ~r/offline snapshot/, fn ->
        CockpitTask.run_cockpit_for_test(opts, fn -> flunk("unprotected HTTP server started") end)
      end

      assert_raise RuntimeError, ~r/offline snapshot/, fn ->
        Repo.init(:supervisor, database: database)
      end

      assert_raise RuntimeError, ~r/offline snapshot/, fn ->
        OfflineSandbox.verify!("file:#{URI.encode(database)}?mode=rwc")
      end

      uri = "file:#{URI.encode(database)}.missing/../#{Path.basename(database)}?mode=rwc"

      for address <- [uri, uri <> "#&mode=memory"] do
        assert {:ok, uri_opts} = CockpitTask.parse_args_for_test(["--database", address, "--port", "0"])

        assert_raise RuntimeError, ~r/offline snapshot/, fn ->
          CockpitTask.run_cockpit_for_test(uri_opts, fn -> flunk("unprotected HTTP server started") end)
        end
      end

      System.put_env("SYMPP_OFFLINE_SANDBOX", "1")
      assert_raise RuntimeError, ~r/requires a marked snapshot/, fn -> OfflineSandbox.verify!(database <> ".missing") end
      OfflineMigrate.run(["--database", database])
      assert :ok = OfflineSandbox.verify!(database)

      opts = Keyword.put(opts, :operator_dashboard_opener, fn _url -> flunk("browser opened") end)

      CockpitTask.run_cockpit_for_test(opts, fn ->
        assert is_list(Repo.config())
        server = Server.new(Config.default())
        response = Stdio.handle_payload(%{"jsonrpc" => "2.0", "id" => 1, "method" => "initialize"}, server)
        assert response["error"]["data"]["reason"] == "offline_sandbox"

        # The Observer doesn't run offline, and its GitHub access refuses.
        refute Process.whereis(Observer)
        assert {:error, :offline} = Api.credential()

        assert RepoIdentity.local_git_origin_remote(File.cwd!()) == nil
        assert {:error, :offline_sandbox} = DefaultClient.auth_status()
        assert {:error, :offline_sandbox} = DefaultClient.get_json("repos/example/widget", [])
        assert :ok = OperatorDashboardOpener.open_once(opener: fn _url -> flunk("browser opened") end)
      end)
    after
      restore_system_env("SYMPP_OFFLINE_SANDBOX", previous)
      File.rm(database)
    end
  end

  defp ensure_cockpit_dashboard_asset! do
    index_path =
      :symphony_elixir
      |> :code.priv_dir()
      |> Path.join("static/index.html")

    File.mkdir_p!(Path.dirname(index_path))
    File.write!(index_path, "<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>")
  end

  defp restore_env(key, nil), do: Application.delete_env(:symphony_elixir, key)
  defp restore_env(key, value), do: Application.put_env(:symphony_elixir, key, value)
  defp restore_system_env(key, nil), do: System.delete_env(key)
  defp restore_system_env(key, value), do: System.put_env(key, value)

  defp stop_endpoint do
    case Process.whereis(Endpoint) do
      pid when is_pid(pid) -> GenServer.stop(pid)
      nil -> :ok
    end
  catch
    :exit, _reason -> :ok
  end
end
