defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewHold do
  @moduledoc """
  A negative review read revokes merge eligibility independently of the
  command that requested it. Each failure invalidates all outstanding passes,
  including when the previous failure is still visible. Only qualification
  can release the hold, inside the transaction that checks the PR.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub
  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.ReviewStatus
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, Qualification, ReviewAuthority, WorkPackage}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDispatch

  @type check :: {ReviewStatus.result(), Observation.t() | nil}

  @spec observe(module(), WorkPackage.t(), Observation.t() | nil, String.t() | nil, ReviewStatus.result()) :: check()
  def observe(repo, package, before, head, result) do
    {:ok, {verified, held}} =
      repo.transaction(
        fn ->
          current = repo.get(WorkPackage, package.id)
          verified = ReviewAuthority.verify(repo, package.id, result)

          if current && Lifecycle.in_flight?(current) && WorkPackageDispatch.same_review?(current, package) &&
               invalid?(repo, current, head, verified) do
            {verified, invalidate(repo, package.id, verified)}
          else
            {verified, nil}
          end
        end,
        mode: :immediate
      )

    if held, do: DashboardPubSub.broadcast_changed()
    {verified, baseline(before, held)}
  end

  # The attached head can change during the provider read. A pass for a
  # different head cannot leave the previous merge prompt active.
  defp invalid?(repo, current, head, verified) do
    case Qualification.candidate_head(repo, current) do
      {:ok, candidate} ->
        heads = Enum.reject([candidate, head], &is_nil/1)
        heads == [] or Enum.any?(heads, &(ReviewStatus.state(verified, &1) != :done))

      _unavailable ->
        true
    end
  end

  defp invalidate(repo, id, verified) do
    previous = repo.get(Observation, id)
    row = previous || %Observation{work_package_id: id, observed_at: DateTime.utc_now(:microsecond)}
    attrs = Observation.review_attributes(row, verified)

    # A pause read for approval cannot lift an outage on its own.
    attrs = %{
      review: attrs.review,
      stale: if(verified == :unknown, do: attrs.stale, else: row.stale),
      review_held: true,
      review_generation: row.review_generation + 1
    }

    {previous, repo.insert_or_update!(Ecto.Changeset.change(row, attrs))}
  end

  # Only advance past our own hold. Keep the sweep's original PR snapshot
  # guard if a different writer published during the provider read.
  defp baseline(nil, {nil, held}), do: held
  defp baseline(%{review_generation: version, observed_at: at}, {%{review_generation: version, observed_at: at}, held}), do: held
  defp baseline(before, _other), do: before

  @spec generation(Observation.t() | nil) :: non_neg_integer()
  def generation(nil), do: 0
  def generation(row), do: row.review_generation

  @spec check(module(), WorkPackage.t(), Qualification.pr_facts(), Qualification.decision()) ::
          :ok | {:error, :review_changed}
  def check(_repo, _package, %{review: :none}, _decision), do: :ok

  def check(repo, package, %{review_generation: expected}, decision) do
    row = repo.get(Observation, package.id)

    cond do
      generation(row) != expected ->
        {:error, :review_changed}

      row && row.review_held && decision in [:qualify, {:hold, []}] ->
        repo.update_all(from(o in Observation, where: o.work_package_id == ^package.id), set: [review_held: false])
        :ok

      true ->
        :ok
    end
  end

  def check(_repo, _package, _facts, _decision), do: :ok
end
