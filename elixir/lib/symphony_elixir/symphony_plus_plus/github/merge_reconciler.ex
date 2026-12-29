defmodule SymphonyElixir.SymphonyPlusPlus.GitHub.MergeReconciler do
  @moduledoc false

  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{Client, DefaultClient, PullRequest}
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.{PullRequestArtifact, PullRequestProgress}
  alias SymphonyElixir.SymphonyPlusPlus.MCP.Repository
  alias SymphonyElixir.SymphonyPlusPlus.OfflineSandbox
  alias SymphonyElixir.SymphonyPlusPlus.Planning.ProgressEvent
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.RepoIdentity
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, Qualification}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDelivery
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeCleanupQueue
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DeliveryReconciler

  @operator_source_tool "operator_sync_prs"

  @type repo :: module()
  @type result :: map()

  @spec reconcile_work_package(repo(), String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def reconcile_work_package(repo, work_package_id, opts \\ [])
      when is_atom(repo) and is_binary(work_package_id) and is_list(opts) do
    client = Keyword.get(opts, :client, terminal_github_client())
    client_opts = Keyword.drop(opts, [:client, :pr_payload])
    pr_payload = Keyword.get(opts, :pr_payload)

    with :ok <- OfflineSandbox.require_online(),
         {:ok, work_package} <- WorkPackageRepository.get(repo, work_package_id),
         {:ok, state} <- PlanningRepository.get_state(repo, work_package.id) do
      if terminal_candidate?(repo, work_package) do
        fetch_and_reconcile_terminal(repo, work_package, state.progress_events, pr_payload, client, client_opts)
      else
        {:ok, error_result(work_package, %{}, :not_merge_ready)}
      end
    end
  end

  defp merge_ready_candidate?(%WorkPackage{work_request_id: request_id} = work_package) when is_binary(request_id),
    do: Lifecycle.in_flight?(work_package)

  defp merge_ready_candidate?(%WorkPackage{}), do: false

  # An ended package is re-checked only when its ending is a recorded merge.
  defp terminal_candidate?(repo, %WorkPackage{} = work_package) do
    if Lifecycle.ended?(work_package) do
      match?(%WorkPackageDelivery{outcome: "pr_merged"}, repo.get_by(WorkPackageDelivery, work_package_id: work_package.id))
    else
      merge_ready_candidate?(work_package)
    end
  end

  defp fetch_and_reconcile_terminal(repo, %WorkPackage{} = work_package, progress_events, pr_payload, client, client_opts) do
    with {:ok, pr_context} <- terminal_pr_context(progress_events, pr_payload),
         {:ok, metadata} <- Client.fetch_pull_request(client, pr_context.ref, client_opts),
         {:ok, payload} <- PullRequest.metadata(metadata, pr_context.ref, nil) do
      payload = Map.put(payload, "source_tool", "sync_pr")

      case merged_payload_validation(work_package, payload) do
        :ok ->
          persist_verified_merge(repo, work_package, pr_payload, payload, metadata)

        {:error, reason, extras} ->
          {:ok, skipped_result(work_package, payload, reason, extras)}
      end
    else
      {:error, reason} -> {:ok, error_result(work_package, %{}, reason)}
    end
  end

  # Preserve the snapshot and artifact even if the later merge transition
  # fails. Queue all three writes together after the provider read.
  defp persist_verified_merge(repo, work_package, pr_payload, payload, metadata) do
    Repository.with_writer(repo, fn ->
      with {:ok, current} <- WorkPackageRepository.get(repo, work_package.id),
           true <- terminal_candidate?(repo, current),
           {:ok, events} <- PlanningRepository.list_progress_events(repo, current.id),
           {:ok, context} <- terminal_pr_context(events, pr_payload),
           true <- PullRequestProgress.same_pr?(payload, context.ref),
           true <- current.repo == work_package.repo and current.base_branch == work_package.base_branch do
        reconcile_verified_terminal_merge(repo, current, events, payload, metadata)
      else
        false -> {:ok, error_result(work_package, payload, :not_merge_ready)}
        {:error, reason} -> {:error, reason}
      end
    end)
    |> normalize_busy()
  end

  defp normalize_busy({:ok, %{reason: "database_busy"}}), do: {:error, :database_busy}
  defp normalize_busy({:ok, %{delivery_error: "database_busy"}}), do: {:error, :database_busy}
  defp normalize_busy(result), do: result

  defp reconcile_verified_terminal_merge(repo, %WorkPackage{status: "ended"} = work_package, progress_events, payload, metadata) do
    with :ok <- PullRequest.validate_merge_evidence(payload),
         :ok <- existing_merge_evidence(progress_events, work_package, payload) do
      result =
        work_package
        |> base_result(payload)
        |> Map.merge(%{
          status: "already_merged",
          reason: "github_pr_merge_already_recorded",
          before_status: work_package.status,
          after_status: work_package.status,
          merged_at: Map.get(metadata, "merged_at"),
          merge_commit_sha: Map.get(metadata, "merge_commit_sha")
        })

      repo
      |> DeliveryReconciler.reconcile_work_package(work_package.id, recorded_by: @operator_source_tool)
      |> terminal_delivery_result(result)
      |> maybe_mark_dashboard_changed(false)
    else
      {:error, reason} -> {:ok, error_result(work_package, payload, reason)}
    end
  end

  defp reconcile_verified_terminal_merge(repo, %WorkPackage{} = work_package, progress_events, payload, metadata) do
    case PullRequest.validate_merge_evidence(payload) do
      :ok ->
        result =
          after_sync_write(repo, work_package, payload, progress_events, fn ->
            repo
            |> reconcile_transition_delivery(work_package, transition_merged(repo, work_package, payload, metadata))
          end)

        if is_map(result), do: {:ok, result}, else: result

      {:error, reason} ->
        {:ok, error_result(work_package, payload, reason)}
    end
  end

  defp reconcile_transition_delivery(repo, %WorkPackage{} = work_package, %{status: "merged"} = result) do
    repo
    |> DeliveryReconciler.reconcile_work_package(work_package.id, recorded_by: @operator_source_tool)
    |> terminal_delivery_result(result, true)
  end

  defp reconcile_transition_delivery(_repo, %WorkPackage{}, result), do: {:ok, result}

  defp terminal_delivery_result(delivery, result), do: terminal_delivery_result(delivery, result, false)

  defp terminal_delivery_result({:ok, delivery}, result, dashboard_changed?) do
    result = Map.put(result, :delivery_reconciliation, delivery)
    {:ok, maybe_mark_dashboard_changed(result, dashboard_changed?)}
  end

  defp terminal_delivery_result({:error, reason}, result, dashboard_changed?) do
    result =
      result
      |> Map.put(:status, "error")
      |> Map.put(:reason, "delivery_reconciliation_failed")
      |> Map.put(:delivery_error, delivery_error_reason(reason))

    {:ok, maybe_mark_dashboard_changed(result, dashboard_changed?)}
  end

  defp after_sync_write(repo, work_package, payload, progress_events, callback) do
    snapshot_written? = sync_snapshot_written?(progress_events, work_package, payload)

    case append_sync_snapshot(repo, work_package, payload) do
      {:ok, _event} ->
        case PullRequestArtifact.upsert(repo, work_package.id, payload, metadata: %{"source_tool" => @operator_source_tool}) do
          {:ok, artifact_changed?} -> run_after_sync_write(snapshot_written? or artifact_changed?, callback)
          {:error, reason} -> error_result(work_package, payload, reason, snapshot_written?)
        end

      {:error, reason} ->
        error_result(work_package, payload, reason)
    end
  end

  defp run_after_sync_write(snapshot_written?, callback) do
    {:ok, result} = callback.()
    {:ok, maybe_mark_dashboard_changed(result, snapshot_written?)}
  end

  defp maybe_mark_dashboard_changed(result, snapshot_written?) when is_map(result) do
    if snapshot_written? or result.status == "merged" or delivery_applied?(result) do
      Map.put(result, :dashboard_changed, true)
    else
      result
    end
  end

  defp maybe_mark_dashboard_changed({:ok, result}, snapshot_written?) when is_map(result) do
    {:ok, maybe_mark_dashboard_changed(result, snapshot_written?)}
  end

  defp sync_snapshot_written?(progress_events, work_package, payload) do
    idempotency_key = "operator_sync_pr:#{work_package.id}:#{metadata_idempotency_key(payload)}"
    not Enum.any?(progress_events, &(&1.idempotency_key == idempotency_key))
  end

  defp delivery_applied?(%{delivery_reconciliation: %{applied_count: applied_count}}) when is_integer(applied_count),
    do: applied_count > 0

  defp delivery_applied?(_result), do: false

  defp delivery_error_reason({:delivery_reconciliation_failed, reason}), do: error_reason(reason)
  defp delivery_error_reason(reason), do: error_reason(reason)

  defp merged_payload_validation(%WorkPackage{} = work_package, payload) do
    cond do
      not PullRequestProgress.merged?(payload) ->
        {:error, "pr_not_merged", []}

      missing_repository?(work_package, payload) ->
        {:error, "missing_repository", []}

      not repository_matches?(work_package, payload) ->
        {:error, "repository_mismatch", expected_repository: work_package.repo, actual_repository: payload["repository"]}

      missing_base_branch?(work_package, payload) ->
        {:error, "missing_base_branch", []}

      not base_branch_matches?(work_package, payload) ->
        {:error, "base_branch_mismatch", expected_base_branch: work_package.base_branch, actual_base_branch: payload["base_branch"]}

      true ->
        case PullRequest.validate_merge_evidence(payload) do
          :ok -> :ok
          {:error, reason} -> {:error, error_reason(reason), []}
        end
    end
  end

  defp transition_merged(repo, %WorkPackage{} = work_package, payload, metadata) do
    case transition_merged_transaction(repo, work_package, payload, metadata) do
      {:ok, updated} ->
        # Delivery closeout ran inside the merge transaction. Its earlier wake
        # could reach the queue before the worktree obligation was visible.
        if updated.worktree_path, do: WorktreeCleanupQueue.wake()

        work_package
        |> base_result(payload)
        |> Map.merge(%{
          status: "merged",
          reason: "github_pr_merged",
          before_status: work_package.status,
          after_status: updated.status,
          merged_at: Map.get(metadata, "merged_at"),
          merge_commit_sha: Map.get(metadata, "merge_commit_sha")
        })

      {:error, :stale_status} ->
        skipped_result(work_package, payload, "stale_status")

      {:error, reason} ->
        error_result(work_package, payload, reason)
    end
  end

  defp transition_merged_transaction(repo, %WorkPackage{} = work_package, payload, metadata) do
    repo.transact(fn -> persist_merged_transition(repo, work_package, payload, metadata) end, mode: :immediate)
    |> DashboardPubSub.broadcast_changed_on_success()
  end

  defp persist_merged_transition(repo, %WorkPackage{} = work_package, payload, metadata) do
    with {:ok, _event} <- append_merge_evidence(repo, work_package, payload, metadata),
         {:ok, _delivery} <- DeliveryReconciler.reconcile_work_package(repo, work_package.id),
         {:ok, %WorkPackage{} = updated} <- WorkPackageRepository.get(repo, work_package.id) do
      if Lifecycle.ended?(updated) and matching_merge?(repo, updated, payload), do: {:ok, updated}, else: {:error, :stale_status}
    end
  end

  defp matching_merge?(repo, package, payload) do
    repo.get_by(WorkPackageDelivery,
      work_package_id: package.id,
      outcome: "pr_merged",
      pr_url: payload["url"],
      merge_commit_sha: payload["merge_commit_sha"]
    ) != nil
  end

  defp append_sync_snapshot(repo, %WorkPackage{} = work_package, payload) do
    with {:ok, event} <-
           PlanningRepository.append_progress_event(repo, %{
             "work_package_id" => work_package.id,
             "summary" => "GitHub PR synced by local operator",
             "status" => "pr_synced",
             "idempotency_key" => "operator_sync_pr:#{work_package.id}:#{metadata_idempotency_key(payload)}",
             "payload" => Map.put(payload, "operator_source_tool", @operator_source_tool)
           }) do
      :ok = Qualification.note_repository_ci(repo, payload)
      {:ok, event}
    end
  end

  defp append_merge_evidence(repo, %WorkPackage{} = before_package, payload, metadata) do
    attrs = %{
      "work_package_id" => before_package.id,
      "summary" => "GitHub PR merge reconciled",
      "body" => "Local operator reconciled the WorkPackage status from fetched GitHub PR merge state.",
      "status" => "github_pr_merged",
      "idempotency_key" => "operator_github_merge:#{before_package.id}:#{payload["head_sha"] || payload["url"]}",
      "payload" => %{
        "type" => "github_pr_merge_reconciliation",
        "source_tool" => @operator_source_tool,
        "url" => payload["url"],
        "repository" => payload["repository"],
        "number" => payload["number"],
        "head_sha" => payload["head_sha"],
        "before_status" => before_package.status,
        "merged" => true,
        "merged_at" => Map.get(metadata, "merged_at"),
        "merge_commit_sha" => Map.get(metadata, "merge_commit_sha")
      }
    }

    with {:ok, event} <- PlanningRepository.append_progress_event(repo, attrs),
         :ok <- validate_merge_evidence(event, payload) do
      {:ok, event}
    end
  end

  defp existing_merge_evidence(progress_events, %WorkPackage{} = work_package, payload) do
    idempotency_key = "operator_github_merge:#{work_package.id}:#{payload["head_sha"] || payload["url"]}"

    case Enum.find(progress_events, &(&1.idempotency_key == idempotency_key)) do
      %ProgressEvent{} = event -> validate_merge_evidence(event, payload)
      nil -> {:error, :missing_merge_evidence}
    end
  end

  defp validate_merge_evidence(%ProgressEvent{status: "github_pr_merged", payload: %{} = event_payload}, payload) do
    event_payload = stringify_keys(event_payload)

    cond do
      event_payload["source_tool"] != @operator_source_tool -> {:error, :merge_evidence_conflict}
      clean_head_sha(event_payload["head_sha"]) != clean_head_sha(payload["head_sha"]) -> {:error, :merge_evidence_conflict}
      event_payload["repository"] != payload["repository"] -> {:error, :merge_evidence_conflict}
      event_payload["number"] != payload["number"] -> {:error, :merge_evidence_conflict}
      clean_string(event_payload["merged_at"]) != clean_string(payload["merged_at"]) -> {:error, :merge_evidence_conflict}
      clean_string(event_payload["merge_commit_sha"]) != clean_string(payload["merge_commit_sha"]) -> {:error, :merge_evidence_conflict}
      true -> :ok
    end
  end

  defp validate_merge_evidence(%ProgressEvent{}, _payload), do: {:error, :merge_evidence_conflict}

  defp current_pr_context(progress_events) do
    with {:ok, %{ref: ref}} <- PullRequestProgress.current_pr_state(progress_events, ["attach_pr"]) do
      {:ok, %{ref: ref}}
    end
  end

  defp terminal_pr_context(progress_events, pr_payload) do
    case current_pr_context(progress_events) do
      {:error, :missing_attached_pr} -> repaired_pr_context(progress_events, pr_payload)
      result -> result
    end
  end

  defp repaired_pr_context(_progress_events, %{"attachment_repair" => true} = payload) do
    with {:ok, ref} <- PullRequest.parse(payload, nil) do
      {:ok, %{ref: ref}}
    end
  end

  defp repaired_pr_context(_progress_events, _payload), do: {:error, :missing_attached_pr}

  defp skipped_result(%WorkPackage{} = work_package, payload, reason, extras \\ []) do
    work_package
    |> base_result(payload)
    |> Map.merge(%{status: "skipped", reason: reason, before_status: work_package.status, after_status: work_package.status})
    |> Map.merge(Map.new(extras))
  end

  defp error_result(%WorkPackage{} = work_package, payload, reason, dashboard_changed \\ false) do
    result =
      work_package
      |> base_result(payload)
      |> Map.merge(%{
        status: "error",
        reason: error_reason(reason),
        before_status: work_package.status,
        after_status: work_package.status
      })

    if dashboard_changed, do: Map.put(result, :dashboard_changed, true), else: result
  end

  defp base_result(%WorkPackage{} = work_package, payload) do
    %{
      work_package_id: work_package.id,
      work_package_status: work_package.status,
      kind: work_package.kind,
      pr_url: payload["url"],
      repository: payload["repository"],
      number: payload["number"],
      head_sha: payload["head_sha"]
    }
  end

  defp metadata_idempotency_key(payload) do
    "operator:" <> Base.url_encode64(:erlang.term_to_binary(payload), padding: false)
  end

  defp error_reason({:delivery_reconciliation_failed, "database_busy"}), do: "database_busy"
  defp error_reason(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp error_reason({reason, status}) when is_atom(reason) and is_integer(status), do: "#{reason}:#{status}"
  defp error_reason({reason, _detail}) when is_atom(reason), do: Atom.to_string(reason)
  defp error_reason(reason), do: inspect(reason)

  defp stringify_keys(%{} = map), do: Map.new(map, fn {key, value} -> {to_string(key), value} end)

  defp missing_base_branch?(%WorkPackage{base_branch: package_base_branch}, payload) do
    is_nil(clean_branch(package_base_branch)) or is_nil(clean_branch(payload["base_branch"]))
  end

  defp base_branch_matches?(%WorkPackage{base_branch: package_base_branch}, payload) do
    clean_branch(package_base_branch) == clean_branch(payload["base_branch"])
  end

  defp clean_head_sha(value) when is_binary(value) do
    value = String.trim(value)
    if value == "", do: nil, else: value
  end

  defp clean_head_sha(_value), do: nil

  defp clean_branch(value) when is_binary(value) do
    value = String.trim(value)
    if value == "", do: nil, else: value
  end

  defp clean_branch(_value), do: nil

  defp terminal_github_client do
    Application.get_env(:symphony_elixir, :sympp_github_client, DefaultClient)
  end

  defp missing_repository?(%WorkPackage{repo: package_repo}, payload) do
    is_nil(clean_repository(package_repo)) or is_nil(clean_repository(payload["repository"]))
  end

  defp repository_matches?(%WorkPackage{repo: package_repo}, payload) do
    RepoIdentity.scope_match?(package_repo, payload["repository"], local_path_remotes?: true)
  end

  defp clean_repository(value) when is_binary(value) do
    value = value |> String.trim() |> String.downcase()
    if value == "", do: nil, else: value
  end

  defp clean_repository(_value), do: nil

  defp clean_string(value) when is_binary(value) do
    value = String.trim(value)
    if value == "", do: nil, else: value
  end

  defp clean_string(_value), do: nil
end
