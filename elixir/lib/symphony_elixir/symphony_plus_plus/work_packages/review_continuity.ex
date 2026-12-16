defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewContinuity do
  @moduledoc """
  Check ownership in the ledger write that activates or edits work. Sync order
  and provider availability cannot change which package started a correction.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.FactoryRepos
  alias SymphonyElixir.SymphonyPlusPlus.Planning.{Artifact, Redactor, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, WorkPackage}

  @contract "review_contract"

  @doc "Resolve checkout origins outside the transaction. Only the write decides ownership."
  @spec keys(module(), String.t(), [String.t()]) :: map()
  def keys(repo, request, targets) do
    open =
      from(p in WorkPackage,
        where: p.work_request_id == ^request and p.status in ^Lifecycle.open_statuses(),
        select: p.repo,
        distinct: true
      )

    (targets ++ repo.all(open)) |> Enum.uniq() |> Map.new(&{&1, FactoryRepos.scope_key(&1)})
  end

  # Read all current and saved identities once per write. For an atomic plan
  # edit the rows already hold the final contracts, so include their originals.
  @spec snapshot(module(), String.t(), map(), map()) :: {:ok, map()} | {:error, term()}
  def snapshot(repo, request, keys, originals) do
    active =
      repo.all(
        from(p in WorkPackage,
          left_join: a in Artifact,
          on: a.work_package_id == p.id and a.kind == @contract,
          where: p.work_request_id == ^request and p.status in ^Lifecycle.in_flight_statuses(),
          select: {map(p, [:id, :repo, :goal, :acceptance_criteria]), a}
        )
      )

    if Enum.all?(active, fn {p, _} -> Map.has_key?(keys, p.repo) end) and
         Enum.all?(originals, fn {_, p} -> Map.has_key?(keys, p.repo) end) do
      {:ok,
       Map.new(active, fn {p, artifact} ->
         current = identity(p, keys)
         original = if old = originals[p.id], do: identity(old, keys), else: current
         held = Enum.uniq([original | saved(artifact)])
         {p.id, %{artifact: artifact, held: held, current: current, move: repo_move(original, current)}}
       end)}
    else
      {:error, :work_request_scope_changed}
    end
  end

  @spec claim(module(), WorkPackage.t(), map()) :: :ok | {:error, term()}
  def claim(repo, package, keys) do
    with {:ok, snapshot} <- snapshot(repo, package.work_request_id, keys, %{}),
         do: claim(repo, package, keys, snapshot)
  end

  @spec edit(module(), WorkPackage.t(), WorkPackage.t(), map(), map()) :: :ok | {:error, term()}
  def edit(repo, old, updated, keys, snapshot) do
    cond do
      not Lifecycle.in_flight?(old) -> :ok
      old.repo == updated.repo and identity(old, keys) == identity(updated, keys) -> :ok
      true -> claim(repo, updated, keys, snapshot)
    end
  end

  defp claim(repo, package, keys, snapshot) do
    if Map.has_key?(keys, package.repo) do
      own = Map.get(snapshot, package.id, %{held: [], artifact: nil})
      candidate = identity(package, keys)

      owner =
        Enum.find(snapshot, fn {id, sibling} ->
          id != package.id and Enum.any?(claims(own, sibling), &takeover?(candidate, own.held, &1))
        end)

      case owner do
        {id, _} -> {:error, {:review_in_progress, id}}
        nil -> remember(repo, package, own, candidate)
      end
    else
      {:error, :work_request_scope_changed}
    end
  end

  # A repo-only move of two independent slices preserves their relationship.
  # Check the same destination incumbents as move_work_request, plus any exact collision.
  defp repo_move(original, current) do
    if original != current and Map.put(original, "repo", current["repo"]) == current,
      do: {original["repo"], current["repo"]}
  end

  defp claims(%{move: move, current: a}, %{move: move, current: b, held: held}) when move != nil and a != b, do: held
  defp claims(_, sibling), do: Enum.uniq([sibling.current | sibling.held])

  defp saved(nil), do: []
  defp saved(artifact), do: artifact.metadata["contracts"]

  # An imported checkout can change origin without a ledger edit.
  defp remember(repo, package, own, candidate) do
    contracts =
      case FactoryRepos.repository_scope(package.repo) do
        {:ok, _, _} -> own.held
        {:error, :invalid_repo_remote} -> [candidate | own.held]
      end
      |> Enum.uniq()

    if MapSet.new(contracts) == MapSet.new(saved(own.artifact)) do
      :ok
    else
      with {:ok, _} <- save(repo, package.id, own.artifact, %{"contracts" => contracts}), do: :ok
    end
  end

  defp save(repo, id, nil, metadata) do
    Repository.append_artifact(repo, %{
      work_package_id: id,
      path: "review-contracts.json",
      kind: @contract,
      title: "Review contracts",
      metadata: metadata
    })
  end

  defp save(repo, _id, artifact, metadata), do: Repository.update_artifact(repo, artifact, %{metadata: metadata})

  defp identity(package, keys) do
    %{
      "repo" => Redactor.json_safe(Map.fetch!(keys, package.repo)),
      "goal" => normalize(package.goal),
      "criteria" => package.acceptance_criteria |> Enum.map(&normalize/1) |> Enum.uniq() |> Enum.sort()
    }
    |> Redactor.redact_output()
  end

  defp normalize(value), do: value |> to_string() |> String.trim()

  # A later independent subset cannot block extending the original, but
  # narrowing the original to that exact subset would duplicate its review.
  defp takeover?(candidate, held, sibling) do
    covers?(candidate, sibling) and
      (candidate == sibling or not Enum.any?(held, &covers?(&1, sibling)))
  end

  defp covers?(candidate, prior) do
    candidate["repo"] == prior["repo"] and candidate["goal"] == prior["goal"] and
      MapSet.subset?(MapSet.new(prior["criteria"]), MapSet.new(candidate["criteria"]))
  end
end
