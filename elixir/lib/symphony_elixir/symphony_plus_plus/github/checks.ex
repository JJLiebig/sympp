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
                  checkSuite { app { databaseId slug } workflowRun { workflow { id } } }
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
         current = Enum.reject(checks, &superseded_cancelled?(&1, checks)),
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

  defp superseded_cancelled?(%{"__typename" => "CheckRun", "conclusion" => "CANCELLED"} = check, checks) do
    with {app, workflow, name} <- context(check),
         {:ok, started, _} <- timestamp(check["startedAt"]) do
      Enum.any?(checks, fn candidate ->
        with {^app, ^workflow, ^name} <- context(candidate),
             {:ok, later, _} <- timestamp(candidate["startedAt"]) do
          DateTime.compare(later, started) == :gt
        else
          _unproven -> false
        end
      end)
    else
      _unproven -> false
    end
  end

  defp superseded_cancelled?(_check, _checks), do: false

  defp context(%{"__typename" => "CheckRun", "name" => name, "checkSuite" => %{"app" => %{"databaseId" => app, "slug" => slug}, "workflowRun" => run}})
       when is_integer(app) and is_binary(slug) and is_binary(name) do
    case run do
      nil when slug != "github-actions" -> {app, nil, name}
      %{"workflow" => %{"id" => id}} when is_binary(id) -> {app, id, name}
      _unidentified -> nil
    end
  end

  defp context(_check), do: nil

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
