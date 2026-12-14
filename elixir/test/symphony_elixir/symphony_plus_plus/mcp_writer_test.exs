Code.require_file("../../support/symphony_plus_plus/mcp_case.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.MCPWriterTest do
  use SymphonyElixir.SymphonyPlusPlus.MCPCase

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{HTTPStateStore, Repository}

  setup %{repo: repo} do
    request = create_work_request!(repo, %{title: "Original"})
    assert {:ok, _, :acquired} = Ownership.acquire(repo, request.id, test_terminal("owner"))
    :ok = Repository.ensure_migrated(repo)
    %{rows: [[path]]} = repo.query!("SELECT file FROM pragma_database_list WHERE name = 'main'")
    second = start_supervised!({repo, database: path, name: nil, pool_size: 1, busy_timeout: 0}, id: :second)
    repo.put_dynamic_repo(second)
    :ok = Repository.ensure_migrated(repo)
    {:ok, request: request}
  end

  test "a waiting edit leaves the spare connection available for reads and preserves the concurrent change", %{request: request} do
    :ok = HTTPStateStore.ensure_started()
    MCPHarness.observe_lock_requests()

    assert {:ok, edit} =
             Repository.write(Repo, fn ->
               Repo.update!(Ecto.Changeset.change(request, title: "Committed"))
               edit = Task.async(fn -> edit_description(request.id) end)
               MCPHarness.assert_lock_requested(edit)

               read = Task.async(fn -> call("read_work_request", request.id, %{"view" => "request"}) end)
               assert %{"result" => %{"structuredContent" => %{"work_request" => %{"title" => "Original"}}}} = Task.await(read)
               {:ok, edit}
             end)

    assert %{"result" => %{"isError" => false}} = Task.await(edit)
    assert %{title: "Committed", human_description: "Updated"} = Repo.reload!(request)
  end

  test "a writer outside the queue returns a retryable busy error with no edit", %{request: request} do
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

  defp edit_description(id), do: call("edit_plan", id, %{"ops" => [%{"op" => "update_request", "description" => "Updated"}]})

  defp call(name, id, args) do
    params = %{"name" => name, "arguments" => Map.put(args, "work_request_id", id)}
    MCPHarness.request(%{"jsonrpc" => "2.0", "id" => 1, "method" => "tools/call", "params" => params}, repo: Repo, terminal: "owner")
  end
end
