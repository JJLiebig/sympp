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

  @spec check(module(), WorkPackage.t()) :: :ok | {:error, term()}
  def check(repo, package) do
    candidate = identity(package)

    siblings =
      from(p in WorkPackage,
        left_join: a in Artifact,
        on: a.work_package_id == p.id and a.kind == @previous,
        where: p.work_request_id == ^package.work_request_id and p.id != ^package.id,
        where: p.status in ^Lifecycle.in_flight_statuses(),
        select: {map(p, [:id, :repo, :goal, :acceptance_criteria]), a.metadata}
      )

    case Enum.find(repo.all(siblings), fn {active, prior} ->
           covers?(candidate, identity(active)) or (prior != nil and covers?(candidate, prior))
         end) do
      {active, _} -> {:error, {:review_in_progress, active.id}}
      nil -> :ok
    end
  end

  @spec edit(module(), WorkPackage.t(), WorkPackage.t()) :: :ok | {:error, term()}
  def edit(repo, old, updated) do
    if Lifecycle.in_flight?(old) and identity(old) != identity(updated) do
      with :ok <- check(repo, updated),
           {:ok, _artifact} <- remember(repo, old) do
        :ok
      end
    else
      :ok
    end
  end

  # A scope edit must not free the original contract for a second dispatch.
  defp remember(repo, package) do
    Repository.append_artifact(repo, %{
      work_package_id: package.id,
      path: "review-contract-#{package.contract_revision}.json",
      kind: @previous,
      title: "Previous review contract",
      metadata: identity(package)
    })
  end

  defp identity(package) do
    %{
      "repo" => repository(package.repo),
      "goal" => normalize(package.goal),
      "criteria" => package.acceptance_criteria |> Enum.map(&normalize/1) |> Enum.uniq() |> Enum.sort()
    }
    |> Redactor.redact_output()
  end

  defp repository(value) do
    case FactoryRepos.repository_scope(value) do
      {:ok, _, {:github, key}} -> key
      _ -> String.trim(value)
    end
  end

  defp normalize(value), do: value |> to_string() |> String.downcase() |> String.split() |> Enum.join(" ")

  defp covers?(candidate, prior) do
    candidate["repo"] == prior["repo"] and candidate["goal"] == prior["goal"] and
      MapSet.subset?(MapSet.new(prior["criteria"]), MapSet.new(candidate["criteria"]))
  end
end
