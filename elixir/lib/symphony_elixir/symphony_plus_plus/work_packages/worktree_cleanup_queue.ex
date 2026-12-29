defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeCleanupQueue do
  @moduledoc false

  use GenServer

  require Logger

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.HerdrCore
  alias SymphonyElixir.SymphonyPlusPlus.MCP.Repository, as: MCPRepository
  alias SymphonyElixir.SymphonyPlusPlus.OfflineSandbox
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageActivity
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeLifecycle

  @base_backoff_ms 1_000
  @idle_poll_ms 60_000
  @max_backoff_ms 60_000
  @stop_grace_seconds 300

  defmodule Entry do
    @moduledoc false

    use Ecto.Schema

    @primary_key {:worktree_path, :string, autogenerate: false}

    schema "sympp_worktree_cleanup_queue" do
      field(:work_package_id, :string)
      field(:target_repo_root, :string)
      field(:cleanup_proof, :string)
      field(:attempts, :integer, default: 0)
      field(:next_attempt_at, :utc_datetime_usec)
      field(:first_stop_failed_at, :utc_datetime_usec)
      field(:last_error, :string)

      timestamps(type: :utc_datetime_usec)
    end
  end

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts) do
    name = Keyword.get(opts, :name, __MODULE__)
    GenServer.start_link(__MODULE__, opts, if(name, do: [name: name], else: []))
  end

  # Old worktrees without a recorded checkout root may need Git to prove
  # ownership. Keep their deferred transaction and do not queue behind Git.
  # Current checkouts record the path and root together.
  @spec write_with_cleanup(module(), {:work_request_id | :id, String.t()}, (-> {:ok, value} | {:error, term()})) ::
          {:ok, value} | {:error, term()}
        when value: term()
  def write_with_cleanup(repo, {key, id}, fun) do
    if not repo.in_transaction?() and legacy_checkout?(repo, key, id),
      do: repo.transact(fun, mode: :deferred),
      else: MCPRepository.write(repo, fun)
  end

  defp legacy_checkout?(repo, key, id) do
    repo.exists?(
      from(package in WorkPackage,
        where: field(package, ^key) == ^id,
        where: not is_nil(package.worktree_path) and is_nil(package.worktree_target_repo_root)
      )
    )
  end

  # Completion writes deliveries before terminal cleanup. Resolve every legacy
  # checkout first so no Git lookup runs while holding SQLite's writer. Keep
  # the backfill in the caller's transaction with the deliveries and audit.
  @spec record_legacy_roots(module(), [WorkPackage.t()]) :: {:ok, [WorkPackage.t()]} | {:error, term()}
  def record_legacy_roots(repo, packages) do
    legacy = Enum.filter(packages, &(is_binary(&1.worktree_path) and is_nil(&1.worktree_target_repo_root)))

    if legacy == [] or OfflineSandbox.enabled?() do
      {:ok, packages}
    else
      case deletion_obligations(legacy, []) do
        {:ok, obligations} -> record_roots(repo, packages, obligations)
        {:error, _reason} -> {:error, :worktree_cleanup_failed}
      end
    end
  end

  defp record_roots(repo, packages, obligations) do
    originals = Map.new(packages, &{&1.id, &1})

    result =
      Enum.reduce_while(obligations, {:ok, originals}, fn obligation, {:ok, updated} ->
        package = Map.fetch!(originals, obligation.work_package_id)
        attrs = %{worktree_target_repo_root: obligation.target_repo_root, worktree_cleanup_proof: nil}

        case Repository.record_prepared_worktree(repo, package, attrs) do
          {:ok, saved} -> {:cont, {:ok, Map.put(updated, saved.id, saved)}}
          {:error, _reason} = error -> {:halt, error}
        end
      end)

    with {:ok, updated} <- result, do: {:ok, Enum.map(packages, &Map.fetch!(updated, &1.id))}
  end

  @spec enqueue_terminal(module(), WorkPackage.t() | [WorkPackage.t()], keyword()) :: :ok | {:error, term()}
  def enqueue_terminal(repo, work_packages, opts \\ []) do
    cond do
      is_list(work_packages) ->
        enqueue_each(work_packages, &enqueue_terminal(repo, &1, opts))

      work_packages.status == "ended" ->
        case enqueue(repo, work_packages, opts) do
          :ignored -> :ok
          result -> result
        end

      true ->
        :ok
    end
  end

  @spec enqueue_for_deletion(module(), [WorkPackage.t()], keyword()) :: :ok | {:error, term()}
  def enqueue_for_deletion(repo, work_packages, opts \\ []) when is_list(work_packages) do
    with false <- OfflineSandbox.enabled?(),
         {:ok, obligations} <- deletion_obligations(work_packages, opts) do
      enqueue_obligations(repo, obligations, opts)
    else
      true -> :ok
      error -> error
    end
  rescue
    error in Exqlite.Error -> {:error, error}
  end

  # Older packages can need a Git lookup. Resolve every target before the
  # first insert takes the write lock in the caller's deferred transaction.
  defp deletion_obligations(work_packages, opts) do
    work_packages
    |> Enum.reject(&is_nil(&1.worktree_path))
    |> Enum.reduce_while({:ok, []}, fn package, {:ok, obligations} ->
      case WorktreeLifecycle.cleanup_obligation(package, opts) do
        {:ok, attrs} -> {:cont, {:ok, [attrs | obligations]}}
        {:error, :unsafe_worktree_path} -> {:cont, {:ok, obligations}}
        {:error, _reason} = error -> {:halt, error}
      end
    end)
  end

  defp enqueue_each(work_packages, enqueue) do
    Enum.reduce_while(work_packages, :ok, fn work_package, :ok ->
      case enqueue.(work_package) do
        :ok -> {:cont, :ok}
        {:error, reason} -> {:halt, {:error, reason}}
      end
    end)
  end

  @spec wake(GenServer.server()) :: :ok
  def wake(server \\ __MODULE__) do
    if GenServer.whereis(server), do: GenServer.cast(server, :wake)
    :ok
  end

  @doc "Start the cleanup deadline only after a stop against a confirmed worker fails."
  @spec record_failed_stop(module(), String.t()) :: :ok
  def record_failed_stop(repo, id) do
    checkout =
      from(package in WorkPackage,
        where: package.id == ^id and package.status == "ended" and not is_nil(package.launch_machine),
        select: package.worktree_path
      )

    now = DateTime.utc_now(:microsecond)

    repo.update_all(
      from(entry in Entry,
        where: entry.work_package_id == ^id and is_nil(entry.first_stop_failed_at),
        where: entry.worktree_path in subquery(checkout)
      ),
      set: [first_stop_failed_at: now, updated_at: now]
    )

    :ok
  end

  @doc false
  @spec reconcile(module(), keyword()) :: :ok | {:error, term()}
  def reconcile(repo, opts \\ []) do
    if OfflineSandbox.enabled?(), do: :ok, else: reconcile_online(repo, opts)
  end

  defp reconcile_online(repo, opts) do
    now = now(opts)
    cutoff = DateTime.add(now, -@stop_grace_seconds, :second)

    due =
      repo.all(
        from(entry in Entry,
          left_join: package in WorkPackage,
          on:
            package.id == entry.work_package_id and package.worktree_path == entry.worktree_path and
              package.status == "ended" and not is_nil(package.launch_machine) and
              (is_nil(entry.first_stop_failed_at) or entry.first_stop_failed_at > ^cutoff),
          where: is_nil(entry.next_attempt_at) or entry.next_attempt_at <= ^now,
          order_by: [asc: entry.inserted_at, asc: entry.worktree_path],
          select: {entry, package.id}
        )
      )

    # Expiry skips only Herdr. Recheck attachment and agent activity before removal.
    live =
      if Enum.any?(due, fn {_, id} -> not is_nil(id) end) do
        for {_, record} <- HerdrCore.closeout_terminals(),
            id = HerdrCore.live_worker_package_id(record),
            into: MapSet.new(),
            do: id
      else
        MapSet.new()
      end

    Enum.each(due, fn {entry, id} -> reconcile_entry(repo, entry, opts, MapSet.member?(live, id)) end)

    :ok
  rescue
    error in Exqlite.Error -> {:error, error}
  end

  @impl true
  def init(opts) do
    state = %{
      repo: Keyword.fetch!(opts, :repo),
      cleanup_opts: Keyword.get(opts, :cleanup_opts, []),
      base_backoff_ms: Keyword.get(opts, :base_backoff_ms, @base_backoff_ms),
      idle_poll_ms: Keyword.get(opts, :idle_poll_ms, @idle_poll_ms),
      max_backoff_ms: Keyword.get(opts, :max_backoff_ms, @max_backoff_ms),
      timer: nil
    }

    {:ok, state, {:continue, :startup}}
  end

  @impl true
  def handle_continue(:startup, state) do
    case MCPRepository.ensure_migrated(state.repo) do
      :ok ->
        {:noreply, run_and_schedule(state)}

      {:error, reason} ->
        Logger.warning("Worktree cleanup queue startup failed: #{inspect(reason)}")
        {:noreply, schedule(state, state.base_backoff_ms)}
    end
  end

  @impl true
  def handle_cast(:wake, state), do: {:noreply, run_and_schedule(cancel_timer(state))}

  @impl true
  def handle_info(:reconcile, state), do: {:noreply, run_and_schedule(%{state | timer: nil})}

  defp enqueue(_repo, %WorkPackage{worktree_path: nil}, _opts), do: :ok

  defp enqueue(repo, %WorkPackage{} = work_package, opts) do
    if OfflineSandbox.enabled?(), do: :ok, else: enqueue_online(repo, work_package, opts)
  end

  defp enqueue_online(repo, work_package, opts) do
    case WorktreeLifecycle.cleanup_obligation(work_package, opts) do
      {:ok, attrs} ->
        enqueue_obligations(repo, [attrs], opts)

      {:error, :unsafe_worktree_path} ->
        :ignored

      {:error, reason} ->
        {:error, reason}
    end
  rescue
    error in Exqlite.Error -> {:error, error}
  end

  defp enqueue_obligations(_repo, [], _opts), do: :ok

  defp enqueue_obligations(repo, obligations, opts) do
    now = DateTime.utc_now(:microsecond)

    Enum.each(Enum.reverse(obligations), fn attrs ->
      repo.insert_all(
        Entry,
        [Map.merge(attrs, %{attempts: 0, inserted_at: now, updated_at: now})],
        on_conflict: :nothing,
        conflict_target: [:worktree_path]
      )
    end)

    wake(Keyword.get(opts, :reconciler, __MODULE__))
  end

  defp run_and_schedule(state) do
    opts =
      state.cleanup_opts ++
        [base_backoff_ms: state.base_backoff_ms, max_backoff_ms: state.max_backoff_ms]

    case reconcile(state.repo, opts) do
      :ok ->
        schedule_next(state)

      {:error, reason} ->
        Logger.warning("Worktree cleanup reconciliation failed: #{Exception.message(reason)}")
        schedule(state, state.base_backoff_ms)
    end
  end

  defp reconcile_entry(repo, %Entry{} = entry, opts, live_worker?) do
    result =
      case Repository.get(repo, entry.work_package_id) do
        {:ok, %WorkPackage{worktree_path: path} = work_package} when path == entry.worktree_path ->
          if cleanup_deferred?(repo, work_package, live_worker?),
            do: {:error, :active_runtime},
            else: WorktreeLifecycle.cleanup(repo, work_package.id, opts)

        {:ok, %WorkPackage{}} ->
          WorktreeLifecycle.cleanup_obligation(repo, entry, opts)

        {:error, :not_found} ->
          WorktreeLifecycle.cleanup_obligation(repo, entry, opts)

        {:error, reason} ->
          {:error, reason}
      end

    case result do
      {:ok, _cleanup} -> repo.delete_all(from(queued in Entry, where: queued.worktree_path == ^entry.worktree_path))
      {:error, reason} -> postpone(repo, entry, reason, opts, live_worker?)
    end
  end

  defp cleanup_deferred?(_repo, %WorkPackage{status: "ended", launch_machine: machine}, true) when not is_nil(machine), do: true

  defp cleanup_deferred?(repo, %WorkPackage{} = work_package, _live_worker?) do
    context = WorkPackageActivity.context(repo, work_package.id)
    worker_status = get_in(context, [:worker_signal, :status])
    runtime_active? = get_in(context, [:runtime_state, :active?]) == true
    worker_status == "active" or runtime_active?
  end

  defp now(opts), do: Keyword.get_lazy(opts, :now, fn -> DateTime.utc_now(:microsecond) end)

  defp postpone(repo, entry, reason, opts, live_worker?) do
    now = now(opts)
    attempts = entry.attempts + 1
    base = Keyword.get(opts, :base_backoff_ms, @base_backoff_ms)
    maximum = Keyword.get(opts, :max_backoff_ms, @max_backoff_ms)
    retry_at = DateTime.add(now, min(base * attempts, maximum), :millisecond)

    next_attempt_at =
      if live_worker? && entry.first_stop_failed_at do
        Enum.min([retry_at, DateTime.add(entry.first_stop_failed_at, @stop_grace_seconds, :second)], DateTime)
      else
        retry_at
      end

    repo.update_all(
      from(queued in Entry, where: queued.worktree_path == ^entry.worktree_path),
      set: [
        attempts: attempts,
        next_attempt_at: next_attempt_at,
        last_error: sanitize_error(reason),
        updated_at: now
      ]
    )
  end

  defp schedule_next(state) do
    case state.repo.one(from(entry in Entry, select: min(entry.next_attempt_at))) do
      nil -> schedule(state, state.idle_poll_ms)
      next_attempt_at -> schedule(state, max(DateTime.diff(next_attempt_at, DateTime.utc_now(), :millisecond), 0))
    end
  rescue
    _error in Exqlite.Error -> schedule(state, state.base_backoff_ms)
  end

  defp schedule(state, delay_ms) do
    %{state | timer: Process.send_after(self(), :reconcile, delay_ms)}
  end

  defp cancel_timer(%{timer: nil} = state), do: state

  defp cancel_timer(%{timer: timer} = state) do
    Process.cancel_timer(timer)
    %{state | timer: nil}
  end

  defp sanitize_error(reason) do
    reason
    |> inspect()
    |> Redactor.redact_text()
    |> String.slice(0, 1_000)
  end
end
