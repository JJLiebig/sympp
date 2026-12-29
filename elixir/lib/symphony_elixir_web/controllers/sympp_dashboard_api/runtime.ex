defmodule SymphonyElixirWeb.SymppDashboardApi.Runtime do
  @moduledoc false

  alias SymphonyElixir.PathSafety
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.Repo.MigrationFileLock
  alias SymphonyElixir.SymphonyPlusPlus.Repo.Migrations
  alias SymphonyElixirWeb.Endpoint

  @spec dashboard_ledger_database(module()) :: term()
  def dashboard_ledger_database(repo) do
    Repo.operator_database_path(repo)
  end

  defp explicit_database_configured? do
    Application.get_env(:symphony_elixir, :sympp_repo_database) != nil or configured_repo_database_configured?()
  end

  defp configured_repo_database_configured? do
    :symphony_elixir
    |> Application.get_env(Repo, [])
    |> Keyword.get(:database)
    |> configured_database_value?()
  end

  defp configured_database_value?(database_path) when is_binary(database_path), do: String.trim(database_path) != ""
  defp configured_database_value?(nil), do: false
  defp configured_database_value?(_database_path), do: true

  defp normalize_exqlite_error(error) do
    message = Exception.message(error)

    if message |> String.downcase() |> busy_message?() do
      {:error, :database_busy}
    else
      {:error, {:storage_failed, message}}
    end
  end

  defp busy_message?(message) do
    String.contains?(message, "busy") or String.contains?(message, "locked")
  end

  @spec with_dashboard_repo((module() -> term()), keyword()) :: term()
  def with_dashboard_repo(fun, opts \\ []) when is_function(fun, 1) and is_list(opts) do
    with_dashboard_repo_and_path(fn repo, _database -> fun.(repo) end, opts)
  end

  # A migration can outlast a change in the default directory. Keep the
  # session bound to the path selected when this request opened the repo.
  @spec with_dashboard_repo_and_path((module(), term() -> term()), keyword()) :: term()
  def with_dashboard_repo_and_path(fun, opts \\ []) when is_function(fun, 2) and is_list(opts) do
    migrate? = Keyword.get(opts, :migrate?, true)

    case configured_repo() do
      Repo -> with_configured_sympp_repo(fun, migrate?)
      repo when is_atom(repo) and not is_nil(repo) -> with_custom_repo(repo, &fun.(&1, nil), migrate?)
      nil -> with_dynamic_dashboard_repo(fun, migrate?)
    end
  end

  defp configured_repo do
    :symphony_elixir
    |> Application.get_env(Endpoint, [])
    |> Keyword.get(:sympp_repo)
    |> Kernel.||(Endpoint.config(:sympp_repo))
  end

  defp prepare_database_path do
    {:ok, Repo.database_path()}
  rescue
    error in File.Error -> {:error, {:storage_failed, error.reason}}
  end

  defp with_configured_sympp_repo(fun, migrate?) do
    with {:ok, database_path} <- prepare_database_path(),
         {:ok, pid, owner} <- configured_sympp_repo(database_path) do
      with_optional_migrated_repo(
        migrate?,
        pid,
        owner,
        database_path,
        fn -> ensure_configured_repo_migrated(pid, owner, database_path) end,
        fn -> call_configured_repo(pid, owner, &fun.(&1, database_path)) end
      )
    end
  end

  defp configured_sympp_repo(database_path) do
    case Process.whereis(Repo) do
      pid when is_pid(pid) -> local_configured_repo(pid, database_path)
      nil -> global_or_started_configured_repo(database_path)
    end
  end

  defp local_configured_repo(pid, database_path) do
    if not explicit_database_configured?() or repo_matches_database?(pid, database_path) do
      {:ok, pid, :local}
    else
      global_or_started_configured_repo(database_path)
    end
  end

  defp global_or_started_configured_repo(database_path) do
    case :global.whereis_name(Repo.process_key(database_path)) do
      pid when is_pid(pid) -> {:ok, pid, :dynamic}
      :undefined -> start_linked_repo(database_path)
    end
  end

  defp ensure_configured_repo_migrated(pid, :local, database_path) do
    ensure_repo_migrated(Repo, pid, local_repo_database_path(database_path))
  end

  defp ensure_configured_repo_migrated(pid, _owner, database_path), do: ensure_repo_migrated(Repo, pid, database_path)

  defp local_repo_database_path(fallback) do
    Repo.config()
    |> Keyword.get(:database)
    |> Kernel.||(fallback)
  end

  defp repo_matches_database?(pid, database_path) do
    original_repo = Repo.put_dynamic_repo(pid)

    try do
      case Repo.query("PRAGMA database_list", []) do
        {:ok, %{rows: rows}} ->
          database_rows_match?(rows, database_path)

        {:error, _reason} ->
          false
      end
    rescue
      _error in Exqlite.Error -> false
    after
      Repo.put_dynamic_repo(original_repo)
    end
  end

  defp call_configured_repo(pid, :dynamic, fun), do: call_dynamic_repo(pid, fun)
  defp call_configured_repo(pid, {:direct, _direct_pid}, fun), do: call_dynamic_repo(pid, fun)
  defp call_configured_repo(_pid, _owner, fun), do: fun.(Repo)

  defp call_dynamic_repo(pid, fun) do
    original_repo = Repo.put_dynamic_repo(pid)

    try do
      fun.(Repo)
    after
      Repo.put_dynamic_repo(original_repo)
    end
  end

  defp with_dynamic_dashboard_repo(fun, migrate?) do
    case Process.whereis(Repo) do
      pid when is_pid(pid) ->
        if explicit_database_configured?() do
          with_started_dynamic_dashboard_repo(fun, migrate?)
        else
          with_running_dynamic_dashboard_repo(pid, fun, migrate?)
        end

      nil ->
        with_started_dynamic_dashboard_repo(fun, migrate?)
    end
  end

  defp with_started_dynamic_dashboard_repo(fun, migrate?) do
    with {:ok, database_path} <- prepare_database_path(),
         {:ok, pid, owner} <- ensure_repo_started(database_path) do
      with_optional_migrated_repo(
        migrate?,
        pid,
        owner,
        database_path,
        fn -> ensure_repo_migrated(Repo, pid, database_path) end,
        fn -> call_dynamic_repo(pid, &fun.(&1, database_path)) end
      )
    end
  end

  defp with_running_dynamic_dashboard_repo(pid, fun, migrate?) do
    database_path = local_repo_database_path(Repo.database_path())

    with_optional_migrated_repo(
      migrate?,
      pid,
      :local,
      database_path,
      fn -> ensure_repo_migrated(Repo, pid, database_path) end,
      fn -> call_dynamic_repo(pid, &fun.(&1, database_path)) end
    )
  end

  defp ensure_repo_started(database_path) do
    local = Process.whereis(Repo)

    # The packaged listener opens after its ledger pool starts. Reuse that
    # pool so concurrent first reads cannot race a second pool's registration.
    if is_pid(local) and repo_matches_database?(local, database_path) do
      {:ok, local, :local}
    else
      case :global.whereis_name(Repo.process_key(database_path)) do
        pid when is_pid(pid) -> {:ok, pid, :shared}
        :undefined -> start_repo(database_path)
      end
    end
  end

  defp start_repo(database_path) do
    child_spec =
      Supervisor.child_spec(
        {Repo, Repo.child_options(database: database_path, name: Repo.process_name(database_path))},
        id: Repo.child_id(database_path)
      )

    case Process.whereis(SymphonyElixir.Supervisor) do
      pid when is_pid(pid) -> start_supervised_repo(child_spec)
      nil -> start_linked_repo(database_path)
    end
  end

  defp start_supervised_repo(child_spec) do
    case Supervisor.start_child(SymphonyElixir.Supervisor, child_spec) do
      {:ok, pid} -> {:ok, pid, :shared}
      {:ok, pid, _info} -> {:ok, pid, :shared}
      {:error, {:already_started, pid}} -> {:ok, pid, :shared}
      {:error, reason} -> {:error, {:repo_start_failed, reason}}
    end
  end

  defp start_linked_repo(database_path) do
    options = Repo.child_options(database: database_path, name: nil)

    case Repo.start_link(options) do
      {:ok, pid} -> unlink_started_repo(pid, {:direct, pid})
      {:error, {:already_started, pid}} -> {:ok, pid, :shared}
      {:error, reason} -> {:error, {:repo_start_failed, reason}}
    end
  end

  defp unlink_started_repo(pid, owner) do
    Process.unlink(pid)
    {:ok, pid, owner}
  end

  defp stop_owned_repo(_pid, {:direct, direct_pid}, _database_path), do: stop_direct_repo(direct_pid)

  defp stop_owned_repo(_pid, _owner, _database_path), do: :ok

  defp stop_direct_repo(pid) when is_pid(pid) do
    ref = Process.monitor(pid)
    Process.exit(pid, :shutdown)

    receive do
      {:DOWN, ^ref, :process, ^pid, _reason} -> :ok
    after
      1_000 ->
        Process.demonitor(ref, [:flush])
        :ok
    end
  end

  defp with_custom_repo(repo, fun, migrate?) do
    if ecto_repo?(repo) do
      with_ecto_custom_repo(repo, fun, migrate?)
    else
      fun.(repo)
    end
  end

  defp with_ecto_custom_repo(repo, fun, migrate?) do
    :global.trans({{__MODULE__, :custom_repo}, repo}, fn ->
      with_ecto_custom_repo_locked(repo, fun, migrate?)
    end)
  end

  defp with_ecto_custom_repo_locked(repo, fun, migrate?) do
    database_path = custom_repo_database_path(repo)

    with {:ok, pid, owner} <- ensure_custom_repo_started(repo, database_path) do
      with_optional_migrated_repo(
        migrate?,
        pid,
        owner,
        database_path,
        fn -> ensure_repo_migrated(repo, pid, database_path) end,
        fn -> fun.(repo) end
      )
    end
  end

  defp with_optional_migrated_repo(true, pid, owner, database_path, migrate_fun, call_fun) do
    with_migrated_repo(pid, owner, database_path, migrate_fun, call_fun)
  end

  defp with_optional_migrated_repo(false, pid, owner, database_path, _migrate_fun, call_fun) do
    call_unmigrated_repo(pid, owner, database_path, call_fun)
  end

  defp call_unmigrated_repo(pid, owner, database_path, call_fun) do
    call_fun.()
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
  after
    stop_owned_repo(pid, owner, database_path)
  end

  defp ecto_repo?(repo) do
    Code.ensure_loaded?(repo) and function_exported?(repo, :__adapter__, 0) and function_exported?(repo, :start_link, 1)
  end

  defp custom_repo_database_path(repo) do
    repo.config()
    |> Keyword.get(:database)
    |> normalize_custom_repo_database_config()
    |> Kernel.||(Repo.database_path())
  end

  defp normalize_custom_repo_database_config(database_path) when is_binary(database_path) do
    if String.trim(database_path) == "", do: nil, else: database_path
  end

  defp normalize_custom_repo_database_config(database_path), do: database_path

  defp ensure_custom_repo_started(repo, database_path) do
    case Process.whereis(repo) do
      pid when is_pid(pid) -> reuse_custom_repo(repo, pid, database_path)
      nil -> start_custom_repo(repo, database_path)
    end
  end

  defp reuse_custom_repo(repo, pid, database_path) do
    if custom_repo_matches_database?(repo, database_path) do
      {:ok, pid, :local}
    else
      {:error, {:storage_failed, :database_mismatch}}
    end
  end

  defp custom_repo_matches_database?(repo, database_path) do
    case repo.query("PRAGMA database_list", []) do
      {:ok, %{rows: rows}} ->
        database_rows_match?(rows, database_path)

      {:error, _reason} ->
        false
    end
  rescue
    _error in Exqlite.Error -> false
  end

  defp database_rows_match?(rows, database_path) do
    Enum.any?(rows, fn
      [_seq, "main", path] when path in [nil, ""] -> Repo.memory_database?(database_path)
      [_seq, "main", path] when is_binary(path) and path != "" -> database_row_path_matches?(path, database_path)
      _row -> false
    end)
  end

  defp database_row_path_matches?(path, database_path) do
    requested = Repo.sqlite_file_uri_path(database_path) || database_path
    Repo.same_database_path?(path, requested) or same_resolved_database?(path, requested)
  end

  # SQLite can report the real file path when the configured path is a symlink.
  defp same_resolved_database?(path, requested) do
    with true <- is_binary(requested) and File.regular?(requested) and File.regular?(path),
         {:ok, actual} <- PathSafety.canonicalize(path),
         {:ok, expected} <- PathSafety.canonicalize(requested) do
      Repo.same_database_path?(actual, expected)
    else
      _unresolved -> false
    end
  end

  defp start_custom_repo(repo, database_path) do
    case repo.start_link(database: database_path, name: repo) do
      {:ok, pid} -> unlink_started_repo(pid, {:direct, pid})
      {:error, {:already_started, pid}} -> {:ok, pid, :local}
      {:error, reason} -> {:error, {:repo_start_failed, reason}}
    end
  end

  defp with_migrated_repo(pid, owner, database_path, migrate_fun, call_fun) do
    case migrate_fun.() do
      :ok ->
        try do
          call_fun.()
        after
          stop_owned_repo(pid, owner, database_path)
        end

      {:error, _reason} = error ->
        stop_owned_repo(pid, owner, database_path)
        error
    end
  end

  defp ensure_repo_migrated(repo, pid, database_path) when is_atom(repo) and is_pid(pid) do
    if migrated_schema?(repo, pid) do
      :ok
    else
      migrate_with_lock(repo, pid, database_path)
    end
  end

  defp migrate_with_lock(repo, pid, database_path) do
    MigrationFileLock.run(database_path, fn ->
      migrate_if_needed(repo, pid)
    end)
  end

  defp migrate_if_needed(repo, pid) do
    if migrated_schema?(repo, pid) do
      :ok
    else
      migrate_repo(repo, pid)
    end
  end

  defp migrate_repo(Repo, pid) do
    migration_opts = [all: true, dynamic_repo: pid, log: false]

    Ecto.Migrator.run(Repo, Migrations.all(), :up, migration_opts)

    :ok
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
    error -> {:error, {:migration_failed, error}}
  end

  defp migrate_repo(repo, _pid) do
    Ecto.Migrator.run(repo, Migrations.all(), :up, all: true, log: false)

    :ok
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
    error -> {:error, {:migration_failed, error}}
  end

  defp migrated_schema?(Repo, pid) when is_pid(pid) do
    original_repo = Repo.put_dynamic_repo(pid)

    try do
      repo_schema_migrated?(Repo)
    rescue
      _error in Exqlite.Error -> false
    after
      Repo.put_dynamic_repo(original_repo)
    end
  end

  defp migrated_schema?(repo, _pid), do: repo_schema_migrated?(repo)

  defp repo_schema_migrated?(repo) do
    expected_versions = migration_versions()

    case repo.query("SELECT version FROM schema_migrations", []) do
      {:ok, %{rows: rows}} ->
        migrated_versions =
          rows
          |> Enum.map(fn [version] -> to_string(version) end)
          |> MapSet.new()

        expected_versions != [] and MapSet.subset?(MapSet.new(expected_versions), migrated_versions)

      {:error, _reason} ->
        false
    end
  rescue
    _error in Exqlite.Error -> false
  end

  defp migration_versions do
    Migrations.version_strings()
  end
end
