defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewAuthority do
  @moduledoc """
  Bind Review Suite's cumulative decisions to approvals recorded on this package.
  A review can also run standalone, so the provider's decision alone grants nothing.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub
  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.{Actor, ProgressEvent, Redactor, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.ReviewStatus
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, Qualification, WorkPackage, WorkPackageDispatch}

  @status "review_approved"

  @spec approve(module(), Terminal.t(), map()) :: {:ok, {WorkPackage.t(), map()}} | {:error, term()}
  def approve(repo, terminal, %{"work_package_id" => id, "decision" => decision, "reason" => reason} = args) do
    reason = String.trim(reason)

    with %WorkPackage{} = package <- repo.get(WorkPackage, id),
         :ok <- authorize(repo, package, terminal, decision),
         {observation, {:ok, review}} <- read(repo, package),
         {:ok, expected, receipt} <- approval(review, decision, reason) do
      evidence = args |> Map.take(~w(approved_outcome consequence)) |> Map.put("reason", reason) |> Redactor.redact_output()
      persist(repo, package, terminal, expected, receipt, evidence, {observation, review})
    else
      {:error, reason} -> {:error, reason}
      _unavailable -> {:error, :review_changed}
    end
  end

  defp approval(%{"convergence" => %{"decisions" => [%{"decision" => "CONTINUE"} = receipt]}}, "CONTINUE", _reason),
    do: {:ok, :consumed, receipt}

  defp approval(%{"status" => "convergence_pause", "evidence_id" => review, "convergence" => pause}, decision, reason) do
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

  defp persist(repo, package, terminal, expected, receipt, evidence, {observation, review}) do
    repo.transaction(
      fn ->
        with ^package <- repo.get(WorkPackage, package.id),
             true <- Lifecycle.in_flight?(package),
             :ok <- authorize(repo, package, terminal, receipt["decision"]),
             :ok <- require_current(repo, package.id, observation, {:ok, review}),
             {:ok, ^review} <- continuous(Observation.last_review(observation), {:ok, review}),
             :ok <- remember(repo, package.id, observation, verify_decisions(repo, package.id, {:ok, review})),
             {:ok, result} <- record(repo, package.id, terminal, expected, receipt, evidence) do
          {package, result}
        else
          {:ok, :review_changed} -> :review_changed
          {:error, error} -> repo.rollback(error)
          _changed -> repo.rollback(:review_changed)
        end
      end,
      mode: :immediate
    )
    |> DashboardPubSub.broadcast_changed_on_success()
    |> case do
      {:ok, :review_changed} -> {:error, :review_changed}
      result -> result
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

  @type check :: {Observation.t() | nil, Observation.review_result()}

  @spec read(module(), WorkPackage.t()) :: check()
  def read(_repo, %{status: status, review_id: id}) when status == "ended" or is_nil(id), do: {nil, :none}
  def read(repo, package), do: {repo.get(Observation, package.id), Qualification.read_review(repo, package)}

  @doc "Record even a refused replay. It may be the only witness to a finding."
  @spec replay(module(), WorkPackage.t(), WorkPackage.t(), check(), keyword()) ::
          :ok | {:ok, :review_in_progress} | {:error, term()}
  def replay(_repo, package, checked, {_, :none}, _opts) do
    if WorkPackageDispatch.same_review?(package, checked), do: :ok, else: {:error, :review_in_progress}
  end

  def replay(repo, package, checked, {observation, result}, opts) do
    machine = opts[:launch_machine] || package.launch_machine
    replacing = package.review_mode != opts[:review_mode] or package.launch_machine != machine

    with true <- WorkPackageDispatch.same_review?(package, checked),
         :ok <- require_current(repo, package.id, observation, result) do
      if replacing and unused?(repo, package.id, result),
        do: remember(repo, package.id, observation, :none),
        else: retain(repo, package.id, observation, result, replacing)
    else
      {:ok, :review_changed} -> {:ok, :review_in_progress}
      _changed -> {:error, :review_in_progress}
    end
  end

  @doc "Retain new findings across an outage without applying a delayed PR snapshot or qualifying it."
  @spec require_current(module(), String.t(), Observation.t() | nil, term()) ::
          :ok | {:ok, :review_changed} | {:error, term()}
  def require_current(repo, id, observation, result) do
    current = repo.get(Observation, id)

    if current == observation do
      :ok
    else
      with true <- Observation.last_review(current) == Observation.last_review(observation),
           {_, review} = verified <- verify(repo, id, current, result),
           false <- clear?(review),
           :ok <- remember(repo, id, current, verified) do
        {:ok, :review_changed}
      else
        _changed -> {:error, :review_changed}
      end
    end
  end

  defp retain(repo, id, observation, result, replacing) do
    previous = Observation.last_review(observation)
    current = continuous(previous, result)
    recoverable = result in [:not_started, :unknown] and clear?(previous) and approvals(repo, id) == []
    available = match?({:ok, _}, current) or recoverable

    with :ok <- remember(repo, id, observation, verify_decisions(repo, id, current)) do
      if not replacing and available, do: :ok, else: {:ok, :review_in_progress}
    end
  end

  # A non-qualifying read can expose a finding, but cannot lift a hold by
  # reporting a new acceptance. Only a sweep or sync checks the whole PR.
  defp remember(repo, id, observation, result) do
    observation = observation || %Observation{work_package_id: id}
    attrs = Observation.review_attributes(observation, result)

    stale = if attrs.review["done"] == true and attrs.review != observation.review, do: ["review"], else: attrs.stale
    attrs = %{attrs | stale: Enum.uniq(observation.stale ++ stale)}

    changeset = Ecto.Changeset.change(observation, Map.put(attrs, :observed_at, DateTime.utc_now(:microsecond)))
    with {:ok, _stored} <- repo.insert_or_update(changeset), do: :ok
  end

  @doc "Only a never-started or cleanly completed cycle can release its reservation."
  @spec unused?(module(), String.t(), term()) :: boolean()
  def unused?(repo, id, result) do
    previous = Observation.last_review(repo.get(Observation, id))

    approvals(repo, id) == [] and
      case continuous(previous, result) do
        :none -> clear?(previous)
        :not_started -> clear?(previous)
        {:ok, review} -> clear?(review)
        _unknown -> false
      end
  end

  defp clear?(nil), do: true

  defp clear?(%{"status" => "passed", "done" => true} = review) do
    count(review) == 0 and not ReviewStatus.unresolved?(review) and
      (is_nil(review["convergence"]) or match?(%{"accepted_findings_heads" => 0, "decisions" => []}, review["convergence"]))
  end

  defp clear?(_review), do: false

  defp continuous(%{} = previous, {state, review} = result) do
    cond do
      not linked?(previous, review) or previous["branch"] not in [nil, review["branch"]] -> :unknown
      state == :unknown or lost_count?(previous, review) -> incomplete(previous, review)
      restarted?(previous, review) and not clear?(previous) -> :unknown
      true -> result
    end
  end

  defp continuous(_previous, result), do: result

  # An unreadable or undercounted successor still supersedes its ancestor.
  # Keep the last verified evidence and require that entire path to recover.
  defp incomplete(previous, review) do
    pending = %{"branch" => review["branch"], "required_chain" => chain(review), "done" => false, "status" => "unknown"}

    {:unknown, Map.put(Map.merge(previous, pending), "chain_count", max(count(previous), count(review)))}
  end

  defp lost_count?(previous, review) do
    same = previous["evidence_id"] == review["evidence_id"]

    count(review) < count(previous) or
      ((same or review["done"] != true) and leaf_count(review) < leaf_count(previous))
  end

  defp restarted?(previous, review) do
    previous["evidence_id"] == review["evidence_id"] and previous["started_at"] != nil and
      previous["started_at"] != review["started_at"]
  end

  defp count(cycle), do: max(cycle["chain_count"] || 0, leaf_count(cycle))
  defp leaf_count(cycle), do: get_in(cycle, ["convergence", "accepted_findings_heads"]) || 0

  # Older observations only identified the leaf.
  defp linked?(%{"required_chain" => required}, review), do: List.starts_with?(chain(review), required)
  defp linked?(%{"predecessors" => _} = previous, review), do: List.starts_with?(chain(review), chain(previous))
  defp linked?(previous, review), do: previous["evidence_id"] in chain(review)

  defp chain(%{"required_chain" => required}), do: required
  defp chain(review), do: Enum.reverse([review["evidence_id"] | Map.get(review, "predecessors", [])])

  @doc "A branch refusal commits verified review evidence alone, even on the first discovery."
  @spec require_branch(module(), String.t(), Observation.t() | nil, term(), String.t() | nil, String.t() | nil) ::
          :ok | {:ok, :pr_reference_mismatch} | {:error, term()}
  def require_branch(_repo, _id, _observation, result, _branch, _attached) when result in [:none, :deferred], do: :ok

  def require_branch(repo, id, observation, result, branch, attached) do
    review =
      case result do
        {_, current} -> current
        _missing -> Observation.last_review(observation)
      end

    if (review["branch"] || attached) in [nil, branch] do
      :ok
    else
      with :ok <- remember(repo, id, observation, result), do: {:ok, :pr_reference_mismatch}
    end
  end

  @spec verify(module(), String.t(), Observation.t() | nil, term()) :: term()
  def verify(_repo, _id, _observation, result) when result in [:none, :deferred], do: result

  def verify(repo, id, observation, result) do
    verify_decisions(repo, id, continuous(Observation.last_review(observation), result))
  end

  defp verify_decisions(repo, id, {:ok, review} = result) do
    used = get_in(review, ["convergence", "decisions"]) || []
    approved = approvals(repo, id)

    if is_list(used) and Enum.take(approved, length(used)) == used and (review["done"] != true or used == approved) do
      result
    else
      action = if approved == [] and match?([%{"decision" => "CONTINUE"}], used), do: "approve_review", else: "split_or_redesign"
      {:ok, Map.merge(review, %{"status" => "unauthorized_review_decision", "next_action" => action, "done" => false})}
    end
  end

  defp verify_decisions(_repo, _id, result), do: result
end
