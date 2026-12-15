defmodule SymphonyElixir.SymphonyPlusPlus.MCP.WorkRequestPayloads do
  @moduledoc false

  alias SymphonyElixir.SymphonyPlusPlus.AgentFormat.WorkerContext
  alias SymphonyElixir.SymphonyPlusPlus.Asks
  alias SymphonyElixir.SymphonyPlusPlus.Dashboard
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.ProductTree
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDelivery
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DecisionFeedback
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DecisionLogEntry
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Phase
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @type repo :: module()
  @type dashboard_error :: term()

  @spec worker_context(repo(), WorkPackage.t()) :: {:ok, map()} | {:error, dashboard_error()}
  def worker_context(_repo, %WorkPackage{work_request_id: work_request_id}) when work_request_id in [nil, ""] do
    {:ok, worker_completion()}
  end

  def worker_context(repo, %WorkPackage{} = work_package) do
    with {:ok, work_request} <- WorkRequestService.get(repo, work_package.work_request_id),
         {:ok, work_packages} <- WorkRequestService.list_work_packages(repo, work_request.id),
         {:ok, tree} <- ProductTree.tree_for_work_request(repo, work_request.id),
         {:ok, execution_graph} <- ProductTree.ExecutionGraph.evaluate(repo, work_request.id, work_packages, tree),
         {:ok, selected_decisions} <- selected_decisions(repo, work_request, work_package, execution_graph, tree) do
      packages_by_id = Map.new(work_packages, &{&1.id, &1})

      direct_dependencies =
        execution_graph.effective_edges
        |> Enum.filter(&(&1.dependent_work_package_id == work_package.id))
        |> Enum.map(& &1.prerequisite_work_package_id)
        |> Enum.uniq()
        |> Enum.sort()
        |> Enum.map(&Map.fetch!(packages_by_id, &1))
        |> Enum.map(&worker_dependency/1)

      {:ok,
       worker_completion()
       |> Map.put("parent_work_request", %{
         "id" => work_request.id,
         "title" => Redactor.redact_text(work_request.title),
         "goal" => Redactor.redact_text(work_request.human_description),
         "approved_scope" => Redactor.redact_text(work_request.approved_scope),
         "constraints" => Redactor.redact_output(work_request.constraints || %{})
       })
       |> Map.put("direct_dependencies", direct_dependencies)
       |> Map.put("dependency_selections", Enum.filter(execution_graph.effective_edges, &(&1.dependent_work_package_id == work_package.id)))
       |> Map.put("selected_decisions", selected_decisions)}
    end
  end

  @spec selected_decisions(repo(), WorkRequest.t(), WorkPackage.t(), map(), map()) :: {:ok, [map()]} | {:error, term()}
  def selected_decisions(repo, work_request, work_package, graph, tree) do
    dependency_ids =
      graph.effective_edges
      |> Enum.filter(&(&1.dependent_work_package_id == work_package.id))
      |> Enum.flat_map(& &1.dependency_ids)
      |> MapSet.new()

    dependency_decision_ids =
      tree.dependency_edges
      |> Enum.filter(&MapSet.member?(dependency_ids, &1.id))
      |> Enum.map(&get_in(&1.decision_ref || %{}, ["id"]))
      |> Enum.filter(&is_binary/1)
      |> MapSet.new()

    with {:ok, decisions} <- WorkRequestService.list_decisions(repo, work_request.id) do
      references = decision_references(work_request, work_package)

      selected =
        Enum.filter(decisions, fn decision ->
          MapSet.member?(dependency_decision_ids, decision.id) or
            Enum.any?(references, &cites?(&1, decision))
        end)

      {:ok, Enum.map(selected, &worker_decision/1)}
    end
  end

  defp decision_references(work_request, work_package) do
    [
      work_package.title,
      work_package.goal,
      work_request.title,
      work_request.approved_scope,
      work_request.human_description,
      work_request.constraints,
      work_package.engineering_scope,
      work_package.acceptance_criteria,
      work_package.validation_steps,
      work_package.stop_conditions,
      work_package.review_requirement
    ]
    |> WorkerContext.agent_safe()
    |> references()
  end

  # A sequence needs the word "Decision". Bare numbers and D2/D3 are
  # common technical labels. Check ranges against existing rows only.
  @number ~S"[#D]?[1-9][0-9]{0,18}\b(?!/D?[0-9])"
  @item "#{@number}(?:\\s*[-–—]\\s*#{@number})?"
  # A comma can also start the next clause ("..., 2 seconds ..."). Only
  # continue a comma list up to another separator or the end of the citation.
  @separator ~S"\s*(?:$|[,;:!?)]|\.(?![0-9])|and\b|&)"
  @list "#{@item}(?:\\s*,\\s*#{@item}(?=#{@separator}))*(?:,?\\s+(?:and|&)\\s+#{@item})?"
  @reference ~r/(?<![\w-])wrd_[\w-]+|(?i:\bdecision\s+#{@item}|\bdecisions\s+#{@list})/u

  defp references(text) when is_binary(text) do
    @reference
    |> Regex.scan(text)
    |> Enum.flat_map(fn
      ["wrd_" <> _ = id] -> [id]
      [citation] -> sequences(citation)
    end)
  end

  defp references(values) when is_list(values), do: Enum.flat_map(values, &references/1)
  defp references(values) when is_map(values), do: references(Map.values(values))
  defp references(_value), do: []

  defp sequences(citation) do
    ~r/([0-9]+)(?:\s*[-–—]\s*[#Dd]?([0-9]+))?/
    |> Regex.scan(citation, capture: :all_but_first)
    |> Enum.map(fn
      [number] -> String.to_integer(number)
      [first, last] -> String.to_integer(first)..String.to_integer(last)//1
    end)
  end

  defp cites?(%Range{} = range, decision), do: decision.sequence in range
  defp cites?(ref, decision), do: ref == decision.id or ref == decision.sequence

  defp worker_decision(%DecisionLogEntry{} = decision) do
    %{
      "id" => decision.id,
      "sequence" => decision.sequence,
      "decision" => Redactor.redact_text(decision.decision),
      "rationale" => Redactor.redact_text(decision.rationale),
      "scope_impact" => Redactor.redact_text(decision.scope_impact)
    }
  end

  @spec work_request_cards(repo(), [WorkRequest.t()]) :: {:ok, [map()]} | {:error, term()}
  def work_request_cards(repo, work_requests) do
    with {:ok, summaries} <- Phase.load(repo, work_requests) do
      open_asks = Asks.open_counts(repo, Enum.map(work_requests, & &1.id))

      {:ok,
       Enum.map(work_requests, fn work_request ->
         summary = Map.fetch!(summaries, work_request.id)

         work_request
         |> work_request_card()
         |> put_phase(summary)
         |> optional_put("owner_status", WorkRequest.owner_status(work_request, summary.phase))
         |> optional_put("open_asks", open_asks[work_request.id])
         |> put_active_report(summary.phase, work_request.report)
       end)}
    end
  end

  @doc "Adds the WorkRequest's derived phase, and the operator's next action when there is one."
  @spec put_phase(map(), Phase.summary()) :: map()
  def put_phase(payload, %{phase: phase}) do
    payload
    |> Map.put("phase", phase)
    |> optional_put("next_action", Phase.next_action(phase))
  end

  @spec put_phase(map(), repo(), WorkRequest.t()) :: {:ok, map()} | {:error, term()}
  def put_phase(payload, repo, %WorkRequest{} = work_request) do
    with {:ok, summary} <- Phase.load_one(repo, work_request) do
      {:ok, put_phase(payload, summary)}
    end
  end

  defp put_active_report(card, "active", report) do
    card
    |> optional_put("brief", preview(report["brief"]["text"], 320))
    |> optional_put("brief_written_at", report["brief"]["written_at"])
    |> optional_put("hold", current_hold(report["parking"]))
  end

  defp put_active_report(card, _phase, _report), do: card

  defp current_hold(%{"resumed_at" => nil, "hold" => hold}), do: preview(hold, 140)
  defp current_hold(%{"resumed_at" => nil, "reason" => reason}), do: preview(reason, 140)
  defp current_hold(_parking), do: nil

  defp optional_put(map, _key, nil), do: map
  defp optional_put(map, key, value), do: Map.put(map, key, value)

  @spec work_request_card(WorkRequest.t()) :: map()
  def work_request_card(%WorkRequest{} = work_request) do
    %{
      "id" => work_request.id,
      "title" => Redactor.redact_text(work_request.title),
      "repo" => Redactor.redact_text(work_request.repo)
    }
  end

  @spec work_request(WorkRequest.t()) :: map()
  def work_request(%WorkRequest{} = work_request) do
    scope = redacted_work_request_scope(work_request)

    %{
      "id" => work_request.id,
      "title" => Redactor.redact_text(work_request.title),
      "repo" => Map.fetch!(scope, "repo"),
      "base_branch" => Map.fetch!(scope, "base_branch"),
      "work_type" => work_request.work_type,
      "human_description" => Redactor.redact_text(work_request.human_description),
      "constraints" => Redactor.redact_output(work_request.constraints || %{}),
      "desired_dispatch_shape" => work_request.desired_dispatch_shape,
      "default_review_mode" => work_request.default_review_mode,
      "creator" => work_request_creator(work_request),
      "inserted_at" => timestamp(work_request.inserted_at),
      "updated_at" => timestamp(work_request.updated_at)
    }
    |> optional_put("approved_scope", Redactor.redact_text(work_request.approved_scope))
    |> Dashboard.put_attribution("dispatched_by", work_request.dispatched_by)
  end

  @spec redacted_work_request_scope(WorkRequest.t()) :: map()
  def redacted_work_request_scope(%WorkRequest{} = work_request) do
    %{
      "repo" => Redactor.redact_text(work_request.repo),
      "base_branch" => Redactor.redact_text(work_request.base_branch)
    }
  end

  @spec work_request_mutation(WorkRequest.t()) :: map()
  def work_request_mutation(%WorkRequest{} = work_request) do
    %{
      "id" => work_request.id,
      "updated_at" => timestamp(work_request.updated_at)
    }
  end

  @spec decision_log_entry(DecisionLogEntry.t()) :: map()
  def decision_log_entry(%DecisionLogEntry{} = decision) do
    %{
      "id" => decision.id,
      "work_request_id" => decision.work_request_id,
      "sequence" => decision.sequence,
      "source_type" => Redactor.redact_text(decision.source_type),
      "source_id" => Redactor.redact_text(decision.source_id),
      "decision" => Redactor.redact_text(decision.decision),
      "rationale" => Redactor.redact_text(decision.rationale),
      "scope_impact" => Redactor.redact_text(decision.scope_impact),
      "created_by" => Redactor.redact_text(decision.created_by),
      "created_at" => timestamp(decision.created_at),
      "inserted_at" => timestamp(decision.inserted_at),
      "updated_at" => timestamp(decision.updated_at)
    }
    |> Map.merge(decision_review(decision))
  end

  # Only flagged decisions carry the operator's review.
  defp decision_review(%DecisionLogEntry{flagged: true} = decision) do
    %{
      "flagged" => true,
      "review_state" => decision.review_state,
      "feedback" => Redactor.redact_text(decision.feedback),
      "undelivered_reason" => DecisionFeedback.undelivered_reason(decision)
    }
    |> Map.reject(fn {_key, value} -> is_nil(value) end)
  end

  defp decision_review(%DecisionLogEntry{}), do: %{}

  @spec work_package(WorkPackage.t()) :: map()
  def work_package(%WorkPackage{} = work_package) do
    %{
      "id" => work_package.id,
      "work_request_id" => work_package.work_request_id,
      "group" => Redactor.redact_text(work_package.group),
      "sequence" => work_package.sequence,
      "title" => Redactor.redact_text(work_package.title),
      "goal" => Redactor.redact_text(work_package.goal),
      "kind" => work_package.kind,
      "repo" => Redactor.redact_text(work_package.repo),
      "base_branch" => Redactor.redact_text(work_package.base_branch),
      "branch_pattern" => Redactor.redact_text(work_package.branch_pattern),
      "allowed_file_globs" => Enum.map(work_package.allowed_file_globs || [], &Redactor.redact_text/1),
      "forbidden_file_globs" => Enum.map(work_package.forbidden_file_globs || [], &Redactor.redact_text/1),
      "acceptance_criteria" => Enum.map(work_package.acceptance_criteria || [], &Redactor.redact_text/1),
      "validation_steps" => Enum.map(work_package.validation_steps || [], &Redactor.redact_text/1),
      "review" => WorkerContext.agent_safe(work_package.review_requirement),
      "stop_conditions" => Enum.map(work_package.stop_conditions || [], &Redactor.redact_text/1),
      "status" => work_package.status,
      "contract_revision" => work_package.contract_revision,
      "dispatched_at" => timestamp(work_package.dispatched_at),
      "inserted_at" => timestamp(work_package.inserted_at),
      "updated_at" => timestamp(work_package.updated_at)
    }
    |> Dashboard.put_attribution("dispatched_by", work_package.dispatched_by)
  end

  @spec public_plan(map()) :: map()
  def public_plan(projection) when is_map(projection) do
    projection = json_safe_payload(projection)

    projection
    |> Map.put("dependencies", public_dependencies(Map.get(projection, "dependency_edges", [])))
    |> Map.drop(["dependency_edges", "memberships"])
  end

  @spec work_package_delivery(WorkPackageDelivery.t()) :: map()
  def work_package_delivery(%WorkPackageDelivery{} = delivery) do
    %{
      "id" => delivery.id,
      "work_request_id" => delivery.work_request_id,
      "work_package_id" => delivery.work_package_id,
      "outcome" => delivery.outcome,
      "idempotency_key" => Redactor.redact_text(delivery.idempotency_key),
      "recorded_by" => Redactor.redact_text(delivery.recorded_by),
      "recorded_at" => timestamp(delivery.recorded_at),
      "pr_url" => Redactor.redact_text(delivery.pr_url),
      "pr_number" => delivery.pr_number,
      "pr_repository" => Redactor.redact_text(delivery.pr_repository),
      "pr_merged_at" => timestamp(delivery.pr_merged_at),
      "merge_commit_sha" => Redactor.redact_text(delivery.merge_commit_sha),
      "no_pr_evidence" => Redactor.redact_text(delivery.no_pr_evidence),
      "successor_work_package_id" => delivery.successor_work_package_id,
      "superseded_reason" => Redactor.redact_text(delivery.superseded_reason),
      "abandoned_rationale" => Redactor.redact_text(delivery.abandoned_rationale),
      "inserted_at" => timestamp(delivery.inserted_at),
      "updated_at" => timestamp(delivery.updated_at)
    }
  end

  defp work_request_creator(%WorkRequest{} = work_request) do
    %{
      "kind" => work_request.creator_kind,
      "name" => Redactor.redact_text(work_request.creator_name),
      "via" => work_request.created_via
    }
  end

  defp worker_completion do
    %{"completion" => %{"next_owner" => "orchestrator", "next_action" => "return_pr_or_evidence"}}
  end

  defp worker_dependency(%WorkPackage{} = work_package) do
    %{
      "id" => work_package.id,
      "status" => work_package.status
    }
  end

  # "from" depends on "to". Older ledgers may store the same dependency as
  # "to blocks from".
  defp public_dependencies(edges) do
    edges
    |> Enum.filter(&(Map.get(&1, "kind") in ["depends_on", "blocks"]))
    |> Enum.map(fn edge ->
      {from, to} = dependency_pair(Map.get(edge, "kind"), get_in(edge, ["source", "id"]), get_in(edge, ["target", "id"]))

      edge
      |> Map.take(["id", "reason", "created_by", "created_at"])
      |> Map.merge(%{"from" => from, "to" => to})
    end)
  end

  defp dependency_pair("blocks", source, target), do: {target, source}
  defp dependency_pair(_kind, source, target), do: {source, target}

  defp timestamp(%DateTime{} = timestamp), do: DateTime.to_iso8601(timestamp)

  defp timestamp(%NaiveDateTime{} = timestamp) do
    timestamp
    |> DateTime.from_naive!("Etc/UTC")
    |> DateTime.to_iso8601()
  end

  defp timestamp(nil), do: nil

  defp json_safe_payload(payload) do
    payload
    |> Jason.encode!()
    |> Jason.decode!()
  end

  @spec preview(String.t() | nil, pos_integer()) :: String.t() | nil
  def preview(nil, _max_bytes), do: nil

  def preview(text, max_bytes) do
    text |> Redactor.redact_text() |> String.split() |> Enum.join(" ") |> clip(max_bytes)
  end

  @spec clip(String.t() | nil, pos_integer()) :: String.t() | nil
  def clip(nil, _max_bytes), do: nil

  def clip(text, max_bytes) do
    if byte_size(text) > max_bytes do
      text
      |> binary_part(0, max_bytes - 3)
      |> :unicode.characters_to_binary()
      |> case do
        {:incomplete, prefix, _trailing} -> prefix <> "…"
        prefix -> prefix <> "…"
      end
    else
      text
    end
  end
end
