defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDispatch do
  @moduledoc """
  The ledger half of dispatching a WorkPackage.

  A planned package moves to `dispatched` and records its review mode, a newly
  minted Review Suite id (none for mode `none`) and the Herdr machine its
  worker launches on. Dispatching a `dispatched` or `ready` package
  replays (moving `ready` back to `dispatched`) in the same worktree. The same
  review mode keeps the review id. Changing mode or host requires an unused
  review. A different mode gets a fresh id because Review Suite fixes a
  review's mode when it starts. Preparing the worktree and writing the
  worker's assignment happen after this commits
  (`MCP.WorkPackageLaunch`).
  """

  alias SymphonyElixir.SymphonyPlusPlus.AgentFormat.WorkerContext
  alias SymphonyElixir.SymphonyPlusPlus.BranchPattern
  alias SymphonyElixir.SymphonyPlusPlus.CreateWork
  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub
  alias SymphonyElixir.SymphonyPlusPlus.MCP.Repository, as: MCPRepository
  alias SymphonyElixir.SymphonyPlusPlus.MCP.WorkRequestPayloads
  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.ProductTree.ExecutionGraph
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Lifecycle
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Qualification
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewAuthority
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Phase
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @type dispatch_result :: %{
          work_request: WorkRequest.t(),
          work_package: WorkPackage.t(),
          replay?: boolean()
        }

  @doc """
  Dispatches or replays one package. Options: `review_mode` (required, one of
  `WorkPackage.review_modes/0`), `launch_machine` and `dispatched_by`.
  """
  @spec dispatch(module(), String.t(), String.t(), keyword()) ::
          {:ok, dispatch_result()} | {:error, term()}
  def dispatch(repo, work_request_id, work_package_id, opts)
      when is_atom(repo) and is_binary(work_request_id) and is_binary(work_package_id) and is_list(opts) do
    with {:ok, package} <- Repository.get_work_package(repo, work_request_id, work_package_id) do
      review = replacement_review(repo, package, opts)

      MCPRepository.write(repo, fn -> dispatch_transaction(repo, package, review, opts) end)
      |> dispatch_result()
    end
  end

  # Read the host outside the ledger lock. Ordinary recovery needs no provider.
  defp replacement_review(repo, package, opts) do
    machine = opts[:launch_machine] || package.launch_machine
    replacing = package.review_mode != opts[:review_mode] or package.launch_machine != machine

    if replacing and Lifecycle.in_flight?(package),
      do: Qualification.read_review(repo, package),
      else: :keep
  end

  # A refusal commits only the evidence that blocked the reset.
  defp dispatch_result({:ok, :review_in_progress}), do: {:error, :review_in_progress}
  defp dispatch_result(result), do: DashboardPubSub.broadcast_changed_on_success(result)

  defp dispatch_transaction(repo, checked, review, opts) do
    with {:ok, %WorkRequest{} = work_request} <- Repository.get(repo, checked.work_request_id),
         :ok <- Phase.require_writable(work_request),
         {:ok, %WorkPackage{} = package} <- Repository.get_work_package(repo, work_request.id, checked.id),
         true <- same_review?(package, checked),
         :ok <- check_replay(repo, package, review),
         {:ok, dispatched, replay?} <- dispatch_package(repo, work_request, package, Keyword.fetch!(opts, :review_mode), opts) do
      {:ok, %{work_request: work_request, work_package: dispatched, replay?: replay?}}
    else
      false -> {:error, :review_in_progress}
      result -> result
    end
  end

  defp check_replay(_repo, _package, :keep), do: :ok

  defp check_replay(repo, package, review) do
    if ReviewAuthority.unused?(repo, package, review) do
      # A clean old cycle says nothing about the next launch.
      if observation = repo.get(Observation, package.id) do
        observation |> Ecto.Changeset.change(review: nil, observed_at: DateTime.utc_now(:microsecond)) |> repo.update!()
      end

      :ok
    else
      ReviewAuthority.retain(repo, package, review)
      {:ok, :review_in_progress}
    end
  end

  defp dispatch_package(repo, work_request, %WorkPackage{status: "planned"} = work_package, review_mode, opts) do
    with {:ok, execution_graph} <- ExecutionGraph.evaluate(repo, work_request.id),
         :ok <- ExecutionGraph.require_ready(execution_graph, work_package.id),
         :ok <- require_supported_branch_pattern(work_package.branch_pattern),
         {:ok, creation} <- CreateWork.activate(repo, work_package, broadcast?: false),
         {:ok, dispatched} <-
           creation.work_package
           |> Ecto.Changeset.change(
             dispatched_by: Keyword.get(opts, :dispatched_by),
             review_mode: review_mode,
             review_id: mint_review_id(review_mode),
             launch_machine: Keyword.get(opts, :launch_machine)
           )
           |> repo.update() do
      {:ok, dispatched, false}
    end
  end

  defp dispatch_package(repo, work_request, %WorkPackage{status: "ready"} = work_package, review_mode, opts) do
    with {:ok, dispatched} <- Lifecycle.transition(repo, work_package, :unqualify) do
      dispatch_package(repo, work_request, dispatched, review_mode, opts)
    end
  end

  defp dispatch_package(repo, _work_request, %WorkPackage{status: "dispatched"} = work_package, review_mode, opts) do
    machine = Keyword.get(opts, :launch_machine) || work_package.launch_machine
    # Review Suite fixes a review's mode, so another mode needs a fresh id.
    review =
      if review_mode == work_package.review_mode,
        do: [],
        else: [review_mode: review_mode, review_id: mint_review_id(review_mode)]

    changeset = Ecto.Changeset.change(work_package, [launch_machine: machine] ++ review)

    with {:ok, updated} <- repo.update(changeset),
         do: {:ok, updated, true}
  end

  defp dispatch_package(_repo, _work_request, %WorkPackage{status: status}, _review_mode, _opts),
    do: {:error, {:invalid_work_package_status, status}}

  @spec same_review?(WorkPackage.t(), WorkPackage.t()) :: boolean()
  def same_review?(left, right) do
    fields = [:review_mode, :review_id, :launch_machine]
    Map.take(left, fields) == Map.take(right, fields)
  end

  # Review Suite accepts a caller-supplied id matching `rvw_[a-z0-9]{8,32}`.
  defp mint_review_id("none"), do: nil
  defp mint_review_id(_review_mode), do: "rvw_" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)

  @doc "The current redacted contract and evidence for the worker and reviewers."
  @spec assignment(module(), WorkPackage.t()) :: {:ok, map()} | {:error, term()}
  def assignment(repo, %WorkPackage{} = work_package) do
    with {:ok, artifacts} <- PlanningRepository.list_artifacts(repo, work_package.id),
         {:ok, context} <- WorkRequestPayloads.worker_context(repo, work_package) do
      work_package_payload =
        work_package
        |> WorkRequestPayloads.work_package()
        |> Map.drop(~w(work_request_id inserted_at updated_at dispatched_at))
        |> put_distinct("engineering_scope", work_package.engineering_scope, work_package.goal)
        |> omit_empty()

      {:ok,
       context
       |> Map.put("review_decisions", ReviewAuthority.evidence(repo, work_package.id))
       |> Map.put("artifacts", Enum.map(artifacts, &WorkerContext.artifact_payload/1))
       |> Map.put("work_package", work_package_payload)
       |> Map.update!("parent_work_request", &omit_empty/1)
       |> omit_empty()
       |> Redactor.json_safe()
       |> Redactor.redact_output()}
    end
  end

  defp omit_empty(fields), do: Map.reject(fields, fn {_key, value} -> value in [nil, "", [], %{}] end)

  defp put_distinct(payload, _key, value, value), do: payload
  defp put_distinct(payload, key, value, _repeated), do: Map.put(payload, key, value)

  @spec error_message(term()) :: String.t()
  def error_message(:not_found), do: "WorkRequest or WorkPackage was not found"
  def error_message(:work_request_archived), do: "WorkRequest is archived; restore it before dispatch"
  def error_message({:invalid_work_package_status, status}), do: "WorkPackage is #{status}; only a planned package dispatches, and a dispatched or ready one replays"

  def error_message({:execution_graph_cycle, cycles}),
    do: "WorkRequest execution graph contains a cycle across WorkPackages: #{inspect(cycles)}"

  def error_message({:unmet_work_package_dependencies, work_package_id, prerequisite_ids, _waiting_for}) do
    "WorkPackage #{work_package_id} depends on undelivered work: #{Enum.join(prerequisite_ids, ", ")}"
  end

  def error_message({:unsupported_branch_pattern, branch_pattern, reason}) do
    "WorkPackage branch_pattern #{inspect(branch_pattern)} is unsupported: #{BranchPattern.error_message(reason)}"
  end

  def error_message(reason), do: CreateWork.error_message(reason)

  @doc """
  What a package refused for undelivered prerequisites waits for. Only
  delivered closure satisfies a dependency: a merged PR, completion without a
  PR, or the delivery of every successor of a superseded or skipped package.
  """
  @spec waiting_next_action([map()]) :: String.t()
  def waiting_next_action(waiting_for) do
    {ended, open} = Enum.split_with(waiting_for, & &1.ended_as)

    wait =
      if open != [],
        do: ["wait for delivered closure (merged PR or completed without a PR) of #{Enum.map_join(open, ", ", &waited/1)}, then dispatch"],
        else: []

    dead_ends = Enum.map(ended, &"#{waited(&1)} ended #{&1.ended_as} and never delivers: #{dead_end_action(&1.ended_as)}")

    Enum.join(wait ++ dead_ends, "; ")
  end

  # Only a superseded or skipped package delivers through a successor.
  defp dead_end_action(outcome) when outcome in ["superseded", "skipped"], do: "add a successor that delivers it or remove the dependency"
  defp dead_end_action(_outcome), do: "remove the dependency or depend on a package that delivers it"

  defp waited(%{work_package_id: id, successor_of: nil}), do: id
  defp waited(%{work_package_id: id, successor_of: predecessor}), do: "#{id} (successor of #{predecessor})"

  defp require_supported_branch_pattern(branch_pattern) do
    case BranchPattern.validate(branch_pattern) do
      :ok -> :ok
      {:error, reason} -> {:error, {:unsupported_branch_pattern, branch_pattern, reason}}
    end
  end
end
