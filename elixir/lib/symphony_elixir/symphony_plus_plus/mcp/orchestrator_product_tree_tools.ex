defmodule SymphonyElixir.SymphonyPlusPlus.MCP.OrchestratorProductTreeTools do
  @moduledoc false

  import SymphonyElixir.SymphonyPlusPlus.MCP.ToolArguments,
    only: [
      optional_string_argument: 2,
      optional_string_argument: 3,
      required_argument: 2
    ]

  import SymphonyElixir.SymphonyPlusPlus.MCP.Payloads, only: [json_safe_payload: 1]

  alias SymphonyElixir.SymphonyPlusPlus.Dashboard
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{
    Config,
    ErrorDetails,
    Repository,
    ToolResult,
    WorkPackageLaunch,
    WorkRequestScope
  }

  alias SymphonyElixir.SymphonyPlusPlus.ProductTree
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewContinuity
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DecisionFeedback
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @work_package_authoring_states ["planned", "dispatched"]

  @tools ["record_decision", "edit_plan"]

  @spec tools() :: [String.t()]
  def tools, do: @tools

  @spec call(String.t(), Config.t(), Terminal.t(), map()) :: {:ok, map()} | {:error, integer(), String.t(), map()}
  def call("record_decision", %Config{} = config, terminal, arguments) do
    with {:ok, work_request_id} <- required_argument(arguments, "work_request_id"),
         {:ok, decision} <- required_argument(arguments, "decision"),
         {:ok, rationale} <- required_argument(arguments, "rationale"),
         {:ok, scope_impact} <- required_argument(arguments, "scope_impact"),
         {:ok, created_by} <- optional_string_argument(arguments, "created_by", terminal_name(terminal)),
         {:ok, source_id} <- optional_string_argument(arguments, "source_id"),
         {:ok, flag} <- flag_argument(arguments),
         :ok <- validate_flagged_decision(flag, decision, rationale),
         {:ok, _work_request} <- WorkRequestScope.scoped_work_request(config.repo, work_request_id),
         {:ok, decision_record} <-
           WorkRequestService.record_decision(
             config.repo,
             work_request_id,
             %{
               "source_type" => terminal.role,
               "decision" => decision,
               "rationale" => rationale,
               "scope_impact" => scope_impact,
               "created_by" => created_by,
               "recorded_by_terminal" => terminal.key,
               "recorded_by_address" => terminal.display_address
             }
             |> optional_put("source_id", source_id)
             |> Map.merge(DecisionFeedback.record_attrs(flag))
           ) do
      receipt =
        %{"id" => decision_record.id, "sequence" => decision_record.sequence, "flagged" => decision_record.flagged}
        |> optional_put("review_state", decision_record.review_state)

      {:ok, ToolResult.receipt_result(%{"decision_log_entry" => receipt})}
    else
      {:tool_error, reason} -> invalid_params_error("record_decision", reason)
      {:error, :not_found} -> not_found_error("record_decision")
      {:error, reason} -> orchestrator_error(reason, "record_decision")
    end
  end

  def call("edit_plan", %Config{} = config, terminal, arguments) do
    tool = "edit_plan"
    created_by = terminal_name(terminal)

    with {:ok, work_request_id} <- required_argument(arguments, "work_request_id"),
         {:ok, ops} <- edit_plan_ops(arguments),
         {:ok, _work_request} <- WorkRequestScope.scoped_work_request(config.repo, work_request_id),
         keys = edit_keys(config.repo, work_request_id, ops),
         {:ok, applied} <-
           mutate_product_tree(config.repo, work_request_id, tool, created_by, fn ->
             WorkRequestService.edit_plan(config.repo, work_request_id, ops, created_by, keys)
           end) do
      WorkRequestService.notify_plan_changed()
      {:ok, ToolResult.receipt_result(WorkPackageLaunch.refresh_assignments(config.repo, work_request_id, applied))}
    else
      {:tool_error, reason} -> invalid_params_error(tool, reason)
      {:error, :not_found} -> not_found_error(tool)
      {:error, {:op_failed, index, op, reason}} -> edit_plan_op_error(index, op, reason)
      {:error, {:work_request_terminal, phase}} -> orchestrator_error({:work_request_terminal, phase, nil}, tool)
      {:error, reason} -> orchestrator_error(reason, tool)
    end
  end

  defp edit_keys(repo, request, ops) do
    if Enum.any?(ops, &(&1["op"] == "update_package")) do
      targets = for %{"op" => "update_package", "patch" => %{"repo" => value}} <- ops, is_binary(value), do: value
      ReviewContinuity.keys(repo, request, targets)
    else
      %{}
    end
  end

  defp flag_argument(arguments) do
    case Map.get(arguments, "flag", false) do
      flag when is_boolean(flag) -> {:ok, flag}
      _flag -> {:tool_error, "invalid_flag"}
    end
  end

  defp validate_flagged_decision(false, _decision, _rationale), do: :ok

  defp validate_flagged_decision(true, decision, rationale) do
    if String.length(decision) <= 160 and String.length(rationale) <= 240 do
      :ok
    else
      {:tool_error, "flagged_decision_too_long"}
    end
  end

  defp edit_plan_ops(arguments) do
    case Map.get(arguments, "ops") do
      [_ | _] = ops -> if Enum.all?(ops, &is_map/1), do: {:ok, ops}, else: {:tool_error, "invalid_ops"}
      _ops -> {:tool_error, "invalid_ops"}
    end
  end

  # Names the failing operation, what state blocked it and what to do next. The
  # whole edit was rolled back.
  defp edit_plan_op_error(index, op, %Ecto.Changeset{} = changeset) do
    reason = if op == "update_request", do: "invalid_work_request", else: "invalid_work_package"
    changeset = if op == "update_request", do: %{changeset | errors: Enum.map(changeset.errors, &request_input_error/1)}, else: changeset
    {:error, code, message, data} = changeset_invalid_params_error("edit_plan", reason, changeset)
    {:error, code, message, Map.merge(data, op_error_fields(index, op, "Fix the listed fields and resend the whole edit."))}
  end

  defp edit_plan_op_error(index, op, reason) do
    {details, next_action} = op_error_details(reason)
    data = %{"tool" => "edit_plan", "reason" => op_error_reason(reason)} |> Map.merge(details) |> Map.merge(op_error_fields(index, op, next_action))
    {:error, -32_602, "Invalid params", data}
  end

  defp op_error_fields(index, op, next_action) do
    %{"op_index" => index, "op" => op, "next_action" => next_action, "applied" => "none: the whole edit was rolled back"}
  end

  defp request_input_error({:human_description, error}), do: {:description, error}
  defp request_input_error(error), do: error

  defp op_error_reason({reason, _detail}) when is_atom(reason), do: Atom.to_string(reason)
  defp op_error_reason({reason, _first, _second}) when is_atom(reason), do: Atom.to_string(reason)
  defp op_error_reason(reason), do: reason_text(reason)

  defp op_error_details({:review_in_progress, id}), do: {%{"work_package_id" => id}, ErrorDetails.review_action(id)}
  defp op_error_details({:invalid_op, ops}), do: {%{"allowed_ops" => ops}, "Set op to one of the allowed ops."}

  defp op_error_details({:invalid_field, "depends_on"}),
    do: {%{"field" => "depends_on"}, "Replace depends_on with a set_dependency op per prerequisite in this edit. Use keys for new packages and include reason and blocked_step."}

  defp op_error_details({:invalid_field, field}), do: {%{"field" => field}, "Give #{field} a valid value."}
  defp op_error_details({:duplicate_key, key}), do: {%{"key" => key}, "Use a key not already used by an earlier add_package."}

  defp op_error_details({:unknown_work_package, ref}),
    do: {%{"work_package_ref" => ref}, "Use a WorkPackage id from read_work_request view: plan, or the key of an earlier add_package."}

  defp op_error_details({:self_dependency, id}), do: {%{"work_package_id" => id}, "A package cannot depend on itself."}

  defp op_error_details({:incomplete_contract, missing}),
    do: {%{"missing" => missing}, "Give title and goal, and acceptance_criteria, validation_steps and stop_conditions as lists of strings."}

  defp op_error_details({:revision_conflict, status, revision}),
    do: {%{"state" => status, "current_revision" => revision}, "Re-read with read_work_request view: package, then retry with expected_revision #{revision}."}

  defp op_error_details({:contract_frozen, revision}),
    do:
      {%{"state" => "ready", "current_revision" => revision},
       "A ready package's contract is frozen. Add a successor with edit_plan add_package, then end this one with close_work_package outcome: superseded."}

  defp op_error_details({:work_package_ended, revision}),
    do: {%{"state" => "ended", "current_revision" => revision}, "An ended package cannot change. Add a successor with edit_plan add_package."}

  defp op_error_details({:dependency_not_found, from, to}), do: {%{"from" => from, "to" => to}, "Nothing to remove: #{from} does not depend on #{to}."}
  defp op_error_details(:invalid_work_package), do: {%{"allowed_kinds" => WorkPackage.kinds()}, "Use an executable package kind."}
  defp op_error_details(:database_busy), do: {%{}, "Another write held the ledger. Resend the edit."}
  defp op_error_details(_reason), do: {%{}, "Fix the operation and resend the whole edit."}

  defp mutate_product_tree(repo, work_request_id, tool, created_by, mutation_fun) do
    Repository.write(repo, fn ->
      with :ok <- require_unarchived_in_transaction(repo, work_request_id),
           {:ok, result} <- mutation_fun.(),
           {:ok, _revision} <- record_current_product_tree_revision(repo, work_request_id, tool, created_by) do
        {:ok, result}
      end
    end)
  end

  # The authoring check before the transaction answers early; this one makes the
  # refusal atomic with the write.
  defp require_unarchived_in_transaction(repo, work_request_id) do
    case repo.get(WorkRequest, work_request_id) do
      %WorkRequest{archived_at: %DateTime{}} -> {:error, {:work_request_archived, nil}}
      _work_request -> :ok
    end
  end

  defp record_current_product_tree_revision(repo, work_request_id, tool, created_by) do
    case Dashboard.work_request_detail(repo, work_request_id, include_live_signals?: false) do
      {:ok, detail} ->
        record_product_tree_revision(repo, work_request_id, tool, created_by, detail)

      {:error, reason} = error ->
        if missing_product_tree_schema_error?(reason), do: {:ok, nil}, else: error
    end
  end

  defp record_product_tree_revision(repo, work_request_id, tool, created_by, detail) do
    snapshot = product_tree_revision_snapshot(detail.product_tree)
    tree = ProductTree.tree_for_work_request(repo, work_request_id)

    if match?({:ok, %{latest_revision: %{tree_snapshot: ^snapshot}}}, tree) do
      {:ok, nil}
    else
      insert_product_tree_revision(repo, work_request_id, tool, created_by, snapshot)
    end
  end

  defp insert_product_tree_revision(repo, work_request_id, tool, created_by, snapshot) do
    case ProductTree.record_revision(repo, work_request_id, %{
           "reason" => product_tree_revision_reason(tool),
           "created_by" => created_by,
           "tree_snapshot" => snapshot
         }) do
      {:error, reason} = error ->
        if missing_product_tree_schema_error?(reason), do: {:ok, nil}, else: error

      result ->
        result
    end
  end

  defp missing_product_tree_schema_error?({:storage_failed, message}) when is_binary(message) do
    message
    |> String.downcase()
    |> String.contains?("no such table: sympp_product_tree_")
  end

  defp missing_product_tree_schema_error?(_reason), do: false

  defp product_tree_revision_snapshot(product_tree) do
    product_tree
    |> json_safe_payload()
    |> Map.delete("latest_revision")
    |> Map.delete("execution_graph")
  end

  defp product_tree_revision_reason("edit_plan"), do: "Plan edited through MCP."

  defp optional_put(attrs, _key, nil), do: attrs
  defp optional_put(attrs, key, value), do: Map.put(attrs, key, value)

  defp terminal_name(%Terminal{display_address: address}), do: address

  defp orchestrator_error({:work_request_archived, revision}, tool) do
    ErrorDetails.lifecycle_error(tool, :work_request_archived, optional_put(%{"state" => "archived"}, "current_contract_revision", revision))
  end

  defp orchestrator_error({:work_request_terminal, phase, revision}, tool) do
    ErrorDetails.lifecycle_error(tool, :work_request_terminal, optional_put(%{"state" => phase}, "current_contract_revision", revision))
  end

  defp orchestrator_error({:contract_frozen, status, revision}, tool) do
    ErrorDetails.lifecycle_error(tool, :contract_frozen, %{
      "state" => reason_text(status),
      "allowed_authoring_states" => @work_package_authoring_states,
      "current_contract_revision" => revision
    })
  end

  defp orchestrator_error({reason, status, revision}, tool)
       when reason in [:contract_revision_conflict, :work_package_terminal] do
    ErrorDetails.lifecycle_error(tool, reason, %{
      "state" => reason_text(status),
      "allowed_authoring_states" => @work_package_authoring_states,
      "current_contract_revision" => revision
    })
  end

  defp orchestrator_error(:database_busy, "edit_plan" = tool), do: ErrorDetails.ledger_busy(tool)
  defp orchestrator_error(:database_busy, tool), do: service_error(:database_busy, tool)
  defp orchestrator_error({:storage_failed, _reason} = reason, tool), do: service_error(reason, tool)
  defp orchestrator_error({:migration_failed, _reason} = reason, tool), do: service_error(reason, tool)

  defp orchestrator_error(:work_request_archived, tool),
    do: ErrorDetails.lifecycle_error(tool, :work_request_archived, %{"state" => "archived"})

  defp orchestrator_error(reason, tool), do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason_text(reason)}}

  defp invalid_params_error(tool, "flagged_decision_too_long") do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => "flagged_decision_too_long",
       "message" => "Flagged decisions are read by the owner: one short sentence each (decision up to 160 characters, rationale up to 240); put evidence in the report.",
       "next_action" => "Shorten decision and rationale; put evidence in the report."
     }}
  end

  defp invalid_params_error(tool, reason) do
    {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason_text(reason)}}
  end

  defp changeset_invalid_params_error(tool, reason, %Ecto.Changeset{} = changeset) do
    ErrorDetails.changeset_invalid_params_error(tool, reason, changeset)
  end

  defp service_error(_reason, resource), do: {:error, -32_000, "Server error", %{"resource" => resource, "reason" => "ledger_unavailable"}}
  defp not_found_error(tool), do: {:error, -32_004, "Not found", %{"tool" => tool, "reason" => "not_found"}}

  defp reason_text(reason) when is_binary(reason), do: reason
  defp reason_text(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp reason_text(reason), do: inspect(reason)
end
