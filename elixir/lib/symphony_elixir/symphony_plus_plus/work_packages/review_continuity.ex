defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewContinuity do
  @moduledoc """
  Check ownership in the ledger write that activates or edits work. Sync order
  and provider availability cannot change which package started a correction.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.FactoryRepos
  alias SymphonyElixir.SymphonyPlusPlus.Planning.{Artifact, Redactor, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, WorkPackage}

  @previous "review_contract"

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

  @spec check(module(), WorkPackage.t(), map()) :: :ok | {:error, term()}
  def check(repo, package, keys), do: check(repo, package, keys, nil)

  defp check(repo, package, keys, before) do
    siblings =
      from(p in WorkPackage,
        left_join: a in Artifact,
        on: a.work_package_id == p.id and a.kind == @previous,
        where: p.work_request_id == ^package.work_request_id and p.id != ^package.id,
        where: p.status in ^Lifecycle.in_flight_statuses(),
        select: {map(p, [:id, :repo, :goal, :acceptance_criteria]), a.metadata}
      )

    active = repo.all(siblings)

    if Map.has_key?(keys, package.repo) and Enum.all?(active, fn {p, _} -> Map.has_key?(keys, p.repo) end) do
      candidate = identity(package, keys)

      owner =
        Enum.find(active, fn {p, prior} ->
          takeover?(candidate, before, identity(p, keys)) or (prior != nil and takeover?(candidate, before, prior))
        end)

      case owner do
        {package, _} -> {:error, {:review_in_progress, package.id}}
        nil -> :ok
      end
    else
      {:error, :work_request_scope_changed}
    end
  end

  @spec edit(module(), WorkPackage.t(), WorkPackage.t(), map()) :: :ok | {:error, term()}
  def edit(repo, old, updated, keys) do
    cond do
      not Lifecycle.in_flight?(old) -> :ok
      not Map.has_key?(keys, old.repo) or not Map.has_key?(keys, updated.repo) -> {:error, :work_request_scope_changed}
      identity(old, keys) == identity(updated, keys) -> :ok
      true -> change_contract(repo, updated, keys, identity(old, keys))
    end
  end

  # A scope edit must not free the original contract for a second dispatch.
  defp change_contract(repo, package, keys, before) do
    attrs = %{
      work_package_id: package.id,
      path: "review-contract-#{package.contract_revision}-prior.json",
      kind: @previous,
      title: "Previous review contract",
      metadata: before
    }

    with :ok <- check(repo, package, keys, before),
         {:ok, _artifact} <- Repository.append_artifact(repo, attrs) do
      :ok
    end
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
  defp takeover?(candidate, before, sibling) do
    covers?(candidate, sibling) and
      (is_nil(before) or candidate == sibling or not covers?(before, sibling))
  end

  defp covers?(candidate, prior) do
    candidate["repo"] == prior["repo"] and candidate["goal"] == prior["goal"] and
      MapSet.subset?(MapSet.new(prior["criteria"]), MapSet.new(candidate["criteria"]))
  end
end
