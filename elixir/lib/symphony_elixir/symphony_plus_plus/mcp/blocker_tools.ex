defmodule SymphonyElixir.SymphonyPlusPlus.MCP.BlockerTools do
  @moduledoc """
  `set_blocker` declares or clears a blocker on a package of a WorkRequest the
  caller owns. The server takes or confirms ownership before this runs.
  """

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Config, ErrorDetails, ToolResult}
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Blockers

  @spec call(String.t(), Config.t(), Terminal.t(), map()) :: {:ok, map()} | {:error, integer(), String.t(), map()}
  def call("set_blocker", %Config{} = config, %Terminal{} = terminal, arguments) do
    case arguments["active"] do
      active when is_boolean(active) ->
        config.repo
        |> Blockers.set(Actor.from_terminal(terminal), arguments["work_package_id"], blocker_input(arguments, active), active, arguments["summary"], arguments["blocked_step"])
        |> result()

      _other ->
        ErrorDetails.invalid_params_error("set_blocker", :invalid_active)
    end
  end

  defp blocker_input(%{"blocker_id" => id}, false) when is_binary(id), do: id
  defp blocker_input(arguments, _active), do: arguments["target"]

  defp result({:ok, blocker, how}) do
    {:ok,
     ToolResult.tool_result(%{
       "blocker" => Map.take(blocker, [:id, :target, :active, :summary, :state, :unknown, :next_action, :updated_at]),
       "changed" => how == :changed
     })}
  end

  defp result({:error, :not_found}), do: {:error, -32_004, "Not found", %{"tool" => "set_blocker", "reason" => "not_found"}}
  defp result({:error, :work_request_archived}), do: ErrorDetails.lifecycle_error("set_blocker", :work_request_archived, %{"state" => "archived"})

  defp result({:error, :work_package_ended}),
    do: precondition("work_package_ended", "ended", "The package has ended; its blockers were cleared.")

  defp result({:error, :blocker_not_found}),
    do: precondition("blocker_not_found", "none", "No blocker names this target on the package.")

  defp result({:error, :database_busy}), do: ErrorDetails.ledger_busy("set_blocker")

  defp result({:error, {reason, _detail}}) when reason in [:storage_failed, :migration_failed],
    do: {:error, -32_000, "Server error", %{"resource" => "set_blocker", "reason" => "ledger_unavailable"}}

  defp result({:error, reason}), do: ErrorDetails.invalid_params_error("set_blocker", reason)

  defp precondition(reason, state, next_action),
    do: {:error, -32_009, "Precondition Failed", %{"tool" => "set_blocker", "reason" => reason, "state" => state, "next_action" => next_action}}
end
