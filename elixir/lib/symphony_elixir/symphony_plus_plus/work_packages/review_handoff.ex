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
               payload: %{review: id, goal: digest(old.goal), scope: digest(String.trim(old.engineering_scope || ""))},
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

      target.status != "planned" or source.id == target.id ->
        {:error, :review_in_progress}

      true ->
        # Check the proposed link inside the same transaction as closeout.
        with :ok <- append(repo, source, target, result, issued, replacement) do
          check(repo, target, target.review_mode)
        end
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
  def history(repo, id), do: Enum.map(lineage(repo, id), &Map.delete(&1, :via))

  defp lineage(repo, id, via \\ nil) do
    entries = repo.all(from(e in ProgressEvent, where: e.work_package_id == ^id and e.status == @status, order_by: e.sequence, select: e.payload))

    Enum.flat_map(entries, fn entry ->
      kind = via || entry["kind"]
      [Map.put(entry, :via, kind) | lineage(repo, entry["source"], kind)]
    end)
  end

  @spec check(module(), WorkPackage.t(), String.t() | nil) :: :ok | {:error, :review_in_progress}
  def check(repo, package, mode) do
    previous = lineage(repo, package.id)

    if (previous != [] and mode == "none") or repeats?(repo, package, previous) or duplicate?(repo, package, previous) do
      {:error, :review_in_progress}
    else
      :ok
    end
  end

  defp repeats?(repo, package, previous) do
    scope = String.trim(package.engineering_scope || "")
    explicit = scope != "" and scope != String.trim(package.goal || "")
    accepted = MapSet.new(package.acceptance_criteria, &digest/1)

    Enum.any?(previous, fn entry ->
      source = repo.get!(WorkPackage, entry["source"])
      distinct = explicit and entry.via == "redesign"

      Enum.any?(contracts(repo, source), fn prior ->
        MapSet.subset?(prior.criteria, accepted) and (not distinct or digest(scope) in [prior.goal, prior.scope])
      end)
    end)
  end

  # Also cover a duplicate dispatched before the replacement is linked. Only
  # look up an exact goal in this request and repository, never infer similarity.
  @spec check_live(module(), WorkPackage.t()) :: :ok | {:error, :review_in_progress}
  def check_live(repo, package) do
    if duplicate?(repo, package, lineage(repo, package.id), true), do: {:error, :review_in_progress}, else: :ok
  end

  defp duplicate?(repo, package, previous, live? \\ false)
  defp duplicate?(_repo, %WorkPackage{goal: nil}, _previous, _live?), do: false

  defp duplicate?(repo, package, previous, live?) do
    goal = digest(package.goal)
    ancestors = Enum.map(previous, & &1["source"])

    query =
      from(p in reviewed_packages(),
        left_join: c in ProgressEvent,
        on: c.work_package_id == p.id and c.status == @contract,
        where: p.work_request_id == ^package.work_request_id and p.repo == ^package.repo,
        where: p.goal == ^package.goal or json_extract_path(c.payload, ["goal"]) == ^goal,
        where: p.id != ^package.id and p.id not in ^ancestors,
        distinct: true
      )

    case repo.all(query) do
      [] ->
        false

      candidates ->
        owners = [package | Enum.map(ancestors, &repo.get!(WorkPackage, &1))]
        owned = Enum.flat_map(owners, &reviewed_contracts(repo, &1))
        accepted = MapSet.new(package.acceptance_criteria, &digest/1)

        Enum.any?(candidates, fn source ->
          used = first_use(repo, source)

          prior_owner?(contracts(repo, source), goal, accepted, owned, used) and
            used?(repo, source, used, live?)
        end)
    end
  end

  defp used?(repo, source, nil, true), do: not ReviewAuthority.unused?(repo, source.id, Qualification.read_review(repo, source))
  defp used?(_repo, _source, recorded, _live?), do: not is_nil(recorded)

  defp reviewed_packages do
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
      where: p.status != "ended" or not is_nil(e.id) or not is_nil(r.id)
    )
  end

  # The first package with evidence of using a review for this work owns it.
  # An unused sibling can still have live findings that have not been synced.
  defp prior_owner?(contracts, goal, accepted, owned, used) do
    Enum.any?(contracts, fn prior ->
      prior.goal == goal and MapSet.subset?(prior.criteria, accepted) and
        not owned_before?(owned, prior, used)
    end)
  end

  defp owned_before?(owned, prior, used) do
    Enum.any?(owned, fn owner ->
      owner.goal == prior.goal and MapSet.subset?(prior.criteria, owner.criteria) and
        (is_nil(used) or owner.since < max(used, prior.since))
    end)
  end

  defp reviewed_contracts(repo, package) do
    case first_use(repo, package) do
      nil -> []
      used -> Enum.map(contracts(repo, package), &%{&1 | since: max(&1.since, used)})
    end
  end

  defp first_use(_repo, %{review_id: nil}), do: nil

  defp first_use(repo, package) do
    recorded =
      repo.one(
        from(e in ProgressEvent,
          where: e.work_package_id == ^package.id and e.status in ["review_approved", "review_retained"],
          select: min(e.inserted_at)
        )
      )

    observation = repo.get(Observation, package.id)
    review = Observation.last_review(observation)

    observed =
      if review && not ReviewAuthority.unused_snapshot?(review) do
        review["first_observed_at"] || micros(observation.inserted_at)
      end

    closed = if package.status == "ended", do: micros(package.updated_at)
    [observed, micros(recorded), closed] |> Enum.reject(&is_nil/1) |> Enum.min(fn -> nil end)
  end

  defp micros(nil), do: nil
  defp micros(time), do: DateTime.to_unix(time, :microsecond)

  defp contracts(repo, source) do
    edits =
      repo.all(
        from(e in ProgressEvent,
          where: e.work_package_id == ^source.id and e.status == @contract,
          order_by: e.sequence,
          select: {e.payload, e.body, e.inserted_at}
        )
      )
      |> Enum.filter(fn {payload, _, _} -> payload["review"] == source.review_id end)

    {previous, since} =
      Enum.map_reduce(edits, 0, fn {payload, body, edited}, start ->
        {%{goal: payload["goal"], scope: payload["scope"], criteria: MapSet.new(String.split(body)), since: start}, micros(edited)}
      end)

    current = %{goal: digest(source.goal), scope: digest(String.trim(source.engineering_scope || "")), criteria: MapSet.new(source.acceptance_criteria, &digest/1), since: since}
    [current | previous]
  end
end
