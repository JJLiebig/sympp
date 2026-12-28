defmodule SymphonyElixir.SymphonyPlusPlus.MCP.AskTools do
  @moduledoc """
  `ask` opens a "Needs you" ask for the operator, on a WorkRequest or, without
  one, on the caller's card; `resolve_ask` records a conversational answer or
  withdraws one. Only a chief may ask, without needing ownership; the
  asker or the WorkRequest owner may resolve.
  """

  alias SymphonyElixir.SymphonyPlusPlus.Asks
  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Config, ErrorDetails, ToolResult, WorkRequestPayloads}
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal

  @tools ["ask", "resolve_ask"]

  @spec tools() :: [String.t()]
  def tools, do: @tools

  @spec call(String.t(), Config.t(), Terminal.t(), map()) :: {:ok, map()} | {:error, integer(), String.t(), map()}
  def call("ask", %Config{} = config, %Terminal{} = terminal, arguments) do
    case Asks.open(config.repo, terminal, arguments) do
      {:ok, ask} ->
        {:ok, ToolResult.tool_result(%{"ask" => Asks.public(ask), "next_action" => ask_next_action(ask)})}

      {:error, reason} ->
        error("ask", reason)
    end
  end

  def call("resolve_ask", %Config{} = config, %Terminal{} = terminal, arguments) do
    case Asks.resolve(config.repo, terminal, arguments["ask_id"], arguments["to"], arguments["answer"], arguments["decision"]) do
      {:ok, ask, decision} ->
        {:ok,
         ToolResult.tool_result(
           %{"ask" => Asks.public(ask)}
           |> then(&if(decision, do: Map.put(&1, "decision_log_entry", WorkRequestPayloads.decision_log_entry(decision)), else: &1))
         )}

      {:error, reason} ->
        error("resolve_ask", reason)
    end
  end

  defp ask_next_action(%{work_request_id: nil}),
    do:
      "The operator answers on the board; the answer is typed into this terminal. If it doesn't arrive, read it under caller.card in sympp.health. Withdraw it with resolve_ask if it stops mattering."

  defp ask_next_action(_ask),
    do:
      "The operator answers on the board. The answer is typed into this terminal when it runs on the factory's machine; otherwise use read_work_request with view: ask and the ask_id. Withdraw it with resolve_ask if it stops mattering."

  defp error(tool, :chief_only),
    do:
      {:error, -32_003, "Forbidden",
       %{
         "tool" => tool,
         "reason" => "chief_only",
         "next_action" => "Only the chief asks the human owner. Send your chief one line instead."
       }}

  defp error(tool, :no_open_card),
    do:
      precondition(
        tool,
        "no_open_card",
        "no_card",
        "This terminal has no open card: it gets one once it works on a branch or PR as the child of a chief or orchestrator, or with the label sympp.card=1. Otherwise ask on a WorkRequest with work_request_id."
      )

  defp error(tool, :missing_work_request_id),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => "missing_work_request_id", "next_action" => "Supply work_request_id for a package or scope change."}}

  defp error(tool, :invalid_scope_change),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => "invalid_scope_change", "next_action" => "Omit decision_prompt and fill every scope_change field with non-sensitive text."}}

  defp error(tool, :decision_needs_work_request),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => "decision_needs_work_request", "next_action" => "Resolve a card's ask without a decision."}}

  defp error(tool, :not_found), do: {:error, -32_004, "Not found", %{"tool" => tool, "reason" => "not_found"}}
  defp error(tool, :work_request_archived), do: ErrorDetails.lifecycle_error(tool, :work_request_archived, %{"state" => "archived"})

  defp error(tool, :work_package_ended),
    do: precondition(tool, "work_package_ended", "ended", "The package has ended; ask on the WorkRequest without work_package_id.")

  defp error(tool, :work_request_completed),
    do: precondition(tool, "work_request_completed", "done", "The operator completed this WorkRequest; it takes no new asks.")

  defp error(tool, {:ask_not_open, state}), do: precondition(tool, "ask_not_open", state, "Nothing to do: the ask is already #{state}.")

  defp error(tool, {:not_asker_or_owner, ask}) do
    asker = ask.asked_by_address || "the asker"
    allowed = if ask.work_request_id, do: "#{asker}, a chief or the WorkRequest owner", else: asker

    {:error, -32_003, "Forbidden",
     %{
       "tool" => tool,
       "reason" => "not_asker_or_owner",
       "state" => "open",
       "next_action" => "Ask #{allowed} to resolve this ask, or have the operator answer it on the board."
     }}
  end

  defp error(tool, {:invalid_decision_prompt, message}),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => "invalid_decision_prompt", "message" => message}}

  defp error(tool, %Ecto.Changeset{} = changeset), do: ErrorDetails.changeset_invalid_params_error(tool, "invalid_decision", changeset)

  defp error(tool, :database_busy), do: ErrorDetails.ledger_busy(tool)

  defp error(tool, {reason, _detail}) when reason in [:storage_failed, :migration_failed],
    do: {:error, -32_000, "Server error", %{"resource" => tool, "reason" => "ledger_unavailable"}}

  defp error(tool, reason), do: ErrorDetails.invalid_params_error(tool, reason)

  defp precondition(tool, reason, state, next_action),
    do: {:error, -32_009, "Precondition Failed", %{"tool" => tool, "reason" => reason, "state" => state, "next_action" => next_action}}
end
