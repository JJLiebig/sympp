defmodule SymphonyElixir.SymphonyPlusPlus.Cards.Git do
  @moduledoc """
  A card terminal's GitHub repository, base branch and current branch, read
  with `git -C <cwd>` on the factory host, where the factory's herdr-core runs
  the terminals it lists.

  The repository (origin remote) and base branch (`origin/HEAD`) are cached
  per cwd for 5 minutes, including confirmed misses. The next sweep retries
  interrupted commands and timeouts. The current branch of a GitHub
  checkout is read on every call. Without `origin/HEAD` the base is
  `origin/main` or `origin/master` when that ref exists, else empty.
  """

  alias SymphonyElixir.SymphonyPlusPlus.GitHub.GhCliClient
  alias SymphonyElixir.SymphonyPlusPlus.RepoIdentity

  @cache_key {__MODULE__, :repositories}
  @timeout_ms 2_000
  @cache_ms 5 * 60_000

  @type t :: %{repository: String.t(), base_branch: String.t() | nil, branch: String.t() | nil}

  @spec read(String.t()) :: {:ok, t()} | :error
  def read(cwd) when is_binary(cwd) do
    with git when is_binary(git) <- System.find_executable("git"),
         {:ok, {repository, base}} <- repository(git, cwd) do
      {:ok, %{repository: repository, base_branch: base, branch: branch(git, cwd)}}
    else
      _unavailable -> :error
    end
  end

  defp repository(git, cwd) do
    cache = :persistent_term.get(@cache_key, %{})
    now = System.monotonic_time(:millisecond)

    case Map.fetch(cache, cwd) do
      {:ok, {entry, at}} when now - at < @cache_ms ->
        entry

      _missing_or_old ->
        entry = read_repository(git, cwd)
        if entry != :unavailable, do: :persistent_term.put(@cache_key, Map.put(cache, cwd, {entry, now}))
        entry
    end
  end

  defp read_repository(git, cwd) do
    with {:ok, origin} <- run(git, cwd, ["remote", "get-url", "origin"]),
         {:ok, {owner, name}} <- RepoIdentity.github_repository(origin),
         branch when branch != :unavailable <- base(git, cwd) do
      {:ok, {owner <> "/" <> name, branch}}
    else
      :unavailable -> :unavailable
      _not_github -> :error
    end
  end

  defp base(git, cwd) do
    case run(git, cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]) do
      {:ok, "origin/" <> base} when base != "" -> base
      :unavailable -> :unavailable
      _unset -> Enum.find_value(["main", "master"], &remote_branch(git, cwd, &1))
    end
  end

  defp remote_branch(git, cwd, name) do
    case run(git, cwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/" <> name]) do
      {:ok, _sha} -> name
      :unavailable -> :unavailable
      :error -> nil
    end
  end

  # A detached HEAD has no branch.
  defp branch(git, cwd) do
    case run(git, cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]) do
      {:ok, branch} when branch != "" -> branch
      _detached -> nil
    end
  end

  defp run(git, cwd, args) do
    case GhCliClient.system_cmd(git, ["-C", cwd | args], timeout: @timeout_ms) do
      {:ok, output} -> {:ok, String.trim(output)}
      # Git exits 128 outside a checkout. A signal reports 128 plus the signal number.
      {:error, {status, _output}} when is_integer(status) and status <= 128 -> :error
      {:error, _unavailable} -> :unavailable
    end
  end
end
