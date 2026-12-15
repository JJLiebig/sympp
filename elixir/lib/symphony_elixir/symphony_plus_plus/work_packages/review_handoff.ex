defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewHandoff do
  @moduledoc """
  A live review stays on its original worktree. A split or redesign carries
  evidence in the successor's history, never an approval or a passing result.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.Planning.{ProgressEvent, Redactor, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Qualification, ReviewAuthority, WorkPackage, WorkPackageDelivery}

  @status "review_handoff"
  @contract "review_contract"

  # The plan is editable during review. Preserve only exact identities, so
  # later clarifications cannot hide work that already incurred findings.
  @spec preserve(module(), WorkPackage.t(), WorkPackage.t()) :: :ok | {:error, term()}
  def preserve(repo, %{review_id: id} = old, updated) do
    if id && {old.goal, old.acceptance_criteria} != {updated.goal, updated.acceptance_criteria} do
      with {:ok, _} <-
             Repository.append_progress_event(repo, %{
               work_package_id: old.id,
               status: @contract,
               summary: "Review contract before revision #{updated.contract_revision}",
               payload: %{review: id, goal: digest(old.goal)},
               body: Enum.map_join(old.acceptance_criteria, " ", &digest/1)
             }),
           do: :ok
    else
      :ok
    end
  end

  defp digest(value), do: Base.encode16(:crypto.hash(:sha256, value || ""))

  # Fetch remote state before taking the ledger write lock.
  @spec prepare(module(), WorkPackage.t(), map()) :: term()
  def prepare(repo, source, %{"outcome" => outcome}) when outcome in ["superseded", "abandoned"], do: {source, Qualification.read_review(repo, source)}
  def prepare(_repo, _source, _attrs), do: nil

  @spec record(module(), term(), map()) :: :ok | {:error, term()}
  def record(_repo, nil, _attrs), do: :ok

  def record(repo, {source, result}, %{"outcome" => "abandoned"}) do
    cond do
      source != repo.get(WorkPackage, source.id) ->
        {:error, :review_changed}

      ReviewAuthority.unused?(repo, source.id, result) and ReviewAuthority.evidence(repo, source.id) == [] ->
        :ok

      true ->
        with {:ok, _} <-
               Repository.append_progress_event(repo, %{
                 work_package_id: source.id,
                 status: "review_retained",
                 summary: "Retain review on abandoned work",
                 payload: %{review: source.review_id}
               }),
             do: :ok
    end
  end

  def record(_repo, {_source, :unknown}, _attrs), do: {:error, :review_changed}

  def record(repo, {source, result}, attrs) do
    with ^source <- repo.get(WorkPackage, source.id),
         %WorkPackage{} = target <- repo.get_by(WorkPackage, id: attrs["successor_work_package_id"], work_request_id: source.work_request_id) do
      transfer(repo, source, target, result, attrs["replacement"])
    else
      nil -> {:error, :not_found}
      _changed -> {:error, :review_changed}
    end
  end

  defp transfer(repo, source, target, result, replacement) do
    previous = history(repo, source.id)
    issued = ReviewAuthority.evidence(repo, source.id)

    cond do
      previous == [] and issued == [] and ReviewAuthority.unused?(repo, source.id, result) ->
        :ok

      target.status != "planned" or unchanged?(repo, source, target, replacement) or repeats?(repo, target, previous) ->
        {:error, :review_in_progress}

      true ->
        append(repo, source, target, result, issued, replacement)
    end
  end

  defp append(repo, source, target, result, issued, replacement) do
    with %{"kind" => kind, "change" => change, "cases" => cases} when kind in ["split", "redesign"] <- replacement,
         true <- Enum.all?([change, cases], &(is_binary(&1) and String.trim(&1) != "")) do
      review =
        case result do
          {:ok, review} -> review
          _ -> Observation.last_review(repo.get(Observation, source.id)) || %{}
        end

      payload = %{
        "source" => source.id,
        "target" => target.id,
        "review_id" => source.review_id,
        "machine" => source.launch_machine,
        "review" => Map.take(review, ~w(evidence_id status comments deslop_comments convergence)),
        "issued" => Enum.map(issued, &get_in(&1, ["receipt", "decision"])),
        "kind" => kind,
        "change" => change,
        "cases" => cases
      }

      with {:ok, _} <-
             Repository.append_progress_event(repo, %{
               work_package_id: target.id,
               status: @status,
               summary: "Review evidence from " <> source.id,
               payload: Redactor.redact_output(payload)
             }),
           do: :ok
    else
      _ -> {:error, :review_in_progress}
    end
  end

  @spec history(module(), String.t()) :: [map()]
  def history(repo, id) do
    entries = repo.all(from(e in ProgressEvent, where: e.work_package_id == ^id and e.status == @status, order_by: e.sequence, select: e.payload))
    Enum.flat_map(entries, fn entry -> [entry | history(repo, entry["source"])] end)
  end

  @spec check(module(), WorkPackage.t(), String.t() | nil) :: :ok | {:error, :review_in_progress}
  def check(repo, package, mode) do
    previous = history(repo, package.id)

    if (previous != [] and mode == "none") or repeats?(repo, package, previous) or duplicate?(repo, package) do
      {:error, :review_in_progress}
    else
      :ok
    end
  end

  defp repeats?(repo, package, previous) do
    Enum.any?(previous, fn entry ->
      direct = if entry["target"] == package.id, do: entry
      unchanged?(repo, repo.get!(WorkPackage, entry["source"]), package, direct)
    end)
  end

  defp unchanged?(repo, source, target, replacement) do
    continuation?(repo, source, target) and not redesign?(source, target, replacement)
  end

  # A renamed goal also changes the default engineering scope.
  defp redesign?(source, target, %{"kind" => "redesign"}) do
    scope = String.trim(target.engineering_scope || "")
    Enum.all?(["", target.goal, source.goal, source.engineering_scope], &(String.trim(&1 || "") != scope))
  end

  defp redesign?(_source, _target, _replacement), do: false

  # Also cover a duplicate dispatched before the replacement is linked. Only
  # look up an exact goal in this request and repository, never infer similarity.
  @spec check_live(module(), WorkPackage.t()) :: :ok | {:error, :review_in_progress}
  def check_live(repo, package) do
    # A later dispatch must not hold up its original owner on an unreadable host.
    blocked =
      Enum.any?(copies(repo, package), fn source ->
        (is_nil(package.review_id) or DateTime.before?(source.dispatched_at, package.dispatched_at)) and live?(repo, source)
      end)

    if blocked, do: {:error, :review_in_progress}, else: :ok
  end

  defp live?(_repo, %WorkPackage{status: "ended"}), do: false

  defp live?(repo, source) do
    not ReviewAuthority.unused?(repo, source.id, Qualification.read_review(repo, source))
  end

  defp duplicate?(repo, package) do
    Enum.any?(copies(repo, package), fn source ->
      source.status == "ended" or not ReviewAuthority.unused?(repo, source.id, :not_started) or
        ReviewAuthority.evidence(repo, source.id) != []
    end)
  end

  defp copies(_repo, %WorkPackage{goal: nil}), do: []

  defp copies(repo, package) do
    goal = digest(package.goal)

    query =
      from(p in reviewed_packages(package.id),
        left_join: c in ProgressEvent,
        on: c.work_package_id == p.id and c.status == @contract,
        where: p.work_request_id == ^package.work_request_id and p.repo == ^package.repo,
        where: p.goal == ^package.goal or json_extract_path(c.payload, ["goal"]) == ^goal,
        where: p.id != ^package.id,
        distinct: true
      )

    Enum.filter(repo.all(query), &continuation?(repo, &1, package, true))
  end

  defp reviewed_packages(target_id) do
    from(p in WorkPackage,
      left_join: d in WorkPackageDelivery,
      on: d.work_package_id == p.id and d.outcome == "superseded",
      left_join: e in ProgressEvent,
      on:
        e.work_package_id == d.successor_work_package_id and e.status == @status and
          json_extract_path(e.payload, ["source"]) == p.id,
      left_join: r in ProgressEvent,
      on: r.work_package_id == p.id and r.status == "review_retained",
      where: not is_nil(p.review_id),
      # Direct links are checked by repeats? with the recorded redesign evidence.
      where: is_nil(d.id) or d.successor_work_package_id != ^target_id,
      where: p.status != "ended" or not is_nil(e.id) or not is_nil(r.id)
    )
  end

  # The link establishes replacement. Carrying the entire acceptance set
  # means the earlier work is still required, even with a new goal or extras.
  defp continuation?(repo, source, target, match_goal \\ false) do
    current = {digest(source.goal), Enum.map(source.acceptance_criteria, &digest/1)}

    previous =
      repo.all(
        from(e in ProgressEvent,
          where: e.work_package_id == ^source.id and e.status == @contract,
          select: {e.payload, e.body}
        )
      )

    contracts = for {payload, body} <- previous, payload["review"] == source.review_id, do: {payload["goal"], String.split(body)}
    accepted = MapSet.new(target.acceptance_criteria, &digest/1)

    Enum.any?([current | contracts], fn {goal, criteria} ->
      (not match_goal or goal == digest(target.goal)) and MapSet.subset?(MapSet.new(criteria), accepted)
    end)
  end
end
