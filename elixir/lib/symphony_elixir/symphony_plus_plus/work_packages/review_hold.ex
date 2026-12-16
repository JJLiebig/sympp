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

  @spec observe(module(), WorkPackage.t(), Observation.t() | nil, String.t() | nil | :display, ReviewStatus.result()) ::
          check()
  def observe(repo, package, before, head, result) do
    {:ok, {verified, held}} =
      repo.transaction(
        fn ->
          current = repo.get(WorkPackage, package.id)
          previous = repo.get(Observation, package.id)
          verified = ReviewAuthority.verify(repo, package.id, result)

          if current && Lifecycle.in_flight?(current) && WorkPackageDispatch.same_review?(current, package) &&
               invalid?(repo, current, previous, head, verified) do
            {verified, invalidate(repo, package.id, previous, verified, head)}
          else
            {verified, nil}
          end
        end,
        mode: :immediate
      )

    if held, do: DashboardPubSub.broadcast_changed()
    {verified, baseline(before, held)}
  end

  # A pass may still be checking stacking while dispatched. Check both
  # the attachment and a replacement head observed before it is attached.
  defp invalid?(repo, current, previous, head, {:ok, %{"accepted_head" => accepted}} = verified) do
    case Qualification.attached_head(repo, current) do
      {:ok, attached} ->
        known = Enum.filter([attached, held_head(previous)], &is_binary/1)

        ReviewStatus.state(verified, accepted) != :done or known == [] or
          (is_binary(head) and head != accepted) or Enum.any?(known, &(&1 != accepted))

      _unavailable ->
        true
    end
  end

  defp invalid?(_repo, _current, _previous, _head, _verified), do: true

  defp held_head(%{review_held: true, review: %{"done" => true, "accepted_head" => head}}), do: head
  defp held_head(_observation), do: nil

  defp invalidate(repo, id, previous, verified, head) do
    row = previous || %Observation{work_package_id: id, observed_at: DateTime.utc_now(:microsecond)}
    attrs = Observation.review_attributes(row, verified)

    # A pause read for approval cannot lift an outage on its own.
    attrs = %{
      # A queued display job can revoke eligibility after attachment. Only
      # its guarded pre-PR publication may replace the visible review.
      review: if(head == :display, do: row.review, else: attrs.review),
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
