defmodule SymphonyElixir.SymphonyPlusPlus.MCP.OrchestratorDeliveryTools do
  @moduledoc false

  import SymphonyElixir.SymphonyPlusPlus.MCP.ToolArguments,
    only: [
      optional_string_argument: 2,
      optional_string_argument: 3,
      required_argument: 2
    ]

  import SymphonyElixir.SymphonyPlusPlus.MCP.Payloads,
    only: [
      json_safe_payload: 1,
      work_package_payload: 1
    ]

  alias SymphonyElixir.SymphonyPlusPlus.Dashboard
  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{
    Config,
    ErrorDetails,
    OrchestratorPRSync,
    Repository,
    ToolResult,
    WorkPackageLaunch,
    WorkRequestPayloads,
    WorkRequestScope
  }

  alias SymphonyElixir.SymphonyPlusPlus.Observer
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.ProductTree
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Lifecycle
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{ReviewAuthority, ReviewHandoff}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDelivery
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DeliveryCloseout
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @typep mcp_tool_result :: {:ok, map()} | {:error, integer(), String.t(), map()}

  @tools ["approve_review", "sync_pr", "close_work_package"]

  @spec tools() :: [String.t()]
  def tools, do: @tools

  @spec call(String.t(), Config.t(), Terminal.t() | nil, map()) :: mcp_tool_result()
  def call("approve_review" = tool, %Config{} = config, %Terminal{} = terminal, arguments) do
    case ReviewAuthority.approve(config.repo, terminal, arguments) do
      {:ok, receipt} ->
        package = config.repo.get!(WorkPackage, arguments["work_package_id"])
        refreshed = WorkPackageLaunch.refresh_assignments(config.repo, package.work_request_id, [arguments])
        {:ok, ToolResult.receipt_result(Map.merge(receipt, Map.take(refreshed, ["assignment_refresh_failed"])))}

      {:error, reason} when reason in [:chief_only, :review_owner_required] ->
        {:error, -32_003, "Forbidden", %{"tool" => tool, "reason" => Atom.to_string(reason)}}

      {:error, :review_changed} ->
        {:error, -32_009, "No matching review decision", %{"tool" => tool, "reason" => "review_changed", "next_action" => "Refresh with sync_pr and check the review on the board."}}

      {:error, reason} ->
        orchestrator_error(reason, tool)
    end
  end

  def call("sync_pr", %Config{} = config, %Terminal{} = terminal, arguments) do
    with {:ok, work_request_id} <- required_argument(arguments, "work_request_id"),
         {:ok, work_package_id} <- required_argument(arguments, "work_package_id"),
         {:ok, work_request, work_package} <- WorkRequestScope.work_package_scope(config.repo, work_request_id, work_package_id),
         scope = WorkRequestPayloads.redacted_work_request_scope(work_request),
         {:ok, pr_sync} <- OrchestratorPRSync.sync(config.repo, Actor.from_terminal(terminal), work_package, arguments),
         {:ok, result} <- orchestrator_sync_pr_result(config.repo, work_package.id, pr_sync, scope) do
      {:ok, result}
    else
      {:tool_error, reason} -> invalid_params_error("sync_pr", reason)
      {:error, :not_found} -> not_found_error("sync_pr")
      {:error, _code, _message, _data} = error -> error
      {:error, reason} -> orchestrator_error(reason, "sync_pr")
    end
  end

  def call("close_work_package", %Config{} = config, %Terminal{} = terminal, arguments) do
    tool = "close_work_package"

    with {:ok, work_package_id} <- required_argument(arguments, "work_package_id"),
         {:ok, outcome} <- close_outcome(arguments),
         {:ok, attrs} <- close_attrs(arguments, work_package_id, outcome, terminal),
         {:ok, work_request_id} <- work_request_id_argument(config.repo, arguments),
         {:ok, work_request, package} <- WorkRequestScope.work_package_scope(config.repo, work_request_id, work_package_id),
         :ok <- require_successor_in_work_request(config.repo, work_request, attrs),
         {:ok, delivery} <- close(config.repo, package, attrs, terminal, arguments["replacement"]),
         {:ok, work_package} <- WorkPackageRepository.get(config.repo, work_package_id) do
      {:ok,
       ToolResult.tool_result(%{
         "work_package" => work_package_payload(work_package),
         "work_package_delivery" => WorkRequestPayloads.work_package_delivery(delivery),
         "work_request" => WorkRequestPayloads.work_request_mutation(work_request)
       })}
    else
      {:tool_error, reason} -> invalid_params_error(tool, reason)
      {:error, :not_found} -> not_found_error(tool)
      {:error, reason} -> close_error(reason)
    end
  end

  # A repeat by a chief or the owner returns the recorded ending, identified
  # by its outcome and evidence.
  defp close(repo, %WorkPackage{id: work_package_id} = package, attrs, terminal, replacement) do
    case recorded_same_close(repo, work_package_id, attrs) do
      {:ok, existing} ->
        {:ok, existing}

      :none ->
        check = ReviewHandoff.prepare(repo, package, attrs)
        record_close(repo, package.work_request_id, work_package_id, attrs, {terminal, check, replacement})
    end
  end

  defp recorded_same_close(repo, work_package_id, attrs) do
    existing = repo.get_by(WorkPackageDelivery, work_package_id: work_package_id)
    if existing && same_close?(existing, attrs), do: {:ok, existing}, else: :none
  end

  defp same_close?(%WorkPackageDelivery{outcome: outcome} = existing, %{"outcome" => outcome} = attrs) do
    outcome |> close_fields() |> Map.values() |> Enum.all?(&(Map.get(existing, String.to_existing_atom(&1)) == attrs[&1]))
  end

  defp same_close?(_existing, _attrs), do: false

  # A concurrent identical close that committed first is still this close.
  # Recheck the recorded ending before retrying an external writer conflict.
  defp record_close(repo, work_request_id, work_package_id, attrs, terminal, attempts \\ 3) do
    case closeout(repo, work_request_id, work_package_id, attrs, terminal) do
      {:ok, {delivery, cleanup_work_package, closeout_context}} ->
        DashboardPubSub.broadcast_changed()
        :ok = DeliveryCloseout.cleanup_after_commit(repo, cleanup_work_package, delivery, closeout_context)
        {:ok, delivery}

      {:error, reason} = error
      when reason in [:database_busy, :review_changed] or elem(reason, 0) == :delivery_outcome_conflict ->
        case recorded_same_close(repo, work_package_id, attrs) do
          {:ok, existing} ->
            {:ok, existing}

          :none when reason == :database_busy and attempts > 1 ->
            Process.sleep(Enum.random(20..100))
            record_close(repo, work_request_id, work_package_id, attrs, terminal, attempts - 1)

          :none ->
            error
        end

      error ->
        error
    end
  end

  defp closeout(repo, work_request_id, work_package_id, attrs, {terminal, check, replacement}) do
    mutate_product_tree(repo, work_request_id, "close_work_package", terminal_name(terminal), fn ->
      with :ok <- ReviewHandoff.record(repo, check, Map.put(attrs, "replacement", replacement)) do
        DeliveryCloseout.record_in_transaction(repo, work_request_id, work_package_id, attrs)
      end
    end)
  end

  defp close_outcome(arguments) do
    with {:ok, outcome} <- required_argument(arguments, "outcome") do
      if outcome in WorkPackageDelivery.close_outcomes(),
        do: {:ok, outcome},
        else: {:tool_error, {:invalid_enum, "outcome", WorkPackageDelivery.close_outcomes()}}
    end
  end

  # The tool's arguments, and the ending-row fields each one fills, per outcome.
  # Every listed argument is required for its outcome.
  defp close_fields("completed_no_pr"), do: %{"evidence" => "no_pr_evidence"}
  defp close_fields("superseded"), do: %{"successor_work_package_id" => "successor_work_package_id", "rationale" => "superseded_reason"}
  defp close_fields("abandoned"), do: %{"rationale" => "abandoned_rationale"}
  defp close_fields("skipped"), do: %{}

  defp close_attrs(arguments, work_package_id, outcome, %Terminal{} = terminal) do
    with {:ok, supplied} <- close_evidence_arguments(arguments),
         {:ok, key} <- optional_string_argument(arguments, "idempotency_key", "close_work_package:#{work_package_id}:#{outcome}") do
      fields = close_fields(outcome)
      missing = fields |> Map.keys() |> Enum.reject(&Map.has_key?(supplied, &1)) |> Enum.sort()
      unused = supplied |> Map.keys() |> Enum.reject(&Map.has_key?(fields, &1)) |> Enum.sort()

      cond do
        missing != [] -> {:tool_error, {:close_argument, "missing_#{hd(missing)}", outcome, missing}}
        unused != [] -> {:tool_error, {:close_argument, "argument_not_used", outcome, unused}}
        true -> {:ok, close_row(supplied, fields, outcome, key, terminal)}
      end
    end
  end

  defp close_evidence_arguments(arguments) do
    Enum.reduce_while(["evidence", "successor_work_package_id", "rationale"], {:ok, %{}}, fn name, {:ok, supplied} ->
      case optional_string_argument(arguments, name) do
        {:ok, nil} -> {:cont, {:ok, supplied}}
        {:ok, value} -> {:cont, {:ok, Map.put(supplied, name, value)}}
        {:tool_error, reason} -> {:halt, {:tool_error, reason}}
      end
    end)
  end

  defp close_row(supplied, fields, outcome, key, %Terminal{display_address: recorded_by}) do
    Enum.reduce(supplied, %{"outcome" => outcome, "idempotency_key" => key, "recorded_by" => recorded_by}, fn {name, value}, row ->
      Map.put(row, Map.fetch!(fields, name), value)
    end)
  end

  defp put_github_hold(payload, nil), do: payload

  defp put_github_hold(payload, hold) do
    sync =
      payload["pr_sync"]
      |> Map.put("github_hold", hold)
      |> Map.update("readiness_reasons", ["observation_stale"], &["observation_stale" | &1])
      |> Map.put_new("next_action", "wait")

    Map.merge(payload, %{"next_action" => sync["next_action"], "pr_sync" => sync})
  end

  defp orchestrator_sync_pr_result(repo, work_package_id, %{status: status} = pr_sync, scope)
       when status in ["merged", "already_merged", "dispatched", "ready"] do
    with {:ok, work_package} <- WorkPackageRepository.get(repo, work_package_id) do
      hold = if Lifecycle.in_flight?(work_package), do: Observer.github_hold(repo.get(Observer.Observation, work_package_id))

      payload = %{
        "work_package" => work_package_payload(work_package),
        "pr_sync" => json_safe_payload(pr_sync),
        "scope" => scope
      }

      {:ok, ToolResult.tool_result(put_github_hold(payload, hold))}
    end
  end

  defp orchestrator_sync_pr_result(_repo, _work_package_id, pr_sync, _scope) do
    data =
      pr_sync
      |> json_safe_payload()
      |> Map.take(~w(reason expected_repository actual_repository expected_base_branch actual_base_branch expected_head_sha actual_head_sha delivery_error))
      |> Map.put("tool", "sync_pr")
      |> Map.put_new("reason", "terminal_pr_sync_failed")

    {:error, -32_602, "Invalid params", data}
  end

  defp work_request_id_argument(repo, arguments) do
    case Map.get(arguments, "work_request_id") do
      id when is_binary(id) and id != "" ->
        {:ok, id}

      _derived_from_package ->
        with {:ok, work_package_id} <- required_argument(arguments, "work_package_id"),
             {:ok, %WorkPackage{work_request_id: id}} when is_binary(id) <- WorkPackageRepository.get(repo, work_package_id) do
          {:ok, id}
        else
          {:ok, %WorkPackage{}} -> {:error, :not_found}
          error -> error
        end
    end
  end

  defp require_successor_in_work_request(repo, %WorkRequest{} = work_request, attrs) do
    case Map.get(attrs, "successor_work_package_id") do
      nil ->
        :ok

      successor_work_package_id ->
        case WorkRequestService.get_work_package(repo, work_request.id, successor_work_package_id) do
          {:ok, _successor} -> :ok
          {:error, :not_found} -> {:tool_error, "successor_work_package_out_of_scope"}
          {:error, reason} -> {:error, reason}
        end
    end
  end

  defp terminal_name(%Terminal{display_address: address}), do: address

  defp mutate_product_tree(repo, work_request_id, tool, created_by, mutation_fun) do
    Repository.write(repo, fn ->
      with {:ok, result} <- mutation_fun.(),
           {:ok, _revision} <- record_current_product_tree_revision(repo, work_request_id, tool, created_by) do
        {:ok, result}
      end
    end)
  end

  defp record_current_product_tree_revision(repo, work_request_id, tool, created_by) do
    case Dashboard.work_request_detail(repo, work_request_id, include_live_signals?: false) do
      {:ok, detail} -> record_product_tree_revision(repo, work_request_id, tool, created_by, detail)
      {:error, reason} = error -> if missing_product_tree_schema_error?(reason), do: {:ok, nil}, else: error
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
      {:error, reason} = error -> if missing_product_tree_schema_error?(reason), do: {:ok, nil}, else: error
      result -> result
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

  defp product_tree_revision_reason("close_work_package"), do: "WorkPackage closed through MCP."

  defp close_error(:review_changed), do: close_refused("review_changed", "unknown", "superseded", "Refresh the original review with sync_pr and retry.")

  defp close_error(:review_in_progress),
    do:
      close_refused(
        "review_in_progress",
        "in_review",
        "superseded",
        "Keep the original package, branch and review. Attach a replacement PR with sync_pr. For a planned split or redesign supply replacement.kind, change and cases."
      )

  defp close_error(%Ecto.Changeset{} = changeset),
    do: changeset_invalid_params_error("close_work_package", "invalid_work_package_delivery", changeset)

  defp close_error({:delivery_outcome_conflict, outcome}),
    do: close_refused("delivery_outcome_conflict", "ended", outcome, "none")

  defp close_error({:ending_not_allowed, status, outcome}),
    do: close_refused("ending_not_allowed", status, outcome, nil)

  defp close_error(:idempotency_key_conflict),
    do: {:error, -32_602, "Invalid params", %{"tool" => "close_work_package", "reason" => "idempotency_key_conflict"}}

  defp close_error(reason), do: orchestrator_error(reason, "close_work_package")

  defp close_refused(reason, state, outcome, next_action) do
    data =
      %{"tool" => "close_work_package", "reason" => reason, "state" => state, "outcome" => outcome}
      |> optional_put("next_action", next_action)
      |> optional_put("allowed_outcomes", allowed_close_outcomes(state))

    {:error, -32_009, "Precondition Failed", data}
  end

  defp allowed_close_outcomes("ended"), do: nil
  defp allowed_close_outcomes(status), do: Enum.filter(WorkPackageDelivery.close_outcomes(), &(status in Lifecycle.ending_sources(&1)))

  defp orchestrator_error(:database_busy, tool) when tool in ["sync_pr", "close_work_package"], do: ErrorDetails.ledger_busy(tool)
  defp orchestrator_error(:database_busy, tool), do: service_error(:database_busy, tool)
  defp orchestrator_error({:storage_failed, _reason} = reason, tool), do: service_error(reason, tool)
  defp orchestrator_error({:migration_failed, _reason} = reason, tool), do: service_error(reason, tool)

  defp orchestrator_error({:provider_head_mismatch, expected, actual}, tool),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => "provider_head_mismatch", "expected_head_sha" => expected, "actual_head_sha" => actual}}

  defp orchestrator_error(:review_changed, "sync_pr" = tool),
    do: {:error, -32_009, "Precondition Failed", %{"tool" => tool, "reason" => "review_changed", "next_action" => "sync_pr"}}

  defp orchestrator_error(:ci_failing, tool),
    do: {:error, -32_009, "Precondition Failed", %{"tool" => tool, "reason" => "ci_failing", "next_action" => "fix the failing checks, then sync_pr"}}

  defp orchestrator_error(:stale_pr_snapshot, "sync_pr" = tool),
    do: {:error, -32_009, "Precondition Failed", %{"tool" => tool, "reason" => "stale_pr_snapshot", "next_action" => "sync_pr"}}

  defp orchestrator_error(:work_request_archived, tool),
    do: ErrorDetails.lifecycle_error(tool, :work_request_archived, %{"state" => "archived"})

  defp orchestrator_error(reason, tool),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason_text(reason)}}

  defp service_error(_reason, resource),
    do: {:error, -32_000, "Server error", %{"resource" => resource, "reason" => "ledger_unavailable"}}

  defp invalid_params_error(tool, {:invalid_changeset, reason, %Ecto.Changeset{} = changeset}) do
    changeset_invalid_params_error(tool, reason, changeset)
  end

  defp invalid_params_error(tool, {:invalid_evidence, details}) do
    {:error, -32_602, "Invalid params",
     details
     |> Map.put("tool", tool)
     |> Map.put("reason", "invalid_evidence")}
  end

  defp invalid_params_error(tool, {:close_argument, reason, outcome, arguments}),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason, "outcome" => outcome, "arguments" => arguments}}

  defp invalid_params_error(tool, {:invalid_enum, _field, _allowed_values} = reason) do
    ErrorDetails.invalid_params_error(tool, reason)
  end

  defp invalid_params_error(tool, reason),
    do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason_text(reason)}}

  defp changeset_invalid_params_error(tool, reason, %Ecto.Changeset{} = changeset) do
    ErrorDetails.changeset_invalid_params_error(tool, reason, changeset)
  end

  defp not_found_error(tool), do: {:error, -32_004, "Not found", %{"tool" => tool, "reason" => "not_found"}}

  defp optional_put(attrs, _key, nil), do: attrs
  defp optional_put(attrs, key, value), do: Map.put(attrs, key, value)

  defp reason_text(reason) when is_binary(reason), do: reason
  defp reason_text(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp reason_text(reason), do: inspect(reason)
end
