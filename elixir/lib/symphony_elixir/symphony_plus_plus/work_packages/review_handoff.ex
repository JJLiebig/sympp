defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewHandoff do
  @moduledoc """
  A live review stays on its original worktree. A split or redesign carries
  evidence in the successor's history, never an approval or a passing result.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.Planning.{ProgressEvent, Redactor, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Qualification, ReviewAuthority, WorkPackage}

  @status "review_handoff"

  # Fetch remote state before taking the ledger write lock.
  @spec prepare(module(), WorkPackage.t(), map()) :: term()
  def prepare(repo, source, %{"outcome" => "superseded"}), do: {source, Qualification.read_review(repo, source)}
  def prepare(_repo, _source, _attrs), do: nil

  @spec record(module(), term(), map()) :: :ok | {:error, term()}
  def record(_repo, nil, _attrs), do: :ok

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

      target.status != "planned" or continuation?(source, target) or repeats?(repo, target, previous) ->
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
          _ -> stored(repo, source.id) || %{}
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
    Enum.any?(previous, fn entry -> continuation?(repo.get!(WorkPackage, entry["source"]), package) end)
  end

  # Also cover a duplicate dispatched before the replacement is linked. Only
  # look up an exact goal in this request and repository, never infer similarity.
  @spec before_dispatch(module(), WorkPackage.t()) :: :ok | {:error, :review_in_progress}
  def before_dispatch(repo, package) do
    if Enum.any?(copies(repo, package), &live?(repo, &1)), do: {:error, :review_in_progress}, else: :ok
  end

  defp live?(repo, source) do
    case Qualification.read_review(repo, source) do
      {:ok, _} = result -> not ReviewAuthority.unused?(repo, source.id, result)
      _ -> false
    end
  end

  defp duplicate?(repo, package) do
    Enum.any?(copies(repo, package), fn source ->
      not ReviewAuthority.unused?(repo, source.id, :not_started) or ReviewAuthority.evidence(repo, source.id) != []
    end)
  end

  defp copies(_repo, %WorkPackage{goal: nil}), do: []

  defp copies(repo, package) do
    query =
      from(p in WorkPackage,
        where:
          p.work_request_id == ^package.work_request_id and p.repo == ^package.repo and
            p.goal == ^package.goal and p.id != ^package.id and not is_nil(p.review_id) and p.status != "ended"
      )

    query = if package.dispatched_at, do: from(p in query, where: p.dispatched_at < ^package.dispatched_at), else: query

    Enum.filter(repo.all(query), &continuation?(&1, package))
  end

  defp continuation?(source, target) do
    source.goal == target.goal and MapSet.subset?(MapSet.new(source.acceptance_criteria), MapSet.new(target.acceptance_criteria))
  end

  defp stored(repo, id) do
    observation = repo.get(Observation, id)
    observation && observation.review
  end
end
