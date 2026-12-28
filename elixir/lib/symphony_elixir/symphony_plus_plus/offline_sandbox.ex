defmodule SymphonyElixir.SymphonyPlusPlus.OfflineSandbox do
  @moduledoc false

  alias Exqlite.Sqlite3
  alias SymphonyElixir.SymphonyPlusPlus.Repo

  @spec enabled?() :: boolean()
  def enabled?, do: System.get_env("SYMPP_OFFLINE_SANDBOX") == "1"

  @spec require_online() :: :ok | {:error, :offline_sandbox}
  def require_online, do: if(enabled?(), do: {:error, :offline_sandbox}, else: :ok)

  @spec verify!(String.t() | nil) :: :ok
  def verify!(database) do
    marked? = marked?(database)

    cond do
      marked? and not enabled?() ->
        raise "This ledger is an offline snapshot. Start it with the installed sympp-offline.ps1 -Action View."

      enabled?() and not marked? ->
        raise "Offline mode requires a marked snapshot. Run the installed sympp-offline.ps1 -Action Snapshot first."

      true ->
        :ok
    end
  end

  defp marked?(nil), do: false

  defp marked?(database) do
    path = probe_path(database)

    case Sqlite3.open(path, mode: :readonly) do
      {:ok, connection} -> check_marker(connection)
      {:error, :database_open_failed} -> check_missing_file(path)
    end
  end

  # SQLite can resolve missing/.. even through a symlink. Keep the URI intact
  # for SQLite to resolve, dropping disk options such as mode=rwc that conflict
  # with read-only access. Named memory databases need their mode=memory.
  defp probe_path("file:" <> _ = uri) do
    [address | _] = String.split(uri, "#", parts: 2)
    if Repo.memory_database?(address), do: address, else: hd(String.split(address, "?", parts: 2))
  end

  defp probe_path(path), do: path

  defp check_missing_file(path) do
    if Repo.memory_database?(path), do: raise("Cannot verify offline snapshot protection: memory database could not be opened")

    case File.stat(Repo.sqlite_file_uri_path(path) || path) do
      {:error, :enoent} -> false
      _ -> raise "Cannot verify offline snapshot protection: database could not be opened"
    end
  end

  defp check_marker(connection) do
    {:ok, statement} =
      Sqlite3.prepare(connection, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sympp_offline_sandbox'")

    try do
      case Sqlite3.step(connection, statement) do
        {:row, [1]} -> true
        :done -> false
        {:error, reason} -> raise "Cannot verify offline snapshot protection: #{inspect(reason)}"
      end
    after
      Sqlite3.release(connection, statement)
    end
  after
    Sqlite3.close(connection)
  end
end
