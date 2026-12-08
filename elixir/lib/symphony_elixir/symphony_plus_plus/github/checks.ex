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
                  name status conclusion
                  checkSuite { app { databaseId slug } workflowRun { runNumber event workflow { id } } }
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
      {nil, unidentified} -> unidentified
      {_context, matching} -> discard_superseded_cancellations(matching)
    end)
  end

  defp discard_superseded_cancellations(checks) do
    run_numbers = Enum.map(checks, &run_number/1)

    # Multiple jobs in one run can have the same display name.
    if nil in run_numbers or length(Enum.uniq(run_numbers)) != length(run_numbers) do
      checks
    else
      latest = Enum.max(run_numbers)
      Enum.reject(checks, &(&1["conclusion"] == "CANCELLED" and run_number(&1) < latest))
    end
  end

  defp context(%{"__typename" => "CheckRun", "name" => name, "checkSuite" => %{"app" => %{"databaseId" => app, "slug" => "github-actions"}, "workflowRun" => run}})
       when is_integer(app) and is_binary(name) do
    case run do
      %{"event" => event, "workflow" => %{"id" => id}} when event in ["pull_request", "pull_request_target"] and is_binary(id) -> {app, id, name, event}
      _unidentified -> nil
    end
  end

  defp context(_check), do: nil

  defp run_number(%{"checkSuite" => %{"workflowRun" => %{"runNumber" => number}}}) when is_integer(number), do: number
  defp run_number(_check), do: nil

  defp status(%{"__typename" => "CheckRun", "conclusion" => value}) when value in ~w(SUCCESS NEUTRAL SKIPPED), do: "passing"
  defp status(%{"__typename" => "CheckRun", "conclusion" => value}) when value in ~w(FAILURE CANCELLED TIMED_OUT STARTUP_FAILURE ACTION_REQUIRED STALE), do: "failing"
  defp status(%{"__typename" => "CheckRun", "status" => value}) when value in ~w(QUEUED IN_PROGRESS PENDING REQUESTED WAITING), do: "pending"
  defp status(%{"__typename" => "StatusContext", "state" => "SUCCESS"}), do: "passing"
  defp status(%{"__typename" => "StatusContext", "state" => value}) when value in ~w(FAILURE ERROR), do: "failing"
  defp status(%{"__typename" => "StatusContext", "state" => value}) when value in ~w(EXPECTED PENDING), do: "pending"
  defp status(_check), do: "unknown"
end
