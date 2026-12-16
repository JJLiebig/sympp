defmodule SymphonyElixir.SymphonyPlusPlus.Observer.Observation do
  @moduledoc """
  The Observer's last snapshot of one watched package.

    * `pr` - the GitHub snapshot of the PR it watches (state, head, merge
      evidence, CI rollup, failing check names, Codex receipt);
    * `pr_absent` - branch discovery found no PR on the last sweep and the
      package has a review cycle to read on demand;
    * `review` - the last Review Suite status read by `review_id`;
    * `stale` - inputs that could not be read on their most recent check
      (`github`, `review`, `stacking`). A stale input blocks qualification
      and merge eligibility and never causes a transition;
    * `stacked_on` - the packages whose unmerged commits the PR carries
      (`WorkPackages.Stacking`); it keeps the PR from qualifying.
  """

  use Ecto.Schema

  alias SymphonyElixir.SymphonyPlusPlus.ReviewStatus
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.StringList

  @primary_key {:work_package_id, :string, autogenerate: false}

  @type t :: %__MODULE__{}
  @type review_result :: ReviewStatus.result() | :none

  schema "sympp_work_package_observations" do
    field(:github_failure, :map)
    field(:pr, :map)
    field(:pr_absent, :boolean, default: false)
    field(:review, :map)
    field(:stale, StringList, default: [])
    field(:stacked_on, StringList, default: [])
    field(:observed_at, :utc_datetime_usec)
    field(:woken_head, :string)
    timestamps(type: :utc_datetime_usec)
  end

  @doc false
  @spec review_attributes(t(), review_result()) :: %{review: map() | nil, stale: [String.t()]}
  def review_attributes(%__MODULE__{} = observation, result) do
    stale =
      if ReviewStatus.unknown?(result),
        do: Enum.uniq(observation.stale ++ ["review"]),
        else: List.delete(observation.stale, "review")

    %{review: review_payload(result, observation), stale: stale}
  end

  @doc false
  @spec review_payload(review_result() | :deferred, t() | nil) :: map() | nil
  def review_payload({:ok, review}, observation), do: ReviewStatus.snapshot(review, observation && observation.review)

  def review_payload(:not_started, observation) do
    case last_review(observation) do
      nil -> %{"status" => "not_started"}
      previous -> %{"status" => "not_started", "last_review" => previous}
    end
  end

  def review_payload(:unknown_after_use, observation) do
    previous = Map.put(last_review(observation) || %{}, "predecessor_used", true)
    Map.put((observation && observation.review) || %{}, "last_review", previous)
  end

  def review_payload(:none, _observation), do: nil
  def review_payload(result, observation) when result in [:unknown, :deferred], do: observation && observation.review

  @doc "Last known cycle, even if the host no longer has it. Never evidence of current acceptance."
  @spec last_review(t() | nil) :: map() | nil
  def last_review(%__MODULE__{review: %{"last_review" => previous}}), do: previous
  def last_review(%__MODULE__{review: %{"status" => "not_started"}}), do: nil
  def last_review(%__MODULE__{review: review}), do: review
  def last_review(nil), do: nil
end
