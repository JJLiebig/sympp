defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequestDecisionsTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DecisionLogEntry
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository
  alias SymphonyElixir.WorkPackageFactory

  defmodule RetryRepo do
    alias Ecto.Changeset

    def transaction(fun) do
      Process.put(:transaction_attempts, Process.get(:transaction_attempts, 0) + 1)

      if Process.get(:transient_error) == :database_busy and transient_failure?() do
        {:error, :database_busy}
      else
        {:ok, fun.()}
      end
    catch
      {:rollback, reason} -> {:error, reason}
    end

    def one(_query), do: 0
    def get(SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest, id), do: %SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest{id: id}
    def update_all(_query, _updates), do: {0, []}

    def insert(%Changeset{} = changeset) do
      Process.put(:insert_attempts, Process.get(:insert_attempts, 0) + 1)

      if Process.get(:transient_error) == :sequence_conflict and transient_failure?() do
        raise %Ecto.ConstraintError{
          type: :unique,
          constraint: Process.get(:sequence_conflict_name),
          message: "sequence conflict"
        }
      else
        {:ok, Changeset.apply_changes(changeset)}
      end
    end

    def rollback(reason), do: throw({:rollback, reason})

    defp transient_failure? do
      failures_left = Process.get(:transient_failures_left, 0)

      if failures_left > 0 do
        Process.put(:transient_failures_left, failures_left - 1)
        true
      else
        false
      end
    end
  end

  setup_all do
    database_path = WorkPackageFactory.database_path()

    start_supervised!({Repo, database: database_path, pool_size: 1})
    assert :ok = Repository.migrate(Repo)

    on_exit(fn -> File.rm(database_path) end)

    {:ok, repo: Repo}
  end

  test "rejects duplicate ids and missing WorkRequest foreign keys", %{repo: repo} do
    work_request = create_work_request!(repo)

    assert {:ok, %DecisionLogEntry{id: "WRD-DUPLICATE"}} = Repository.record_decision(repo, work_request.id, decision_attrs(id: "WRD-DUPLICATE"))
    assert {:error, :id_already_exists} = Repository.record_decision(repo, work_request.id, decision_attrs(id: "WRD-DUPLICATE"))

    assert {:error, {:constraint_failed, "foreign_key"}} =
             Repository.record_decision(repo, "WR-MISSING", decision_attrs(id: "WRD-MISSING-PARENT"))
  end

  test "sequence conflicts and database busy responses recover or fail after the retry budget" do
    with_sequence_retry_attempts(2, fn ->
      assert {{:ok, %DecisionLogEntry{id: "WRD-RETRY", sequence: 1}}, 3, 3} =
               record_with_failures(:sequence_conflict, 2)

      assert {{:ok, %DecisionLogEntry{id: "WRD-RETRY", sequence: 1}}, 3, 1} =
               record_with_failures(:database_busy, 2)

      assert {{:error, :sequence_conflict}, 3, 3} = record_with_failures(:sequence_conflict, 3)
      assert {{:error, :database_busy}, 3, 0} = record_with_failures(:database_busy, 3)
    end)
  end

  defp create_work_request!(repo) do
    assert {:ok, request} =
             Repository.create(repo, %{
               title: "Improve intake flow",
               repo: "nextide/example",
               base_branch: "main",
               work_type: "feature",
               human_description: "Record the agreed outcome.",
               desired_dispatch_shape: "single_package"
             })

    request
  end

  defp decision_attrs(overrides) do
    defaults = %{
      source_type: "orchestrator",
      decision: "Keep this WorkRequest narrow.",
      rationale: "The next slice owns broader orchestration.",
      scope_impact: "No new runtime tools.",
      created_by: "orchestrator-1"
    }

    Enum.into(overrides, defaults)
  end

  defp with_sequence_retry_attempts(attempts, fun) do
    key = :sympp_work_request_sequence_retry_attempts
    previous = Application.get_env(:symphony_elixir, key)
    Application.put_env(:symphony_elixir, key, attempts)

    try do
      fun.()
    after
      if is_nil(previous) do
        Application.delete_env(:symphony_elixir, key)
      else
        Application.put_env(:symphony_elixir, key, previous)
      end
    end
  end

  defp record_with_failures(kind, count) do
    Process.put(:transient_error, kind)
    Process.put(:transient_failures_left, count)
    Process.put(:sequence_conflict_name, "sympp_work_request_decision_logs_work_request_sequence_unique_index")
    Process.put(:transaction_attempts, 0)
    Process.put(:insert_attempts, 0)

    result = Repository.record_decision(RetryRepo, "WR-RETRY", decision_attrs(id: "WRD-RETRY"))
    {result, Process.get(:transaction_attempts), Process.get(:insert_attempts)}
  end
end
