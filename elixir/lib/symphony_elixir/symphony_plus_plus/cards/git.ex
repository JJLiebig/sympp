defmodule SymphonyElixir.SymphonyPlusPlus.Cards.Git do
  @moduledoc """
  A card terminal's GitHub repository, base branch and current branch, read
  with Git in the terminal's cwd on the factory host, where its herdr-core runs
  the terminals it lists.

  The repository (origin remote) and base branch (`origin/HEAD`) are cached
  per cwd for 5 minutes, including misses. The current branch of a GitHub
  checkout is read on every call. Without `origin/HEAD` the base is
  `origin/main` or `origin/master` when that ref exists, else empty.
  """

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
        case read_repository(git, cwd) do
          :unavailable ->
            :error

          entry ->
            :persistent_term.put(@cache_key, Map.put(cache, cwd, {entry, now}))
            entry
        end
    end
  end

  defp read_repository(git, cwd) do
    with {:ok, origin} <- run(git, cwd, ["remote", "get-url", "origin"]),
         {:ok, {owner, name}} <- RepoIdentity.github_repository(origin) do
      {:ok, {owner <> "/" <> name, base(git, cwd)}}
    else
      :unavailable -> :unavailable
      _not_github -> :error
    end
  end

  defp base(git, cwd) do
    case run(git, cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]) do
      {:ok, "origin/" <> base} when base != "" -> base
      _unset -> Enum.find(["main", "master"], &remote_branch?(git, cwd, &1))
    end
  end

  defp remote_branch?(git, cwd, name), do: match?({:ok, _sha}, run(git, cwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/" <> name]))

  # A detached HEAD has no branch.
  defp branch(git, cwd) do
    case run(git, cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]) do
      {:ok, branch} when branch != "" -> branch
      _detached -> nil
    end
  end

  defp run(git, cwd, args) do
    task = Task.async(fn -> quiet_git(git, cwd, args) end)

    case Task.yield(task, @timeout_ms) || Task.shutdown(task, :brutal_kill) do
      {:ok, {output, 0}} -> {:ok, String.trim(output)}
      {:ok, {_output, status}} when status not in [126, 127] -> :error
      _unavailable -> :unavailable
    end
  end

  # Set the cwd before starting Git so a failed chdir is a retryable launch error.
  defp quiet_git(git, cwd, args) do
    case :os.type() do
      {:win32, _} ->
        script = """
        try { Set-Location -LiteralPath $env:SYMPP_CARD_CWD -ErrorAction Stop } catch { exit 126 }
        $gitArgs = ConvertFrom-Json $env:SYMPP_CARD_GIT_ARGS
        & $env:SYMPP_CARD_GIT @gitArgs 2>$null
        exit $LASTEXITCODE
        """

        System.cmd(
          "pwsh",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
          env: [{"SYMPP_CARD_CWD", cwd}, {"SYMPP_CARD_GIT", git}, {"SYMPP_CARD_GIT_ARGS", Jason.encode!(args)}],
          stderr_to_stdout: true
        )

      _unix ->
        System.cmd("sh", ["-c", "CDPATH= cd -- \"$1\" 2>/dev/null || exit 126; shift; exec \"$@\" 2>/dev/null", "sympp-git", cwd, git | args], stderr_to_stdout: true)
    end
  rescue
    _error -> :unavailable
  end
end
