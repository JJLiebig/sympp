Code.require_file("../../support/symphony_plus_plus/mcp_case.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.OwnershipTest do
  use SymphonyElixir.SymphonyPlusPlus.MCPCase

  alias Exqlite.Error
  alias SymphonyElixir.SymphonyPlusPlus.HerdrCore

  @immediate_begin "BEGIN IMMEDIATE TRANSACTION"

  setup %{repo: repo} do
    work_request = create_work_request!(repo, %{"title" => "Ownership"})
    on_exit(fn -> Application.put_env(:symphony_elixir, :sympp_herdr_core, nil) end)
    {:ok, work_request: work_request}
  end

  defp live_owner_rows(repo, work_request_id) do
    repo.all(from(row in WorkedOn, where: row.subject_id == ^work_request_id and row.state == "live"))
  end

  # The factory's herdr-core sees the test core and lists these terminals.
  defp factory_core(terminals) do
    Application.put_env(:symphony_elixir, :sympp_herdr_core, fn ->
      {:ok, %{core_id: MCPHarness.test_core_id(), terminals: terminals}}
    end)
  end

  for {cache, message} <- [{"private", "database is locked"}, {"shared", "database table is locked"}] do
    test "a busy claim fences the loser with #{cache} cache", %{repo: repo, work_request: work_request} do
      assert_contended_claim(repo, work_request.id, unquote(cache), unquote(message))
    end
  end

  defp assert_contended_claim(repo, request_id, cache, busy_message) do
    %{rows: [[path]]} = repo.query!("SELECT file FROM pragma_database_list WHERE name = 'main'")
    opts = [database: sqlite_file_uri(path, "cache=#{cache}"), name: nil, pool_size: 1, busy_timeout: 0]
    winner_repo = start_supervised!({repo, opts}, id: :winner_repo)
    contender_repo = start_supervised!({repo, opts}, id: :contender_repo)
    repo.put_dynamic_repo(contender_repo)
    assert %{rows: [[1]]} = repo.query!("SELECT 1")
    parent = self()
    winner_terminal = test_terminal("winner")
    winner_address = winner_terminal.display_address

    winner =
      Task.async(fn ->
        repo.put_dynamic_repo(winner_repo)

        repo.transaction(
          fn ->
            send(parent, :writer_locked)
            assert_receive :insert_owner, 5_000
            assert {:ok, row, :acquired} = Ownership.acquire(repo, request_id, winner_terminal)
            send(parent, :owner_pending)
            assert_receive :commit_owner, 5_000
            row
          end,
          mode: :immediate
        )
      end)

    assert_receive :writer_locked, 5_000
    losing_write = fn -> flunk("the losing payload must never run") end
    assert {:error, :database_busy} = Ownership.gated(repo, request_id, test_terminal("loser"), losing_write)

    handler = {__MODULE__, make_ref()}
    event = repo.config()[:telemetry_prefix] ++ [:query]
    begins = :atomics.new(1, [])

    assert :ok = :telemetry.attach(handler, event, &advance_writer/4, {winner.pid, cache, begins})

    try do
      assert {:error, {:owned_by_other_terminal, %{"address" => ^winner_address}}} =
               Ownership.gated(repo, request_id, test_terminal("loser"), losing_write)

      assert_received {:busy_begin, ^busy_message, 1}

      if cache == "shared" do
        assert_received :locked_owner_lookup
        assert_received {:busy_begin, ^busy_message, 2}
      end

      assert {:ok, %{id: owner_id}} = Task.await(winner)
      assert [%WorkedOn{id: ^owner_id}] = live_owner_rows(repo, request_id)
    after
      :telemetry.detach(handler)
    end
  end

  defp advance_writer(_, _, %{result: {:error, %Error{statement: @immediate_begin, message: message}}}, {writer, cache, begins}) do
    attempt = :atomics.add_get(begins, 1, 1)
    send(self(), {:busy_begin, message, attempt})

    if attempt == 1 do
      send(writer, :insert_owner)
      receive do: (:owner_pending -> :ok)
    end

    if cache == "private" or attempt == 2, do: commit_writer(writer)
  end

  defp advance_writer(_, _, %{source: "sympp_worked_on", result: {:error, %Error{}}}, {_writer, "shared", _begins}) do
    send(self(), :locked_owner_lookup)
  end

  defp advance_writer(_, _, _, _), do: :ok

  defp commit_writer(writer) do
    monitor = Process.monitor(writer)
    send(writer, :commit_owner)
    receive do: ({:DOWN, ^monitor, :process, ^writer, _reason} -> :ok)
  end

  test "the factory core view never treats an unseen or unreachable terminal as finished" do
    Application.put_env(:symphony_elixir, :sympp_herdr_core, nil)
    assert HerdrCore.view("any-core", "t1") == :unknown

    factory_core(%{})
    assert HerdrCore.view("another-core", "t1") == :unseen
    assert HerdrCore.view(MCPHarness.test_core_id(), "t1") == :finished
  end
end
