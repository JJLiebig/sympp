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

  @spec edit(module(), WorkPackage.t(), WorkPackage.t(), map()) :: :ok | {:error, term()}
  def edit(repo, old, updated, keys) do
    cond do
      not Lifecycle.in_flight?(old) -> :ok
      not Map.has_key?(keys, old.repo) or not Map.has_key?(keys, updated.repo) -> {:error, :work_request_scope_changed}
      old.repo == updated.repo and identity(old, keys) == identity(updated, keys) -> :ok
      true -> claim(repo, updated, keys, [identity(old, keys)])
    end
  end

  @spec claim(module(), WorkPackage.t(), map()) :: :ok | {:error, term()}
  def claim(repo, package, keys), do: claim(repo, package, keys, [])

  defp claim(repo, package, keys, previous) do
    query =
      from(p in WorkPackage,
        left_join: a in Artifact,
        on: a.work_package_id == p.id and a.kind == @contract,
        where: p.work_request_id == ^package.work_request_id and p.status in ^Lifecycle.in_flight_statuses(),
        select: {map(p, [:id, :repo, :goal, :acceptance_criteria]), a.metadata}
      )

    active = repo.all(query)

    if Map.has_key?(keys, package.repo) and Enum.all?(active, fn {p, _} -> Map.has_key?(keys, p.repo) end) do
      {own, siblings} = Enum.split_with(active, fn {p, _} -> p.id == package.id end)
      saved = for {_, contract} <- own, contract != nil, do: contract
      held = previous ++ saved
      candidate = identity(package, keys)

      case owner(siblings, keys, candidate, held) do
        {p, _} -> {:error, {:review_in_progress, p.id}}
        nil -> remember(repo, package, previous, candidate, saved)
      end
    else
      {:error, :work_request_scope_changed}
    end
  end

  defp owner(siblings, keys, candidate, held) do
    Enum.find(siblings, fn {p, prior} ->
      takeover?(candidate, held, identity(p, keys)) or (prior != nil and takeover?(candidate, held, prior))
    end)
  end

  # Remote names are stable until edited. An imported checkout can change
  # origin without a ledger edit, so capture its resolved identity on entry.
  defp remember(repo, package, previous, candidate, saved) do
    snapshots =
      case FactoryRepos.repository_scope(package.repo) do
        {:ok, _, _} -> previous
        {:error, :invalid_repo_remote} -> [candidate | previous]
      end

    (Enum.uniq(snapshots) -- saved)
    |> Enum.reduce_while(:ok, fn contract, :ok ->
      attrs = %{
        work_package_id: package.id,
        path: "review-contract-#{package.contract_revision}-#{if contract == candidate, do: "current", else: "prior"}.json",
        kind: @contract,
        title: "Active review contract",
        metadata: contract
      }

      case Repository.append_artifact(repo, attrs) do
        {:ok, _} -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  defp identity(package, keys) do
    %{
      "repo" => Redactor.json_safe(Map.fetch!(keys, package.repo)),
      "goal" => normalize(package.goal),
      "criteria" => package.acceptance_criteria |> Enum.map(&normalize/1) |> Enum.uniq() |> Enum.sort()
    }
    |> Redactor.redact_output()
  end

  defp normalize(value), do: value |> to_string() |> String.downcase() |> String.split() |> Enum.join(" ")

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
