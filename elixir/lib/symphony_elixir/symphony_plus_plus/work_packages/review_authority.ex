defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewAuthority do
  @moduledoc """
  Bind Review Suite's cumulative decisions to approvals recorded on this package.
  A review can also run standalone, so the provider's decision alone grants nothing.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.{Actor, ProgressEvent, Redactor, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, Qualification, WorkPackage}

  @status "review_approved"

  @spec approve(module(), Terminal.t(), map()) :: {:ok, {WorkPackage.t(), map()}} | {:error, term()}
  def approve(repo, terminal, %{"work_package_id" => id, "decision" => decision, "reason" => reason} = args) do
    reason = String.trim(reason)

    with %WorkPackage{} = package <- repo.get(WorkPackage, id),
         :ok <- authorize(repo, package, terminal, decision) do
      review = Qualification.read_review(repo, package)
      evidence = args |> Map.take(~w(approved_outcome consequence)) |> Map.put("reason", reason) |> Redactor.redact_output()
      persist(repo, package, terminal, review, {decision, reason}, evidence)
    else
      {:error, reason} -> {:error, reason}
      _unavailable -> {:error, :review_changed}
    end
  end

  defp approval({:ok, %{"convergence" => %{"decisions" => [%{"decision" => "CONTINUE"} = receipt]}}}, "CONTINUE", _reason),
    do: {:ok, :consumed, receipt}

  defp approval({:ok, %{"status" => "convergence_pause", "evidence_id" => review, "convergence" => pause}}, decision, reason) do
    with %{"recommendations" => [^decision], "paused_head" => head, "decisions" => used} when is_binary(head) and head != "" <- pause,
         true <- next?(used, decision) do
      if decision == "EXCEPTION" and Redactor.redact_text(reason) != reason do
        {:error, :sensitive_reason}
      else
        {:ok, used, receipt(decision, review, head, reason)}
      end
    end
  end

  defp approval(_review, _decision, _reason), do: :unavailable

  defp persist(repo, package, terminal, review, {decision, reason}, evidence) do
    repo.transaction(
      fn ->
        with ^package <- repo.get(WorkPackage, package.id),
             true <- Lifecycle.in_flight?(package),
             :ok <- authorize(repo, package, terminal, decision) do
          record_approval(repo, package, terminal, review, approval(review, decision, reason), evidence)
        else
          {:error, error} -> repo.rollback(error)
          _changed -> repo.rollback(:review_changed)
        end
      end,
      mode: :immediate
    )
    |> case do
      {:ok, {:error, reason}} -> {:error, reason}
      result -> result
    end
  end

  # A premature or mismatched approval may be the first read of a finding.
  # Retain that evidence without granting a decision or qualifying the package.
  defp record_approval(repo, package, terminal, review, approval, evidence) do
    with {:ok, expected, receipt} <- approval,
         {:ok, result} <- record(repo, package.id, terminal, expected, receipt, evidence) do
      {package, result}
    else
      {:error, error} when error not in [:review_changed, :sensitive_reason] ->
        repo.rollback(error)

      refused ->
        retain(repo, package, review)
        if refused == {:error, :sensitive_reason}, do: refused, else: {:error, :review_changed}
    end
  end

  defp authorize(repo, package, %Terminal{role: "orchestrator"} = terminal, "CONTINUE") do
    case Ownership.require_owner(repo, package.work_request_id, terminal) do
      :ok -> :ok
      _refused -> {:error, :review_owner_required}
    end
  end

  defp authorize(_repo, _package, %Terminal{role: "chief"}, "EXCEPTION"), do: :ok
  defp authorize(_repo, _package, _terminal, "EXCEPTION"), do: {:error, :chief_only}
  defp authorize(_repo, _package, _terminal, _decision), do: {:error, :review_owner_required}

  defp next?([], "CONTINUE"), do: true
  defp next?([%{"decision" => "CONTINUE"}], "EXCEPTION"), do: true
  defp next?(_used, _decision), do: false

  defp record(repo, id, terminal, expected, receipt, evidence) do
    approved = approvals(repo, id)

    cond do
      is_list(expected) and approved == expected ++ [receipt] ->
        {:ok, approval_result(receipt, evidence["reason"])}

      approved == expected or (expected == :consumed and approved == []) ->
        append(repo, id, Actor.from_terminal(terminal), receipt, evidence, expected == :consumed)

      true ->
        {:error, :review_changed}
    end
  end

  defp approval_result(%{"decision" => "EXCEPTION"} = receipt, reason), do: receipt |> Map.take(~w(review head decision)) |> Map.put("reason", reason)
  defp approval_result(receipt, _reason), do: Map.take(receipt, ~w(review head decision))

  defp append(repo, id, actor, receipt, evidence, consumed) do
    attrs = %{
      "status" => @status,
      "summary" => if(consumed, do: "Confirmed consumed review CONTINUE", else: "Approved review " <> receipt["decision"]),
      "payload" => Map.merge(evidence, %{"receipt" => receipt, "already_consumed" => consumed}),
      "idempotency_key" => "review_approved:" <> receipt["decision"]
    }

    with {:ok, event} <- Repository.append_audit_progress_event_for_work_package(repo, actor, id, attrs) do
      result = approval_result(receipt, evidence["reason"])

      if consumed do
        {:ok, Map.merge(result, %{"already_consumed" => true, "reason" => event.payload["reason"], "actor_id" => event.actor_id, "next_action" => "sync_pr"})}
      else
        {:ok, result}
      end
    end
  end

  @spec evidence(module(), String.t()) :: [map()]
  def evidence(repo, id) do
    from(event in ProgressEvent, where: event.work_package_id == ^id and event.status == @status, order_by: event.sequence, select: event.payload)
    |> repo.all()
  end

  defp approvals(repo, id), do: Enum.map(evidence(repo, id), & &1["receipt"])

  @doc "Keep only public decision identity. Never store a provider-supplied reason."
  @spec convergence(term(), [String.t()]) :: map() | nil
  def convergence(%{} = data, chain) do
    decisions =
      case Map.get(data, "decisions", []) do
        values when is_list(values) and length(values) <= 2 -> Enum.map(values, &normalize(&1, chain))
        _invalid -> :invalid
      end

    flags = {data["continue_used"], data["exception_used"]}
    used = if consistent?(flags, decisions), do: decisions, else: :invalid
    data |> Map.take(~w(accepted_findings_heads recommendations paused_head)) |> Map.put("decisions", used)
  end

  def convergence(_absent, _chain), do: nil

  # Older cycles do not report either flag.
  defp consistent?({nil, nil}, []), do: true
  defp consistent?({false, false}, []), do: true
  defp consistent?({true, false}, [%{"decision" => "CONTINUE"}]), do: true
  defp consistent?({true, true}, [%{"decision" => "CONTINUE"}, %{"decision" => "EXCEPTION"}]), do: true
  defp consistent?(_flags, _decisions), do: false

  # Successors carry this legacy decision unchanged. The dispatch review is the
  # stable identity across the verified chain. No historical head was reported.
  defp normalize(%{"decision" => "CONTINUE", "reason" => "budget_exhausted"} = item, chain) when map_size(item) == 2,
    do: %{"decision" => "CONTINUE", "review" => List.last(chain)}

  defp normalize(%{"decision" => decision, "review" => review, "head" => head} = item, chain) when is_binary(head) do
    if review in chain and Regex.match?(~r/\A[0-9a-f]{40}\z/, head), do: receipt(decision, review, head, item["reason"])
  end

  defp normalize(_invalid, _chain), do: nil

  defp receipt(decision, review, head, reason) do
    fields = %{"decision" => decision, "review" => review, "head" => head}

    if decision == "EXCEPTION" and is_binary(reason),
      do: Map.put(fields, "reason_hash", Base.encode16(:crypto.hash(:sha256, reason))),
      else: fields
  end

  @doc "Check fresh provider evidence against the ledger inside the write that would discard a review."
  @spec unused?(module(), WorkPackage.t(), Qualification.review_result()) :: boolean()
  def unused?(repo, package, result) do
    previous = repo.get(Observation, package.id) |> Observation.last_review()
    approvals(repo, package.id) == [] and unused_cycle?(package, result, previous)
  end

  defp unused_cycle?(%WorkPackage{review_id: nil}, :none, nil), do: true
  defp unused_cycle?(_package, :not_started, nil), do: true

  defp unused_cycle?(_package, {:ok, %{"done" => true, "status" => "passed", "provider_status" => "done"} = review}, previous),
    do: not findings?(review) and not findings?(previous)

  defp unused_cycle?(_package, _result, _previous), do: false

  @doc false
  @spec findings?(map() | nil) :: boolean()
  def findings?(nil), do: false

  def findings?(review) do
    review["predecessor_used"] == true or review["status"] in ~w(awaiting_reply deadlock convergence_pause fast_cap) or
      spent?(review["convergence"]) or comments?(review["comments"]) or comments?(review["deslop_comments"])
  end

  # Review Suite omits convergence for an active allowance with zero corrections.
  defp spent?(nil), do: false
  defp spent?(%{"accepted_findings_heads" => 0, "decisions" => []}), do: false
  defp spent?(_used_or_invalid), do: true

  defp comments?(counts), do: Enum.any?(~w(open replied not_addressed deadlock addressed), fn key -> (counts[key] || 0) > 0 end)

  # Keep evidence seen only by a refused replay without publishing it as a
  # qualification result or replacing a finding with a delayed clean read.
  @spec retain(module(), WorkPackage.t(), Qualification.review_result()) :: :ok
  def retain(repo, package, {:ok, review}) do
    observation = repo.get(Observation, package.id) || %Observation{work_package_id: package.id}

    unless findings?(Observation.last_review(observation)) do
      payload = Map.put(observation.review || %{}, "last_review", review)
      observation |> Ecto.Changeset.change(review: payload, observed_at: DateTime.utc_now(:microsecond)) |> repo.insert_or_update!()
    end

    :ok
  end

  def retain(repo, package, :unknown_after_use), do: retain(repo, package, {:ok, %{"predecessor_used" => true}})
  def retain(_repo, _package, _unavailable), do: :ok

  @spec verify(module(), String.t(), term()) :: term()
  def verify(repo, id, {:ok, review} = result) do
    used = get_in(review, ["convergence", "decisions"]) || []
    approved = approvals(repo, id)

    if is_list(used) and Enum.take(approved, length(used)) == used and (review["done"] != true or used == approved) do
      result
    else
      action = if approved == [] and match?([%{"decision" => "CONTINUE"}], used), do: "approve_review", else: "split_or_redesign"
      {:ok, Map.merge(review, %{"status" => "unauthorized_review_decision", "next_action" => action, "done" => false})}
    end
  end

  def verify(_repo, _id, result), do: result
end
