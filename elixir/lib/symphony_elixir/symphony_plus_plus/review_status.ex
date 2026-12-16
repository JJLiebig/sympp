defmodule SymphonyElixir.SymphonyPlusPlus.ReviewStatus do
  @moduledoc """
  Reads a package's Review Suite cycle from the `review_id` dispatch minted,
  following explicit public successor links on the same branch.

  Review Suite keeps its state on the machine that ran the review, so the read
  runs on the worker's machine: directly when that is the factory host, else
  through `hc exec --on <machine>`. It runs `review.py --id <id> --show-status
  --json` from the installed review-suite skill within a single 30 s budget
  for the whole successor chain, including remote transport.

  Results:
    * `{:ok, review}` - the cycle's public status;
    * `:not_started` - the host answered and has no cycle with that id yet;
    * `{:unknown, review}` - a verified link whose successor was unavailable;
    * `:unknown` - the host, the script or its answer was unusable.

  The command runner is the `:sympp_review_command` application setting:
  `nil` disables reads (every result is `:unknown`), or a function
  `(command, args, timeout_ms) -> {:ok, {output, exit_status}} | :error`, where
  `command` is `"python3"` or `"hc"`.
  """

  alias SymphonyElixir.SymphonyPlusPlus.HerdrCore

  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewAuthority

  @read_timeout_ms 30_000
  @max_output_bytes 256_000
  @script_path ".agents/skills/review-suite/plugins/review-suite/scripts/review.py"
  @plugin_glob "plugins/cache/review-suite/review-suite/*/scripts/review.py"
  @list_limit 20
  @string_limit 240
  @comment_states ~w(open replied not_addressed deadlock addressed withdrawn decided_reject)

  @type result :: {:ok, map()} | {:unknown, map()} | :not_started | :unknown

  @spec unknown?(term()) :: boolean()
  def unknown?(result), do: result == :unknown or match?({:unknown, _}, result)

  @doc "Maximum time for a complete status read, including linked cycles."
  @spec timeout_ms() :: pos_integer()
  def timeout_ms, do: @read_timeout_ms

  @spec read(String.t(), String.t() | nil, keyword()) :: result()
  def read(review_id, machine, opts \\ []) when is_binary(review_id) do
    case Application.get_env(:symphony_elixir, :sympp_review_command, &run/3) do
      nil -> :unknown
      runner when is_function(runner, 3) -> read_with(runner, review_id, machine, Keyword.get(opts, :clock, fn -> System.monotonic_time(:millisecond) end))
    end
  end

  defp read_with(runner, review_id, machine, clock) do
    context = {runner, machine, clock, clock.() + @read_timeout_ms}
    resolve(context, review_id, nil, [])
  end

  # Only the provider's explicit link can replace a cycle. Missing, unreadable,
  # cyclic or cross-branch links must not revive a predecessor's acceptance.
  defp resolve(context, review_id, branch, visited) do
    if review_id in visited do
      :unknown
    else
      with {:ok, payload} <- fetch(context, review_id),
           true <- payload["review"] == review_id,
           true <- is_nil(branch) or payload["branch"] == branch do
        follow(context, payload, [review_id | visited])
      else
        false -> :unknown
        :not_started when visited != [] -> :unknown
        result -> result
      end
    end
  end

  defp follow(context, %{"superseded_by" => %{"review" => successor}, "branch" => branch} = payload, visited)
       when is_binary(successor) and successor != "" and is_binary(branch) and branch != "" do
    case resolve(context, successor, branch, visited) do
      :unknown ->
        if successor in visited do
          :unknown
        else
          pending = %{"required_chain" => Enum.reverse([successor | visited]), "done" => false, "status" => "unknown"}
          {:unknown, Map.merge(normalize(payload, visited), pending)}
        end

      result ->
        carry_usage(result, payload["convergence"])
    end
  end

  defp follow(_context, %{"superseded_by" => _invalid}, _visited), do: :unknown
  defp follow(_context, payload, visited), do: {:ok, normalize(payload, visited)}

  # A linked fallback has its own acceptance and can start at zero.
  # Keep predecessor usage separate from the leaf's public decisions.
  defp carry_usage({state, review}, %{"accepted_findings_heads" => n}) when is_integer(n) and n > 0,
    do: {state, Map.update(review, "chain_count", n, &max(&1, n))}

  defp carry_usage(result, _unused), do: result

  defp fetch({runner, machine, clock, deadline}, review_id) do
    remaining_ms = deadline - clock.()

    result =
      cond do
        remaining_ms <= 0 -> :unknown
        local?(machine) -> read_local(runner, review_id, remaining_ms)
        true -> read_remote(runner, review_id, machine, remaining_ms)
      end

    if clock.() < deadline, do: result, else: :unknown
  end

  defp local?(machine), do: machine in [nil, ""] or machine == HerdrCore.machine_name()

  defp read_local(runner, review_id, timeout_ms) do
    case runner.("python3", [local_script(), "--id", review_id, "--show-status", "--json"], timeout_ms) do
      {:ok, {output, status}} -> parse(output, status)
      _unavailable -> :unknown
    end
  end

  # Review Suite installed as a skill, else as the Codex marketplace plugin.
  # Every install reads the same state directory on that machine.
  defp local_script do
    home = System.user_home!()
    codex_home = nonblank(System.get_env("CODEX_HOME")) || Path.join(home, ".codex")
    plugins = codex_home |> Path.join(@plugin_glob) |> Path.wildcard() |> Enum.sort(:desc)

    Enum.find([Path.join(home, @script_path) | plugins], Path.join(home, @script_path), &File.regular?/1)
  end

  defp read_remote(runner, review_id, machine, timeout_ms) do
    command =
      ~s(for s in "$HOME/#{@script_path}" "${CODEX_HOME:-$HOME/.codex}"/#{@plugin_glob}; do ) <>
        ~s([ -f "$s" ] && exec python3 "$s" --id "$1" --show-status --json; done; exit 127)

    # hc accepts fractional seconds; transport and command consume the same budget.
    timeout_seconds = Float.to_string(timeout_ms / 1_000)
    args = ["exec", "--json", "--on", machine, "--timeout", timeout_seconds, "--", "sh", "-c", command, "sh", review_id]

    with {:ok, {output, 0}} <- runner.("hc", args, timeout_ms),
         {:ok, %{"code" => status, "stdout" => stdout, "timed_out" => false}} when is_integer(status) <- Jason.decode(output),
         {:ok, decoded} <- Base.decode64(stdout) do
      parse(decoded, status)
    else
      _unavailable -> :unknown
    end
  end

  defp parse(output, 0) do
    case Jason.decode(output) do
      {:ok, %{"review" => review} = payload} when is_binary(review) -> {:ok, payload}
      _unusable -> :unknown
    end
  end

  defp parse(output, 2) do
    case Jason.decode(output) do
      {:ok, %{"error" => "unknown review cycle id" <> _rest}} -> :not_started
      _unusable -> :unknown
    end
  end

  defp parse(_output, _status), do: :unknown

  @doc """
  The review state that qualification reads: `:done` only when Review Suite
  reports the cycle done and accepted for exactly `head_sha`, the PR's current
  head. A merge or rebase that leaves the PR's own patch unchanged keeps the
  review accepted; a changed patch, failed or stale review, or a base change
  that still needs a targeted check is `:pending`. Required checks on the new
  head are the CI predicate's job.
  """
  @spec state(result(), String.t() | nil) :: :done | :pending | :unknown
  def state({:ok, %{"done" => true, "status" => "passed", "accepted_head" => head} = review}, head) when is_binary(head) do
    if unresolved?(review), do: :pending, else: :done
  end

  def state({:ok, _review}, _head), do: :pending
  def state(:not_started, _head), do: :pending
  def state(_unknown, _head), do: :unknown

  @spec unresolved?(map()) :: boolean()
  def unresolved?(review) do
    Enum.any?(~w(comments deslop_comments), fn kind ->
      Enum.any?(~w(open replied not_addressed deadlock), &((review[kind] || %{})[&1] not in [nil, 0]))
    end)
  end

  @doc false
  @spec snapshot(map(), map() | nil) :: map()
  def snapshot(review, %{} = previous) do
    if Map.delete(review, "observed_at") == Map.delete(previous, "observed_at"), do: previous, else: review
  end

  def snapshot(review, nil), do: review

  defp normalize(payload, visited) do
    %{
      "evidence_id" => text(payload["review"]),
      "predecessors" => tl(visited),
      "branch" => nonblank(payload["branch"]),
      "mode" => text(payload["mode"]),
      "status" => observed_status(payload),
      "provider_status" => text(payload["status"]),
      "convergence" => ReviewAuthority.convergence(payload["convergence"], visited),
      "done" => payload["done"] == true,
      "accepted_head" => text(payload["accepted_head"]),
      "reviewed_head" => text(payload["reviewed_head"]),
      "next_action" => text(payload["next_action"]),
      "round" => non_negative(payload["rounds"]),
      "step" => text(payload["current"]),
      "steps" => list(payload["steps"], ~w(index name state)),
      "round_history" => list(payload["round_history"], ~w(number lane step status outcome findings started_at finished_at)),
      "comments" => comment_counts(payload["comments"]),
      "conformance" => text(payload["conformance"]),
      "deslop_comments" => comment_counts(payload["deslop_comments"]),
      "started_at" => text(payload["started_at"]),
      "round_started_at" => text(payload["round_started_at"]),
      "validation" => validation(payload["validation"]),
      "observed_at" => DateTime.utc_now() |> DateTime.truncate(:second) |> DateTime.to_iso8601()
    }
    |> Map.merge(progress(payload["progress"]))
    |> Map.reject(fn {_key, value} -> is_nil(value) end)
  end

  # A review carried over a base change that touched the PR's paths, or
  # changed files structurally, still needs a targeted check of that interaction.
  defp observed_status(payload) do
    base_check? = match?(%{"base_interaction" => %{"check" => check}} when check != false, payload)

    case {payload["done"], payload["status"]} do
      {_done, "head_changed_after_review"} -> "inspection_needed"
      {true, _status} when base_check? -> "inspection_needed"
      {_done, status} when status in ["stale", "fix-pending", "failed", "invalidated"] -> "failed"
      {_done, status} when status in ["awaiting_reply", "deadlock", "convergence_pause", "fast_cap"] -> status
      {_done, "done"} -> "passed"
      {true, _status} -> "passed"
      _active -> "in_progress"
    end
  end

  defp progress(value) when is_binary(value) do
    case Regex.run(~r/(\d+)\/(\d+)/, value) do
      [_match, current, total] -> %{"current" => String.to_integer(current), "total" => String.to_integer(total)}
      nil -> %{}
    end
  end

  defp progress(_value), do: %{}

  defp validation(%{} = value), do: value |> Map.take(~w(focused full_suite ci review_green note)) |> Map.new(fn {key, val} -> {key, text(val)} end)
  defp validation(_value), do: nil

  defp comment_counts(%{} = counts) do
    counts
    |> Map.take(@comment_states)
    |> Map.filter(fn {_state, count} -> is_integer(count) and count >= 0 end)
  end

  defp comment_counts(_value), do: nil

  defp list(values, keys) when is_list(values) do
    values
    |> Enum.filter(&is_map/1)
    |> Enum.take(-@list_limit)
    |> Enum.map(fn item -> item |> Map.take(keys) |> Map.new(fn {key, val} -> {key, if(is_binary(val), do: text(val), else: val)} end) end)
  end

  defp list(_values, _keys), do: nil

  defp non_negative(value) when is_integer(value) and value >= 0, do: value
  defp non_negative(_value), do: nil

  defp nonblank(value) when is_binary(value), do: if(String.trim(value) == "", do: nil, else: value)
  defp nonblank(_value), do: nil

  defp text(value) when is_binary(value) do
    case String.trim(value) do
      "" -> nil
      trimmed -> String.slice(trimmed, 0, @string_limit)
    end
  end

  defp text(_value), do: nil

  defp run(name, args, timeout_ms) do
    case executable(name) do
      nil ->
        :error

      executable ->
        port = Port.open({:spawn_executable, executable}, [:binary, :exit_status, :hide, args: args])
        collect(port, "", System.monotonic_time(:millisecond) + timeout_ms)
    end
  rescue
    _error -> :error
  end

  defp executable("hc"), do: HerdrCore.command_path()
  defp executable("python3"), do: System.find_executable("python3") || System.find_executable("python")

  defp collect(port, output, deadline_ms) do
    remaining_ms = max(deadline_ms - System.monotonic_time(:millisecond), 0)

    receive do
      {^port, {:data, data}} when byte_size(output) + byte_size(data) <= @max_output_bytes ->
        collect(port, output <> data, deadline_ms)

      {^port, {:data, _excess}} ->
        close(port)

      {^port, {:exit_status, status}} ->
        {:ok, {output, status}}
    after
      remaining_ms -> close(port)
    end
  end

  defp close(port) do
    Port.close(port)
    :error
  catch
    _kind, _reason -> :error
  end
end
