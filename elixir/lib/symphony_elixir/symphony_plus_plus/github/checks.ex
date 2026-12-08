defmodule SymphonyElixir.SymphonyPlusPlus.GitHub.Checks do
  @moduledoc false

  @query """
  query($owner: String!, $repo: String!, $head: GitObjectID!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      object(oid: $head) {
        ... on Commit {
          oid
          statusCheckRollup {
            contexts(first: 100, after: $cursor) {
              totalCount
              pageInfo { hasNextPage endCursor }
              nodes {
                __typename
                ... on CheckRun {
                  name status conclusion startedAt
                  checkSuite { id app { databaseId slug } workflowRun { databaseId event workflow { id } } }
                }
                ... on StatusContext { context state }
              }
            }
          }
        }
      }
    }
  }
  """

  @spec current(String.t(), String.t(), String.t(), (String.t(), map() -> term())) :: {:ok, map()} | :unavailable
  def current(owner, repo, head, graphql) do
    variables = %{"owner" => owner, "repo" => repo, "head" => head}

    with {:ok, [_ | _] = checks} <- read_page(variables, nil, [], graphql),
         current = current_checks(checks),
         statuses = Enum.map(current, &status/1),
         false <- "unknown" in statuses do
      pending = Enum.count(statuses, &(&1 == "pending"))
      failures = for {check, "failing"} <- Enum.zip(current, statuses), do: check["name"] || check["context"]

      summary =
        cond do
          failures != [] -> "failing"
          pending > 0 -> "pending"
          true -> "passing"
        end

      {:ok, %{"status" => summary, "completed" => length(current) - pending, "total" => length(current), "failing" => Enum.uniq(failures)}}
    else
      _unusable -> :unavailable
    end
  end

  defp read_page(%{"head" => head} = variables, total, earlier, graphql) do
    with {:ok, data} <- graphql.(@query, variables),
         %{"oid" => ^head, "statusCheckRollup" => %{"contexts" => contexts}} <- get_in(data, ["repository", "object"]),
         %{"totalCount" => count, "nodes" => nodes, "pageInfo" => page} <- contexts,
         true <- is_integer(count) and is_list(nodes) and (is_nil(total) or count == total) do
      checks = earlier ++ nodes

      case page do
        %{"hasNextPage" => true, "endCursor" => cursor} when is_binary(cursor) and nodes != [] and length(checks) < count ->
          read_page(Map.put(variables, "cursor", cursor), count, checks, graphql)

        %{"hasNextPage" => false} when length(checks) == count ->
          {:ok, checks}

        _incomplete ->
          :unavailable
      end
    else
      _unusable -> :unavailable
    end
  end

  defp current_checks(checks) do
    checks
    |> Enum.group_by(&context/1)
    |> Enum.flat_map(fn
      {nil, unidentified} ->
        unidentified

      {_context, matching} ->
        # A run can contain several jobs with the same displayed name.
        unique_runs =
          matching
          |> Enum.group_by(&execution/1)
          |> Enum.flat_map(fn
            {id, [check]} when not is_nil(id) -> [check]
            _ambiguous -> []
          end)

        Enum.reject(matching, &superseded_cancelled?(&1, unique_runs))
    end)
  end

  defp superseded_cancelled?(%{"conclusion" => "CANCELLED"} = check, unique_runs) do
    with true <- check in unique_runs,
         {:ok, started, _} <- timestamp(check["startedAt"]) do
      Enum.any?(unique_runs, &started_after?(&1, started))
    else
      _unproven -> false
    end
  end

  defp superseded_cancelled?(_check, _checks), do: false

  defp started_after?(check, started) do
    case timestamp(check["startedAt"]) do
      {:ok, later, _} -> DateTime.compare(later, started) == :gt
      _unproven -> false
    end
  end

  defp context(%{"__typename" => "CheckRun", "name" => name, "checkSuite" => %{"app" => %{"databaseId" => app, "slug" => slug}, "workflowRun" => run}})
       when is_integer(app) and is_binary(slug) and is_binary(name) do
    case run do
      nil when slug != "github-actions" -> {app, nil, name}
      %{"event" => event, "workflow" => %{"id" => id}} when is_binary(event) and is_binary(id) -> {app, {id, event}, name}
      _unidentified -> nil
    end
  end

  defp context(_check), do: nil

  defp execution(%{"checkSuite" => %{"workflowRun" => %{"databaseId" => id}}}) when is_integer(id), do: id
  defp execution(%{"checkSuite" => %{"id" => id, "workflowRun" => nil}}) when is_binary(id), do: id
  defp execution(_check), do: nil

  defp timestamp(value) when is_binary(value), do: DateTime.from_iso8601(value)
  defp timestamp(_value), do: :error

  defp status(%{"__typename" => "CheckRun", "conclusion" => value}) when value in ~w(SUCCESS NEUTRAL SKIPPED), do: "passing"
  defp status(%{"__typename" => "CheckRun", "conclusion" => value}) when value in ~w(FAILURE CANCELLED TIMED_OUT STARTUP_FAILURE ACTION_REQUIRED STALE), do: "failing"
  defp status(%{"__typename" => "CheckRun", "status" => value}) when value in ~w(QUEUED IN_PROGRESS PENDING REQUESTED WAITING), do: "pending"
  defp status(%{"__typename" => "StatusContext", "state" => "SUCCESS"}), do: "passing"
  defp status(%{"__typename" => "StatusContext", "state" => value}) when value in ~w(FAILURE ERROR), do: "failing"
  defp status(%{"__typename" => "StatusContext", "state" => value}) when value in ~w(EXPECTED PENDING), do: "pending"
  defp status(_check), do: "unknown"
end
