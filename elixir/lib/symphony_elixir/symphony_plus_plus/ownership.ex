defmodule SymphonyElixir.SymphonyPlusPlus.Ownership do
  @moduledoc """
  "Worked on by <terminal>": which Herdr terminal owns a WorkRequest.

  | From | Event | To |
  |---|---|---|
  | — | owner-gated write on a WorkRequest with no live owner | live (caller) |
  | live | owner-gated write from the same terminal | live |
  | live | owner-gated write from another terminal | refused `owned_by_other_terminal` |
  | live | the factory's herdr-core reports the terminal finished | finished (`taken_over` when a write replaces it) |
  | live | the owner's bridge sent `detach` and the factory's core can't see it live | finished (`terminal_finished`) |
  | live | heartbeat lapsed without `detach`, or the core is unreachable | live (liveness `unknown`) |
  | live | operator Release | finished (`released_by_operator`) |
  | live | chief release | finished (`chief_ownership_released`) |
  | live | WorkRequest archived | finished (`subject_ended`) |

  Liveness is never inferred from how recently a tool was called. A partial
  unique index allows one live row per subject, so two terminals racing for one
  WorkRequest end with exactly one owner.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.Dashboard.Inputs
  alias SymphonyElixir.SymphonyPlusPlus.{DashboardPubSub, HerdrCore, Id, OperatorAudit}
  alias SymphonyElixir.SymphonyPlusPlus.MCP.{ClientLeases, HTTPStateStore, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.{Terminal, WorkedOn}
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @subject "work_request"
  @acquisition_retry_delay_ms 20

  @type repo :: module()
  @type owner :: %{required(String.t()) => term()}

  @doc """
  Runs an owner-gated write for `terminal` on a WorkRequest.

  Ownership is taken atomically, in its own short write transaction, before the
  write runs, so the SQLite write lock is never held across a write's network
  calls. A terminal that starts an owner-gated write owns the WorkRequest even
  if that write then fails validation.
  """
  @spec gated(repo(), String.t(), Terminal.t(), (-> result)) ::
          result | {:error, {:owned_by_other_terminal, owner()}} | {:error, term()}
        when result: term()
  def gated(repo, work_request_id, %Terminal{} = terminal, fun) when is_function(fun, 0) do
    case acquire(repo, work_request_id, terminal) do
      {:ok, %WorkedOn{}, _how} -> fun.()
      {:error, _reason} = error -> error
    end
  end

  @doc "Takes or confirms a WorkRequest's ownership for an orchestrator terminal."
  @spec acquire(repo(), String.t(), Terminal.t()) ::
          {:ok, WorkedOn.t(), :held | :acquired} | {:error, {:owned_by_other_terminal, owner()}} | {:error, term()}
  def acquire(repo, work_request_id, %Terminal{role: "orchestrator"} = terminal) when is_binary(work_request_id) do
    case repo.get(WorkRequest, work_request_id) do
      %WorkRequest{archived_at: nil} ->
        acquire_for_open_request(repo, work_request_id, terminal, live_row(repo, @subject, work_request_id))

      %WorkRequest{} ->
        {:error, :work_request_archived}

      nil ->
        {:error, :not_found}
    end
  rescue
    error in Exqlite.Error ->
      if busy?(error), do: {:error, :database_busy}, else: reraise(error, __STACKTRACE__)
  end

  defp busy?(%Exqlite.Error{message: message}), do: String.contains?(String.downcase(message), ["locked", "busy"])

  defp acquire_for_open_request(
         _repo,
         _work_request_id,
         %Terminal{key: key, role: role, domain: domain, display_address: address},
         %WorkedOn{terminal_key: key, role: role, domain: domain, display_address: address} = row
       ),
       do: {:ok, row, :held}

  defp acquire_for_open_request(repo, work_request_id, terminal, owner) do
    # Herdr can take seconds to answer. Only the exact row we checked may be
    # replaced on that evidence once we have the SQLite write lock.
    finished_owner_id =
      case owner do
        %WorkedOn{terminal_key: key, id: id} when key != terminal.key ->
          if finished_on_factory_core?(owner), do: id

        _owner ->
          nil
      end

    acquire_with_lock(repo, work_request_id, terminal, finished_owner_id)
  end

  defp acquire_with_lock(repo, work_request_id, terminal, finished_owner_id, retry? \\ true) do
    acquire = fn -> acquire_in_transaction(repo, work_request_id, terminal, finished_owner_id) end

    # A caller already holding a transaction must not wait behind its own writer.
    if repo.in_transaction?() do
      {:ok, acquire.()}
    else
      HTTPStateStore.with_ledger_writer(repo, fn -> repo.transaction(acquire, mode: :immediate) end)
    end
    |> case do
      {:ok, {:occupied, row}} -> {:error, {:owned_by_other_terminal, refusal(row)}}
      {:ok, {:error, reason}} -> {:error, reason}
      {:ok, {:ok, row, how}} -> notify_acquired({:ok, row, how})
      {:error, reason} -> {:error, reason}
    end
  rescue
    error in Exqlite.Error ->
      if error.statement == "BEGIN IMMEDIATE TRANSACTION" and busy?(error) do
        recover_busy_begin(repo, work_request_id, terminal, finished_owner_id, retry?)
      else
        reraise error, __STACKTRACE__
      end
  end

  # A refused BEGIN ran no acquisition code. The writer may commit the owner
  # before a fresh transaction can take the lock.
  defp recover_busy_begin(repo, work_request_id, terminal, finished_owner_id, retry?) do
    case committed_owner_after_busy_begin(repo, work_request_id) do
      %WorkedOn{id: id, terminal_key: key} = row when id != finished_owner_id and key != terminal.key ->
        {:error, {:owned_by_other_terminal, refusal(row)}}

      _owner when retry? ->
        # A shared-cache lock can bypass SQLite's busy timeout.
        Process.sleep(@acquisition_retry_delay_ms)
        acquire_with_lock(repo, work_request_id, terminal, finished_owner_id, false)

      _owner ->
        {:error, :database_busy}
    end
  end

  defp committed_owner_after_busy_begin(repo, work_request_id) do
    owner(repo, work_request_id)
  rescue
    error in Exqlite.Error ->
      if busy?(error), do: nil, else: reraise(error, __STACKTRACE__)
  end

  defp acquire_in_transaction(repo, work_request_id, terminal, finished_owner_id) do
    case repo.get(WorkRequest, work_request_id) do
      nil ->
        {:error, :not_found}

      %WorkRequest{archived_at: %DateTime{}} ->
        {:error, :work_request_archived}

      %WorkRequest{} = request ->
        case live_row(repo, @subject, work_request_id) do
          nil ->
            insert(repo, request, terminal)

          %WorkedOn{terminal_key: key} = row when key == terminal.key ->
            {:ok, refresh_role(repo, row, terminal), :held}

          %WorkedOn{id: ^finished_owner_id} = row ->
            finish(repo, row, "taken_over")
            insert(repo, request, terminal)

          %WorkedOn{} = row ->
            {:occupied, row}
        end
    end
  end

  defp insert(repo, %WorkRequest{id: work_request_id} = request, %Terminal{} = terminal) do
    now = DateTime.utc_now(:microsecond)

    row = %WorkedOn{
      id: Id.random("wo"),
      subject_kind: @subject,
      subject_id: work_request_id,
      terminal_key: terminal.key,
      display_address: terminal.display_address,
      role: terminal.role,
      domain: terminal.domain,
      state: "live",
      started_at: now
    }

    case repo.insert(Ecto.Changeset.unique_constraint(Ecto.Changeset.change(row), [:subject_kind, :subject_id], name: :sympp_worked_on_one_live_per_subject_index)) do
      {:ok, row} ->
        if request.vacated_owner_id, do: repo.update!(Ecto.Changeset.change(request, vacated_owner_id: nil))
        {:ok, row, :acquired}

      {:error, %Ecto.Changeset{}} ->
        case live_row(repo, @subject, work_request_id) do
          %WorkedOn{} = owner -> {:occupied, owner}
          nil -> {:error, :ownership_conflict}
        end
    end
  end

  # Labels can change while the same terminal keeps ownership.
  defp refresh_role(repo, %WorkedOn{} = row, %Terminal{} = terminal) do
    case Ecto.Changeset.change(row, role: terminal.role, domain: terminal.domain, display_address: terminal.display_address) do
      %Ecto.Changeset{changes: changes} when changes == %{} -> row
      changeset -> repo.update!(changeset)
    end
  end

  @doc "Operator Release: ends a WorkRequest's live ownership so another terminal can take it."
  @spec release(repo(), String.t()) ::
          {:ok, WorkedOn.t()} | {:error, :not_found | :not_owned | :database_busy | {:storage_failed, atom()}}
  def release(repo, work_request_id) when is_binary(work_request_id), do: release(repo, work_request_id, nil)

  @doc "Ends a WorkRequest's live ownership and records the chief who released it."
  @spec release_as_chief(repo(), String.t(), Terminal.t()) :: {:ok, WorkedOn.t()} | {:error, term()}
  def release_as_chief(repo, work_request_id, %Terminal{role: "chief"} = terminal) when is_binary(work_request_id),
    do: release(repo, work_request_id, terminal)

  defp release(repo, work_request_id, chief) do
    repo
    |> Repository.write(fn ->
      cond do
        is_nil(repo.get(WorkRequest, work_request_id)) -> {:error, :not_found}
        row = live_row(repo, @subject, work_request_id) -> finish_release(repo, row, chief)
        true -> {:error, :not_owned}
      end
    end)
    |> DashboardPubSub.broadcast_changed_on_success()
  end

  defp finish_release(repo, row, nil), do: {:ok, finish(repo, row, "released_by_operator")}

  defp finish_release(repo, row, chief) do
    with {:ok, _audit} <- OperatorAudit.append_chief_release(repo, row.subject_id, chief) do
      {:ok, finish(repo, row, "chief_ownership_released")}
    end
  end

  @doc "Ends every live row on a subject that has ended or been archived."
  @spec end_subject(repo(), String.t(), String.t()) :: :ok
  def end_subject(repo, subject_kind, subject_id) do
    query = from(row in WorkedOn, where: row.subject_kind == ^subject_kind and row.subject_id == ^subject_id)
    finish_all(repo, query, "subject_ended")
  end

  @doc "Removes the rows of deleted subjects."
  @spec delete_subjects(repo(), String.t(), [String.t()]) :: :ok
  def delete_subjects(_repo, _subject_kind, []), do: :ok

  def delete_subjects(repo, subject_kind, subject_ids) do
    subject_ids
    |> Enum.uniq()
    |> Enum.chunk_every(500)
    |> Enum.each(&repo.delete_all(from(worked_on in WorkedOn, where: worked_on.subject_kind == ^subject_kind and worked_on.subject_id in ^&1)))
  end

  @doc """
  The last bridge in a terminal detached cleanly (`ClientLeases` calls this
  only when no other bridge there holds a fresh lease). The terminal's rows end
  unless the factory's own herdr-core still sees it live.
  """
  @spec detached(repo(), String.t(), DateTime.t()) :: :ok | {:error, :database_busy}
  def detached(repo, terminal_key, detached_at) when is_binary(terminal_key) do
    with {core_id, address} <- Terminal.split_key(terminal_key),
         view when not is_tuple(view) <- HerdrCore.view(core_id, address, confirm: true) do
      rows = from(w in WorkedOn, where: w.terminal_key == ^terminal_key and w.started_at <= ^detached_at)
      finish_all(repo, rows, "terminal_finished")
    else
      _live_or_invalid -> :ok
    end
  rescue
    error in Exqlite.Error ->
      if busy?(error), do: {:error, :database_busy}, else: reraise(error, __STACKTRACE__)
  end

  @doc """
  Applies one fresh view of the factory's core (the `Observer` calls this):

    * a live worker terminal (labels `sympp.role=worker` and
      `sympp.work_package_id`) whose package is in `work_package_ids` starts
      working on that package, unless another live terminal already does; one
      first seen already finished is recorded as having worked on it;
    * a live row whose terminal is on this core and is finished or no longer
      listed ends (`terminal_finished`), if it started before `read_at`, when
      the snapshot was read: a terminal that started later can't be in it.

  Rows of terminals on other cores are left alone: their liveness is unknown.
  """
  @spec observe_core(repo(), String.t(), String.t() | nil, %{String.t() => map()}, [String.t()], DateTime.t()) :: :ok
  def observe_core(repo, core_id, core_name, terminals, work_package_ids, read_at) when is_binary(core_id) and is_map(terminals) do
    finished? = fn address -> not match?(%{"state" => "live"}, Map.get(terminals, address)) end

    ended =
      repo.all(from(worked_on in WorkedOn, where: worked_on.state == "live" and worked_on.started_at < ^read_at))
      |> Enum.filter(fn row -> match?({^core_id, _address}, Terminal.split_key(row.terminal_key)) and finished?.(elem(Terminal.split_key(row.terminal_key), 1)) end)
      |> Enum.map(& &1.id)

    if ended != [], do: finish_all(repo, from(worked_on in WorkedOn, where: worked_on.id in ^ended), "terminal_finished")

    wanted = MapSet.new(work_package_ids)

    for {address, %{"state" => state, "labels" => %{"sympp.role" => "worker", "sympp.work_package_id" => package_id}}} <- terminals,
        MapSet.member?(wanted, package_id) do
      start_worker(repo, package_id, state, %Terminal{
        key: Terminal.key(core_id, address),
        core_id: core_id,
        address: address,
        display_address: if(is_binary(core_name) and core_name != "", do: core_name <> "/" <> address, else: address),
        role: "worker"
      })
    end

    :ok
  end

  # A worker first seen already finished (it started and exited between two
  # reads) is recorded as finished, unless the package has worker rows already.
  defp start_worker(repo, package_id, "live", %Terminal{} = terminal) do
    if live_row(repo, "work_package", package_id), do: :ok, else: insert_worker(repo, package_id, terminal, "live")
  end

  defp start_worker(repo, package_id, _finished, %Terminal{} = terminal) do
    seen? = repo.exists?(from(row in WorkedOn, where: row.subject_kind == "work_package" and row.subject_id == ^package_id))
    if seen?, do: :ok, else: insert_worker(repo, package_id, terminal, "finished")
  end

  defp insert_worker(repo, package_id, %Terminal{} = terminal, state) do
    now = DateTime.utc_now(:microsecond)

    row = %WorkedOn{
      id: Id.random("wo"),
      subject_kind: "work_package",
      subject_id: package_id,
      terminal_key: terminal.key,
      display_address: terminal.display_address,
      role: "worker",
      state: state,
      started_at: now
    }

    row = if state == "finished", do: %{row | finish_reason: "terminal_finished", finished_at: now}, else: row

    changeset = Ecto.Changeset.unique_constraint(Ecto.Changeset.change(row), [:subject_kind, :subject_id], name: :sympp_worked_on_one_live_per_subject_index)

    case repo.insert(changeset) do
      {:ok, _row} -> DashboardPubSub.broadcast_changed()
      {:error, _conflict} -> :ok
    end
  end

  @doc """
  The latest worker row of each package (live first, else the most recently
  finished), by package id.
  """
  @spec workers(repo(), [String.t()]) :: %{String.t() => WorkedOn.t()}
  def workers(_repo, []), do: %{}

  def workers(repo, work_package_ids) when is_list(work_package_ids) do
    work_package_ids
    |> Enum.uniq()
    |> Enum.chunk_every(500)
    |> Enum.flat_map(fn ids ->
      repo.all(from(worked_on in WorkedOn, where: worked_on.subject_kind == "work_package" and worked_on.role == "worker" and worked_on.subject_id in ^ids))
    end)
    |> Enum.group_by(& &1.subject_id)
    |> Map.new(fn {id, rows} -> {id, Enum.max_by(rows, &{&1.state == "live", DateTime.to_unix(&1.started_at, :microsecond)})} end)
  end

  @doc "Live owners of WorkRequests, by WorkRequest id, as public payloads."
  @spec owners(repo(), [String.t()]) :: %{String.t() => owner()}
  def owners(_repo, []), do: %{}

  def owners(repo, work_request_ids) when is_list(work_request_ids) do
    work_request_ids
    |> Enum.uniq()
    |> Enum.chunk_every(500)
    |> Enum.flat_map(fn ids ->
      repo.all(from(worked_on in WorkedOn, where: worked_on.subject_kind == @subject and worked_on.state == "live" and worked_on.subject_id in ^ids))
    end)
    |> Map.new(&{&1.subject_id, public(&1)})
  end

  @doc "WorkRequests a terminal owns, most recent first."
  @spec owned_by(repo(), String.t()) :: [WorkedOn.t()]
  def owned_by(repo, terminal_key) when is_binary(terminal_key) do
    repo.all(
      from(worked_on in WorkedOn,
        where: worked_on.terminal_key == ^terminal_key and worked_on.state == "live" and worked_on.subject_kind == @subject,
        order_by: [desc: worked_on.started_at]
      )
    )
  end

  @doc "The live owner row of a WorkRequest, if any."
  @spec owner(repo(), String.t()) :: WorkedOn.t() | nil
  def owner(repo, work_request_id), do: live_row(repo, @subject, work_request_id)

  # A retry can arrive before the observer retires a finished terminal.
  @spec launch_owner(repo(), String.t()) :: WorkedOn.t() | nil
  def launch_owner(repo, work_request_id) do
    row = owner(repo, work_request_id)
    if row && finished_on_factory_core?(row), do: nil, else: row
  end

  @doc "Checks the current owner without acquiring or changing ownership."
  @spec require_owner(repo(), String.t(), Terminal.t()) ::
          :ok | {:error, :work_request_unowned | {:owned_by_other_terminal, owner()}}
  def require_owner(repo, work_request_id, %Terminal{key: key}) do
    case owner(repo, work_request_id) do
      %WorkedOn{terminal_key: ^key} -> :ok
      %WorkedOn{} = row -> {:error, {:owned_by_other_terminal, refusal(row)}}
      nil -> {:error, :work_request_unowned}
    end
  end

  @doc "A row as the board and MCP show it, with live / unknown / finished liveness."
  @spec public(WorkedOn.t()) :: owner()
  def public(%WorkedOn{} = row) do
    %{
      "address" => row.display_address,
      "role" => row.role,
      "domain" => row.domain,
      "liveness" => liveness(row),
      "since" => DateTime.to_iso8601(row.started_at)
    }
    |> Map.reject(fn {_key, value} -> is_nil(value) end)
  end

  @doc """
  `live` when the factory's core sees the terminal live or its bridge
  heartbeat is fresh; `finished` when the core reports it finished; otherwise
  `unknown`, which keeps the owner.
  """
  @spec liveness(WorkedOn.t()) :: String.t()
  def liveness(%WorkedOn{state: "finished"}), do: "finished"

  def liveness(%WorkedOn{terminal_key: key}) do
    case Terminal.split_key(key) do
      {core_id, address} ->
        Inputs.observe({:terminal_liveness, key}, fn -> core_liveness(HerdrCore.board_view(core_id, address), key) end)

      :error ->
        "unknown"
    end
  end

  defp core_liveness({:live, _record}, _key), do: "live"
  defp core_liveness(:finished, _key), do: "finished"
  defp core_liveness(_unseen_or_unknown, key), do: if(lease_live?(key), do: "live", else: "unknown")

  defp lease_live?(key) do
    if Inputs.active?() do
      deadlines = Inputs.memo(:lease_deadlines, &ClientLeases.dashboard_deadlines/0)
      now = System.monotonic_time(:millisecond)
      Map.get(deadlines, key, now) > now
    else
      ClientLeases.terminal_live?(key)
    end
  end

  defp refusal(%WorkedOn{} = row) do
    status =
      case Terminal.split_key(row.terminal_key) do
        {core_id, address} -> HerdrCore.status_state(core_id, address)
        :error -> "unknown"
      end

    %{
      "address" => row.display_address,
      "role" => row.role,
      "status_state" => status,
      "since" => DateTime.to_iso8601(row.started_at),
      "next_action" => "Ask #{row.display_address} to act or wait for it to finish. If the owner is stuck, ask a chief to call release_work_request."
    }
  end

  defp finished_on_factory_core?(%WorkedOn{terminal_key: key}) do
    case Terminal.split_key(key) do
      {core_id, address} -> HerdrCore.view(core_id, address, confirm: true) == :finished
      :error -> false
    end
  end

  defp live_row(repo, subject_kind, subject_id) do
    repo.one(
      from(worked_on in WorkedOn,
        where: worked_on.subject_kind == ^subject_kind and worked_on.subject_id == ^subject_id and worked_on.state == "live"
      )
    )
  end

  defp finish(repo, %WorkedOn{} = row, reason) do
    {:ok, row} = repo.update(Ecto.Changeset.change(row, state: "finished", finish_reason: reason, finished_at: DateTime.utc_now(:microsecond)))
    row
  end

  defp finish_all(repo, query, reason) do
    now = DateTime.utc_now(:microsecond)

    case repo.update_all(from(worked_on in query, where: worked_on.state == "live"), set: [state: "finished", finish_reason: reason, finished_at: now, updated_at: now]) do
      {0, _rows} -> :ok
      {_count, _rows} -> DashboardPubSub.broadcast_changed()
    end

    :ok
  end

  defp notify_acquired({:ok, _row, :acquired} = result) do
    DashboardPubSub.broadcast_changed()
    result
  end

  defp notify_acquired(result), do: result
end
