Code.require_file("../../support/mcp_harness.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.MCPHTTPStateStoreTest do
  use ExUnit.Case, async: false

  import SymphonyElixir.MCPHarness, only: [assert_lock_requested: 1, observe_lock_requests: 0, reverse_queued_lock: 1]

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Config, HTTPStateStore, LedgerNamespace, Server}
  alias SymphonyElixir.SymphonyPlusPlus.Repo

  @current_state_key "__sympp_mcp_current_state__"
  @unbound_client_key "__sympp_mcp_unbound__"

  setup_all do
    if Process.whereis(HTTPStateStore) == nil, do: start_supervised!(HTTPStateStore)
    :ok
  end

  setup do
    HTTPStateStore.reset!()
    observe_lock_requests()
  end

  test "state entries are scoped by client and configured ledger" do
    config = config("ledger-a")
    other_ledger_config = config("ledger-b")
    server = initialized_server(config, "shared-state")

    assert :ok = HTTPStateStore.put(config, "client-a", "shared-state", server)

    assert %Server{initialized: true} = HTTPStateStore.get(config, "client-a", "shared-state")
    assert HTTPStateStore.get(config, "client-b", "shared-state") == nil
    assert HTTPStateStore.get(config, @unbound_client_key, "shared-state") == nil
    assert HTTPStateStore.get(other_ledger_config, "client-a", "shared-state") == nil
  end

  test "stale state requests cannot republish a superseded current alias" do
    config = config("stale-alias-publish")
    old_server = initialized_server(config, "old-state")
    new_server = initialized_server(config, "new-state")

    assert :ok = HTTPStateStore.put(config, "client", "old-state", old_server)
    assert HTTPStateStore.publish_alias(config, "client", "old-state", "client", @current_state_key, old_server)

    assert :ok = HTTPStateStore.put(config, "client", "new-state", new_server)
    assert HTTPStateStore.supersede_alias(config, "client", "new-state", "client", @current_state_key, new_server)

    refute HTTPStateStore.publish_alias(config, "client", "old-state", "client", @current_state_key, old_server)
    assert %Server{state_key: "new-state"} = HTTPStateStore.get(config, "client", @current_state_key)
    assert HTTPStateStore.get(config, "client", "old-state") == nil
  end

  test "newer successful writes prevent older queued puts from overwriting state" do
    config = config("queued-write-order")
    parent = self()

    assert :ok = HTTPStateStore.put(config, "client", "state", initialized_server(config, "initial"))

    holder =
      Task.async(fn ->
        HTTPStateStore.update_with_status(config, "client", "state", default_server_fun(config, "state"), fn server ->
          send(parent, {:holding_write_order_update, self()})

          receive do
            :release_write_order_update -> :ok
          after
            1_000 -> raise "timed out waiting to release write-order update"
          end

          {:held, %{server | state_key: "held-update", initialized: true}}
        end)
      end)

    assert_receive {:holding_write_order_update, holder_pid}

    stale_put =
      Task.async(fn ->
        HTTPStateStore.put(config, "client", "state", initialized_server(config, "stale-put"))
      end)

    assert_lock_requested(stale_put)

    fresh_put =
      Task.async(fn ->
        HTTPStateStore.put(config, "client", "state", initialized_server(config, "fresh-put"))
      end)

    assert_lock_requested(fresh_put)
    reverse_queued_lock(store_key(config, "client", "state"))
    send(holder_pid, :release_write_order_update)

    assert Task.await(holder) == {:held, :stored}
    assert Task.await(fresh_put) == :ok
    assert Task.await(stale_put) == :ok
    assert %Server{state_key: "fresh-put"} = HTTPStateStore.get(config, "client", "state")
  end

  test "reordered queued updates each commit once against the latest state" do
    config = config("queued-transform-order")
    parent = self()

    assert :ok = HTTPStateStore.put(config, "client", "state", initialized_server(config, "initial"))

    holder =
      Task.async(fn ->
        HTTPStateStore.update_with_status(config, "client", "state", default_server_fun(config, "state"), fn server ->
          send(parent, {:holding_transform, self()})

          receive do
            :release_transform -> :ok
          after
            1_000 -> raise "timed out waiting to release transform"
          end

          {:held, server}
        end)
      end)

    assert_receive {:holding_transform, holder_pid}

    update = fn label ->
      Task.async(fn ->
        HTTPStateStore.update_with_status(config, "client", "state", default_server_fun(config, "state"), fn server ->
          send(parent, {:transformed, label, server.state_key})
          {label, %{server | state_key: server.state_key <> ":" <> label}}
        end)
      end)
    end

    first = update.("first")
    assert_lock_requested(first)
    second = update.("second")
    assert_lock_requested(second)
    # begin_write and acquire_lock are separate calls: scheduling can invert their order.
    reverse_queued_lock(store_key(config, "client", "state"))
    send(holder_pid, :release_transform)

    assert Task.await(holder) == {:held, :stored}
    assert Task.await(second) == {"second", :stored}
    assert Task.await(first) == {"first", :stored}
    assert_receive {:transformed, "second", "initial"}
    assert_receive {:transformed, "first", "initial:second"}
    refute_received {:transformed, _, _}
    assert %Server{state_key: "initial:second:first"} = HTTPStateStore.get(config, "client", "state")
  end

  test "invalidating source state cancels a queued write to its alias" do
    config = config("queued-alias-publish")
    parent = self()
    source_server = initialized_server(config, "source-state")

    assert :ok = HTTPStateStore.put(config, "client", "source-state", source_server)
    assert HTTPStateStore.publish_alias(config, "client", "source-state", "client", @current_state_key, source_server)
    alias_default = default_server_fun(config, @current_state_key)

    holder =
      Task.async(fn ->
        HTTPStateStore.update_with_status(config, "client", @current_state_key, alias_default, fn server ->
          send(parent, :holding_alias_update)
          receive do: (:release_alias_update -> :ok)
          {:held, server}
        end)
      end)

    assert_receive :holding_alias_update

    publish =
      Task.async(fn ->
        HTTPStateStore.publish_alias(config, "client", "source-state", "client", @current_state_key, source_server)
      end)

    assert_lock_requested(publish)
    assert :ok = HTTPStateStore.invalidate(config, "client", "source-state")
    # Recreate the source to distinguish the alias generation guard from the missing source check.
    assert :ok = HTTPStateStore.put(config, "client", "source-state", source_server)
    send(holder.pid, :release_alias_update)

    assert Task.await(holder) == {:held, :dropped}
    refute Task.await(publish)
    assert HTTPStateStore.get(config, "client", @current_state_key) == nil
  end

  test "ttl cleanup prevents queued updates from resurrecting expired state" do
    config = config("queued-ttl-expire")
    parent = self()
    key = store_key(config, "client", "state")

    assert :ok = HTTPStateStore.put(config, "client", "state", initialized_server(config, "state"))

    holder =
      Task.async(fn ->
        HTTPStateStore.update_with_status(config, "client", "state", default_server_fun(config, "state"), fn server ->
          send(parent, {:holding_update, self()})

          receive do
            :release_update -> :ok
          after
            1_000 -> raise "timed out waiting to release update"
          end

          {:held, %{server | initialized: true}}
        end)
      end)

    assert_receive {:holding_update, holder_pid}

    queued =
      Task.async(fn ->
        HTTPStateStore.update_with_status(config, "client", "state", default_server_fun(config, "state"), fn server ->
          {:queued, %{server | initialized: true}}
        end)
      end)

    assert_lock_requested(queued)
    expire_entry(key)
    assert HTTPStateStore.get(config, "client", "state") == nil

    fresh_put = Task.async(fn -> HTTPStateStore.put(config, "client", "state", initialized_server(config, "fresh-put")) end)
    assert_lock_requested(fresh_put)
    send(holder_pid, :release_update)

    assert Task.await(holder) == {:held, :dropped}
    assert Task.await(queued) == {:queued, :dropped}
    assert Task.await(fresh_put) == :ok
    assert %Server{state_key: "fresh-put"} = HTTPStateStore.get(config, "client", "state")
  end

  defp config(database), do: Config.default(mode: :http, repo: Repo, database: database)

  defp initialized_server(config, state_key) do
    Server.new(config, state_key: state_key, initialized: true)
  end

  defp default_server_fun(config, state_key) do
    fn -> Server.new(config, state_key: state_key) end
  end

  defp store_key(%Config{} = config, client_key, state_key) do
    {config.mode, LedgerNamespace.key(config), client_key, state_key}
  end

  defp expire_entry(key) do
    :sys.replace_state(HTTPStateStore, fn state ->
      entries =
        Map.update!(state.entries, key, fn {server, _touched_at} ->
          {server, System.monotonic_time(:millisecond) - 86_400_001}
        end)

      %{state | entries: entries}
    end)
  end
end
