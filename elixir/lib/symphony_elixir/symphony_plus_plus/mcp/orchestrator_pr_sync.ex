defmodule SymphonyElixir.SymphonyPlusPlus.MCP.OrchestratorPRSync do
  @moduledoc false

  import SymphonyElixir.SymphonyPlusPlus.MCP.ToolArguments, only: [optional_string_argument: 2]

  alias SymphonyElixir.SymphonyPlusPlus.BaseBranch
  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub

  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{
    Client,
    DefaultClient,
    DryClient,
    MergeReconciler,
    PullRequest,
    PullRequestProgress
  }

  alias SymphonyElixir.SymphonyPlusPlus.MCP.Repository
  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.{RepoIdentity, ReviewStatus}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, Qualification, ReviewAuthority, Stacking, WorkPackage}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageActivity
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDispatch

  @ci_wait_next_action ~s(wait for CI, or sync_pr with ci_override: "<why CI can be skipped for this head>")

  @spec sync(module(), Actor.t(), WorkPackage.t(), map()) :: {:ok, map()} | {:error, term()} | {:tool_error, term()}
  def sync(repo, %Actor{} = actor, %WorkPackage{} = work_package, arguments)
      when is_map_key(arguments, "url") or is_map_key(arguments, "number") do
    client = Application.get_env(:symphony_elixir, :sympp_github_client, DefaultClient)

    with {:ok, expected_head} <- optional_string_argument(arguments, "head_sha"),
         {:ok, ci_override} <- ci_override_argument(arguments),
         {:ok, ref} <- PullRequest.parse(arguments, work_package.repo),
         observation = repo.get(Observation, work_package.id),
         {:ok, metadata} <- Client.fetch_pull_request(client, ref, provider_snapshot: true),
         {:ok, payload} <- PullRequest.provider_snapshot(metadata, ref, expected_head),
         :ok <- require_delivery_scope(work_package, payload),
         :ok <- require_exact_head(payload, expected_head),
         :ok <- require_merge_evidence(payload),
         pr_facts = pr_facts(repo, work_package, metadata, payload, observation),
         override = ci_override && %{reason: ci_override, by: actor.id, head: payload["head_sha"]},
         failing? = pr_facts.ci_status == "failing" and pr_facts.pr_state == "open",
         {:ok, result} <- persist(repo, actor, work_package, payload, pr_facts, if(failing?, do: nil, else: override)),
         :ok <- require_overridable(override, failing?) do
      if PullRequestProgress.merged?(payload) do
        MergeReconciler.reconcile_work_package(repo, work_package.id, pr_payload: payload, client: DryClient, metadata: payload)
      else
        {:ok, result}
      end
    end
  end

  # An expected head or a CI override names the attached PR's current head.
  def sync(repo, %Actor{} = actor, %WorkPackage{} = work_package, arguments)
      when is_map_key(arguments, "head_sha") or is_map_key(arguments, "ci_override") do
    with {:ok, state} <- PlanningRepository.get_state(repo, work_package.id),
         {:ok, current} <- PullRequestProgress.current_pr_state(state.progress_events) do
      sync(repo, actor, work_package, Map.put(arguments, "url", current.ref.url))
    end
  end

  def sync(repo, %Actor{}, %WorkPackage{} = work_package, _arguments) do
    MergeReconciler.reconcile_work_package(repo, work_package.id)
  end

  defp require_delivery_scope(work_package, payload) do
    repo_matches? = RepoIdentity.scope_match?(work_package.repo, payload["repository"], local_path_remotes?: true)
    expected_base = BaseBranch.canonicalize(work_package.base_branch)
    actual_base = BaseBranch.canonicalize(payload["base_branch"])

    cond do
      not repo_matches? -> {:error, :repository_mismatch}
      expected_base != actual_base -> {:error, :base_branch_mismatch}
      true -> :ok
    end
  end

  defp require_exact_head(_payload, nil), do: :ok
  defp require_exact_head(%{"head_sha" => head}, head), do: :ok
  defp require_exact_head(_payload, _head), do: {:error, :provider_head_mismatch}

  defp require_merge_evidence(payload) do
    if PullRequestProgress.merged?(payload), do: PullRequest.validate_merge_evidence(payload), else: :ok
  end

  # A present but blank reason is refused, never read as "no override".
  defp ci_override_argument(arguments) do
    case Map.get(arguments, "ci_override") do
      nil -> {:ok, nil}
      reason when is_binary(reason) -> if String.trim(reason) == "", do: {:tool_error, "blank_ci_override"}, else: {:ok, String.trim(reason)}
      _other -> {:tool_error, "invalid_ci_override"}
    end
  end

  # An override covers CI that hasn't reported, never CI that failed. The failing
  # snapshot is still recorded and applied; only the override is refused.
  defp require_overridable(%{}, true = _failing?), do: {:error, :ci_failing}
  defp require_overridable(_override, _failing?), do: :ok

  defp persist(repo, actor, work_package, payload, pr_facts, override) do
    {{observation, result}, pr_facts} = Map.pop!(pr_facts, :review_check)

    Repository.write(repo, fn ->
      with {:ok, current} <- WorkPackageRepository.get(repo, work_package.id),
           :ok <- require_current_dispatch(repo, current, work_package, observation, result),
           {:ok, attached} <- require_handoff(repo, current, payload),
           review = ReviewAuthority.verify(repo, current.id, observation, result),
           :ok <- ReviewAuthority.require_branch(repo, current.id, observation, review, payload["branch"], attached),
           pr_facts = with_review(pr_facts, review),
           {:ok, candidate_head} <- Qualification.candidate_head(repo, current),
           :ok <- Qualification.record_pr(repo, actor, current, payload, review),
           {:ok, current} <- put_ci_override(repo, current, override, payload),
           pr_facts = put_no_ci(repo, pr_facts, payload),
           {:ok, decision} <- decide(repo, current, pr_facts, candidate_head, payload),
           {:ok, updated} <- Qualification.apply_decision(repo, actor, current, decision, payload["head_sha"]) do
        {:ok, result(updated, payload, decision, pr_facts, review_action(review))}
      end
    end)
    |> DashboardPubSub.broadcast_changed_on_success()
    |> case do
      {:ok, reason} when reason in [:pr_reference_mismatch, :review_changed] -> {:error, reason}
      result -> result
    end
  end

  defp put_ci_override(repo, current, %{} = override, payload) do
    if PullRequestProgress.merged?(payload), do: {:ok, current}, else: Qualification.put_ci_override(repo, current, override)
  end

  defp put_ci_override(_repo, current, nil, _payload), do: {:ok, current}

  # A merged PR is recorded by the merge path, not qualified.
  defp decide(repo, current, pr_facts, candidate_head, payload) do
    if PullRequestProgress.merged?(payload),
      do: {:ok, {:hold, []}},
      else: Qualification.decide(repo, current, pr_facts, candidate_head)
  end

  defp result(updated, payload, decision, pr_facts, action) do
    result = %{status: updated.status, head_sha: payload["head_sha"], readiness_reasons: Qualification.decision_reasons(decision)}

    cond do
      action == "approve_review" -> Map.put(result, :next_action, "Owner: confirm the consumed CONTINUE with approve_review, then sync_pr.")
      action == "split_or_redesign" -> Map.put(result, :next_action, "Unauthorized review decision. Split or redesign.")
      match?([_ | _], pr_facts.stacked_on) -> Map.put(result, :next_action, Stacking.next_action(pr_facts.stacked_on))
      pr_facts.review == :unknown -> Map.put(result, :next_action, "review state unknown: check #{review_machine(updated)}")
      waits_for_ci?(result.readiness_reasons, pr_facts) -> Map.put(result, :next_action, @ci_wait_next_action)
      true -> result
    end
  end

  defp waits_for_ci?(reasons, pr_facts),
    do: pr_facts.ci_status in ["pending", "unknown"] and Enum.any?(reasons, &(&1 in ["ci_unknown", "ci_not_green"]))

  defp review_machine(%WorkPackage{launch_machine: machine}) when is_binary(machine) and machine != "", do: machine
  defp review_machine(_package), do: "the worker's machine"

  # The review host and the other PRs the stacking check needs are read before
  # the transaction: they can take seconds.
  defp pr_facts(repo, work_package, metadata, payload, observation) do
    merged? = PullRequestProgress.merged?(payload)
    pr_state = metadata |> Map.get("state") |> normalize_state()

    observation =
      if observation && observation.pr_absent do
        Observation.before_review(observation, repo.get(Observation, work_package.id))
      else
        observation
      end

    %{
      pr_state: pr_state,
      pr_draft?: Map.get(metadata, "draft") == true,
      ci_status: get_in(payload, ["check_summary", "status"]),
      review_check: {observation, if(merged?, do: :deferred, else: Qualification.read_review(repo, work_package))},
      head_sha: payload["head_sha"],
      stacked_on: if(merged? or pr_state != "open", do: [], else: stacking(repo, work_package, metadata, payload))
    }
  end

  defp with_review(facts, result) do
    state = if result in [:none, :deferred], do: :none, else: ReviewStatus.state(result, facts.head_sha)
    Map.put(facts, :review, state)
  end

  defp review_action({:ok, %{"status" => "unauthorized_review_decision", "next_action" => action}}), do: action
  defp review_action(_result), do: nil

  # CI that reports nothing counts as known only in a repository that has never
  # reported checks; read in the transaction that decides. A repository whose
  # identity is unknown is assumed to have CI.
  defp put_no_ci(repo, %{ci_status: "unknown"} = pr_facts, %{"repository" => repository}) when is_binary(repository),
    do: Map.put(pr_facts, :no_ci?, not Qualification.repository_has_ci?(repo, repository))

  defp put_no_ci(_repo, pr_facts, _payload), do: pr_facts

  defp stacking(repo, work_package, metadata, payload) do
    own = %{
      work_package_id: work_package.id,
      repository: payload["repository"],
      number: payload["number"],
      head_sha: payload["head_sha"],
      base_branch: payload["base_branch"],
      commits: metadata["commits"]
    }

    case Stacking.check(own, Stacking.attached_views(repo, work_package.id), &Stacking.refresh_with_client/1) do
      {:ok, ids} -> ids
      :unknown -> :unknown
    end
  end

  defp normalize_state(state) when is_binary(state), do: state |> String.trim() |> String.downcase()
  defp normalize_state(_state), do: nil

  defp require_handoff(repo, package, payload) do
    if PullRequestProgress.merged?(payload) do
      with :ok <- require_merged_handoff(repo, package, payload), do: {:ok, nil}
    else
      with {:ok, events} <- PlanningRepository.list_progress_events(repo, package.id),
           :ok <- require_unowned(repo, package.id, events),
           :ok <- require_in_flight(package),
           :ok <- require_fresh_snapshot(events, payload) do
        {:ok, attached_branch(events)}
      end
    end
  end

  defp attached_branch(events) do
    case PullRequestProgress.current_pr_state(events) do
      {:ok, %{payload: previous}} -> previous["branch"]
      _first -> nil
    end
  end

  defp require_fresh_snapshot(events, payload) do
    if PullRequestProgress.newer_manual_snapshot?(events, payload), do: {:error, :stale_pr_snapshot}, else: :ok
  end

  defp require_merged_handoff(repo, %WorkPackage{} = package, payload) do
    if Lifecycle.planned?(package),
      do: {:error, :invalid_work_package_status},
      else: require_same_pr(repo, package, payload)
  end

  defp require_same_pr(repo, %WorkPackage{} = package, payload) do
    with {:ok, state} <- PlanningRepository.get_state(repo, package.id),
         {:ok, current} <- PullRequestProgress.current_pr_state(state.progress_events),
         true <- PullRequestProgress.same_pr?(payload, current.ref) do
      :ok
    else
      false -> {:error, :pr_reference_mismatch}
      {:error, :missing_attached_pr} -> :ok
      error -> error
    end
  end

  defp require_in_flight(%WorkPackage{} = package) do
    if Lifecycle.in_flight?(package), do: :ok, else: {:error, :invalid_work_package_status}
  end

  # The immediate transaction holds the writer. Redispatch can replace the
  # review without changing the contract while the provider read is in flight.
  defp require_current_dispatch(repo, current, checked, observation, review) do
    cond do
      current.contract_revision != checked.contract_revision -> {:error, :stale_contract_revision}
      review == :deferred -> :ok
      not WorkPackageDispatch.same_review?(current, checked) -> {:error, :review_changed}
      review == :none -> :ok
      true -> ReviewAuthority.require_current(repo, current.id, observation, review)
    end
  end

  defp require_unowned(repo, id, events) do
    # A stale/missing observation never authorizes accepting over an existing claim.
    runtime = WorkPackageActivity.contexts(repo, [id], %{id => events})[id].runtime_state
    if runtime.active? or runtime.stale?, do: {:error, :active_runtime}, else: :ok
  end
end
