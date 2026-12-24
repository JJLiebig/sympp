defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequests.DeliveryBoard do
  @moduledoc false

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.Dashboard.{BlockerProjection, MetadataProjection}
  alias SymphonyElixir.SymphonyPlusPlus.FactoryRepos
  alias SymphonyElixir.SymphonyPlusPlus.GitHub.PullRequestProgress
  alias SymphonyElixir.SymphonyPlusPlus.Observer
  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Planning.ProgressEvent
  alias SymphonyElixir.SymphonyPlusPlus.Policies.Templates
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Lifecycle
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageActivity
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDelivery
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DeliveryBoard.Signals
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.OperatorReport
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @ready_statuses ["ready"]
  @runtime_merge_required_kinds ["hotfix", "adapter", "mcp", "skill", "hooks"]
  @delivery_lookup_chunk_size 400
  @context_lookup_chunk_size 400
  @bounded_string_limit 240

  @delivery_states %{
    "pr_merged" => {"delivered", "Delivered", "success", "Recorded delivery outcome says the linked PR merged."},
    "completed_no_pr" => {"completed_no_pr", "Completed Without PR", "success", "Recorded delivery outcome says the WorkPackage completed without a PR."},
    "superseded" => {"superseded", "Superseded", "neutral", "Recorded delivery outcome says this WorkPackage was superseded by a successor."},
    "abandoned" => {"abandoned", "Abandoned", "neutral", "Recorded delivery outcome says this WorkPackage was abandoned."},
    "finished" => {"finished", "Finished", "success", "Recorded delivery outcome says the WorkPackage was finished while its PR waits on someone else."},
    "skipped" => {"skipped", "Skipped", "neutral", "Recorded delivery outcome says this WorkPackage was skipped."},
    "legacy" => {"legacy", "Ended", "neutral", "The WorkPackage ended before ending rows recorded how."}
  }

  @attention_details %{
    "active_blocker" => {"Blocker", "critical", "Active blocker."},
    "active_runtime" => {"Active", "info", "Worker activity is still current."},
    "unmet_dependencies" => {"Dependency Blocked", "warning", "Required WorkPackages are not resolved."},
    "pr_closed" => {"Closed", "warning", "The PR closed without merging."},
    "work_package_active_after_delivery" => {"Active After Delivery", "warning", "Worker activity remains after delivery closeout."},
    "work_package_blocked_after_delivery" => {"Blocked After Delivery", "warning", "A blocker remains after delivery closeout."},
    "work_package_status_stale_after_delivery" => {"Status Needs Repair", "warning", "Package status does not match the delivery outcome."},
    "pr_merged_without_delivery_outcome" => {"Needs Closeout", "warning", "Merged PR needs delivery closeout."},
    "terminal_package_without_delivery_outcome" => {"Needs Closeout", "warning", "Terminal package needs delivery closeout."}
  }

  @type repo :: module()
  @type error :: Repository.error() | :database_busy | {:storage_failed, String.t()} | term()
  @type work_package_visibility :: %{
          visible_work_packages: [WorkPackage.t()]
        }

  @spec project(repo(), String.t()) :: {:ok, map()} | {:error, error()}
  @spec project(repo(), String.t(), keyword()) :: {:ok, map()} | {:error, error()}
  def project(repo, work_request_id, opts \\ []) when is_atom(repo) and is_binary(work_request_id) and is_list(opts) do
    with {:ok, work_request} <- work_request(repo, work_request_id, opts),
         {:ok, work_packages} <- work_packages(repo, work_request_id, opts),
         {:ok, deliveries_by_slice_id} <- delivery_context(repo, work_request_id, work_packages, opts),
         visible_work_packages = work_packages,
         {:ok, execution_graphs} <-
           Signals.execution_graphs(
             repo,
             [work_request],
             %{work_request_id => work_packages},
             deliveries_by_slice_id,
             opts
           ),
         context_packages = context_packages(visible_work_packages, execution_graphs, opts[:row_work_package_ids]),
         {:ok, context} <- projection_context(repo, context_packages, deliveries_by_slice_id, opts) do
      context =
        context
        |> Map.put(:execution_graphs, execution_graphs)
        |> Map.put(:dependency_indexes, Signals.dependency_context(execution_graphs))

      slices = project_slices(visible_work_packages, deliveries_by_slice_id, context, opts)
      {:ok, board_payload(work_request, slices)}
    end
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
  end

  @spec visible_work_packages(repo(), String.t(), [WorkPackage.t()]) ::
          {:ok, [WorkPackage.t()]} | {:error, error()}
  @spec visible_work_packages(repo(), String.t(), [WorkPackage.t()], keyword()) ::
          {:ok, [WorkPackage.t()]} | {:error, error()}
  def visible_work_packages(repo, work_request_id, work_packages, opts \\ [])
      when is_atom(repo) and is_binary(work_request_id) and is_list(work_packages) and is_list(opts) do
    with {:ok, visibility} <- work_package_visibility(repo, work_request_id, work_packages, opts) do
      {:ok, Map.fetch!(visibility, :visible_work_packages)}
    end
  end

  @spec work_package_visibility(repo(), String.t(), [WorkPackage.t()]) ::
          {:ok, work_package_visibility()} | {:error, error()}
  @spec work_package_visibility(repo(), String.t(), [WorkPackage.t()], keyword()) ::
          {:ok, work_package_visibility()} | {:error, error()}
  def work_package_visibility(_repo, _work_request_id, work_packages, _opts \\ [])
      when is_list(work_packages) do
    {:ok, %{visible_work_packages: work_packages}}
  end

  @spec project_many(repo(), [WorkRequest.t()], %{optional(String.t()) => [WorkPackage.t()]}) ::
          {:ok, %{optional(String.t()) => map()}} | {:error, error()}
  @spec project_many(repo(), [WorkRequest.t()], %{optional(String.t()) => [WorkPackage.t()]}, keyword()) ::
          {:ok, %{optional(String.t()) => map()}} | {:error, error()}
  def project_many(repo, work_requests, work_packages_by_request, opts \\ [])
      when is_atom(repo) and is_list(work_requests) and is_map(work_packages_by_request) and is_list(opts) do
    with :ok <- validate_work_packages_by_request(work_requests, work_packages_by_request),
         work_packages = all_work_packages(work_requests, work_packages_by_request),
         {:ok, deliveries_by_slice_id} <- delivery_context(repo, work_packages, opts),
         visible_work_packages_by_request = work_packages_by_request,
         visible_work_packages = all_work_packages(work_requests, visible_work_packages_by_request),
         {:ok, execution_graphs} <-
           Signals.execution_graphs(repo, work_requests, work_packages_by_request, deliveries_by_slice_id, opts),
         {:ok, context} <- projection_context(repo, visible_work_packages, deliveries_by_slice_id, opts) do
      context =
        context
        |> Map.put(:execution_graphs, execution_graphs)
        |> Map.put(:dependency_indexes, Signals.dependency_context(execution_graphs))

      {:ok,
       Map.new(
         work_requests,
         &project_request_board(
           &1,
           work_packages_by_request,
           visible_work_packages_by_request,
           deliveries_by_slice_id,
           context,
           opts
         )
       )}
    end
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
  end

  defp project_request_board(
         %WorkRequest{} = work_request,
         _work_packages_by_request,
         visible_work_packages_by_request,
         deliveries_by_slice_id,
         context,
         opts
       ) do
    visible_request_work_packages = Map.get(visible_work_packages_by_request, work_request.id, [])
    slices = project_slices(visible_request_work_packages, deliveries_by_slice_id, context, opts)

    board = board_payload(work_request, slices)

    board =
      if Keyword.get(opts, :include_execution_graph?, false),
        do: Map.put(board, :execution_graph, Map.fetch!(context.execution_graphs, work_request.id)),
        else: board

    {work_request.id, board}
  end

  defp work_request(repo, work_request_id, opts) do
    case Keyword.get(opts, :work_request) do
      %WorkRequest{id: ^work_request_id} = work_request -> {:ok, work_request}
      nil -> Repository.get(repo, work_request_id)
      _other -> {:error, :not_found}
    end
  end

  defp work_packages(repo, work_request_id, opts) do
    case Keyword.get(opts, :work_packages) do
      nil ->
        Repository.list_work_packages(repo, work_request_id)

      work_packages when is_list(work_packages) ->
        if Enum.all?(work_packages, &work_package_for_work_request?(&1, work_request_id)) do
          {:ok, work_packages}
        else
          {:error, :not_found}
        end

      _other ->
        {:error, :not_found}
    end
  end

  defp work_package_for_work_request?(%WorkPackage{work_request_id: slice_work_request_id}, work_request_id) do
    slice_work_request_id == work_request_id
  end

  defp work_package_for_work_request?(_value, _work_request_id), do: false

  defp delivery_context(repo, work_request_id, work_packages, opts) do
    case Keyword.fetch(opts, :deliveries_by_slice_id) do
      {:ok, deliveries_by_slice_id} -> validate_delivery_context(deliveries_by_slice_id, work_packages)
      :error -> work_package_deliveries_by_id(repo, work_request_id, work_packages)
    end
  end

  defp delivery_context(repo, work_packages, opts) do
    case Keyword.fetch(opts, :deliveries_by_slice_id) do
      {:ok, deliveries_by_slice_id} -> validate_delivery_context(deliveries_by_slice_id, work_packages)
      :error -> work_package_deliveries_by_id(repo, work_packages)
    end
  end

  defp validate_delivery_context(deliveries_by_slice_id, work_packages) when is_map(deliveries_by_slice_id) do
    valid_keys = MapSet.new(work_packages, &{&1.work_request_id, &1.id})

    if Enum.all?(deliveries_by_slice_id, fn {key, delivery} ->
         MapSet.member?(valid_keys, key) and delivery_key(delivery) == key
       end) do
      {:ok, deliveries_by_slice_id}
    else
      {:error, :not_found}
    end
  end

  defp validate_delivery_context(_deliveries_by_slice_id, _work_packages), do: {:error, :not_found}

  defp delivery_key(%WorkPackageDelivery{work_request_id: work_request_id, work_package_id: work_package_id}),
    do: {work_request_id, work_package_id}

  defp work_package_deliveries_by_id(_repo, _work_request_id, []), do: {:ok, %{}}

  defp work_package_deliveries_by_id(repo, work_request_id, work_packages) do
    deliveries =
      Enum.flat_map(work_package_chunks(work_packages), fn work_package_chunk ->
        work_package_ids = Enum.map(work_package_chunk, & &1.id)

        repo.all(
          from(delivery in WorkPackageDelivery,
            where: delivery.work_request_id == ^work_request_id,
            where: delivery.work_package_id in ^work_package_ids
          )
        )
      end)

    {:ok, Map.new(deliveries, &{{&1.work_request_id, &1.work_package_id}, &1})}
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
  end

  @spec work_package_deliveries_by_id(repo(), [WorkPackage.t()]) :: {:ok, map()} | {:error, error()}
  def work_package_deliveries_by_id(_repo, []), do: {:ok, %{}}

  def work_package_deliveries_by_id(repo, work_packages) do
    deliveries =
      Enum.flat_map(work_package_chunks(work_packages), fn work_package_chunk ->
        work_package_ids = Enum.map(work_package_chunk, & &1.id)
        work_request_ids = work_package_chunk |> Enum.map(& &1.work_request_id) |> Enum.uniq()

        repo.all(
          from(delivery in WorkPackageDelivery,
            where: delivery.work_request_id in ^work_request_ids,
            where: delivery.work_package_id in ^work_package_ids
          )
        )
      end)

    {:ok, Map.new(deliveries, &{{&1.work_request_id, &1.work_package_id}, &1})}
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
  end

  defp work_package_chunks(work_packages), do: Enum.chunk_every(work_packages, @delivery_lookup_chunk_size)
  defp context_lookup_chunks(work_package_ids), do: Enum.chunk_every(work_package_ids, @context_lookup_chunk_size)

  defp validate_work_packages_by_request(work_requests, work_packages_by_request) do
    if Enum.all?(work_requests, &work_packages_match_work_request?(&1, work_packages_by_request)) do
      :ok
    else
      {:error, :not_found}
    end
  end

  defp work_packages_match_work_request?(%WorkRequest{} = work_request, work_packages_by_request) do
    work_packages_by_request
    |> Map.get(work_request.id, [])
    |> Enum.all?(&work_package_for_work_request?(&1, work_request.id))
  end

  defp all_work_packages(work_requests, work_packages_by_request) do
    Enum.flat_map(work_requests, &Map.get(work_packages_by_request, &1.id, []))
  end

  defp board_payload(work_request, work_packages) do
    %{
      work_request_id: work_request.id,
      blockers: OperatorReport.blockers(work_request.report),
      work_package_count: length(work_packages),
      counts: state_counts(work_packages),
      work_packages: work_packages
    }
  end

  defp delivery_for_slice(deliveries_by_slice_id, %WorkPackage{} = work_package) do
    Map.get(deliveries_by_slice_id, {work_package.work_request_id, work_package.id})
  end

  defp work_packages_by_scope(work_packages) do
    Map.new(work_packages, &{{&1.work_request_id, &1.id}, &1})
  end

  defp projection_context(repo, work_packages, deliveries_by_slice_id, opts) do
    all_work_package_ids =
      work_packages
      |> Enum.flat_map(fn %WorkPackage{} = work_package ->
        delivery = delivery_for_slice(deliveries_by_slice_id, work_package)
        [work_package.id, delivery && delivery.successor_work_package_id]
      end)
      |> Enum.filter(&filled_string?/1)
      |> Enum.uniq()

    work_package_ids = visible_work_package_ids(all_work_package_ids, Keyword.get(opts, :visible_work_package_ids, :all))
    hidden_work_package_ids = MapSet.difference(MapSet.new(all_work_package_ids), MapSet.new(work_package_ids))

    preloaded_contexts = Keyword.get(opts, :work_package_contexts, %{}) || %{}
    preloaded_work_packages = preloaded_work_packages(work_package_ids, preloaded_contexts)
    preloaded_activity_contexts = preloaded_activity_contexts(work_package_ids, preloaded_contexts)
    preloaded_metadata_contexts = preloaded_metadata_contexts(work_package_ids, preloaded_contexts)
    metadata_fallback_ids = missing_ids(work_package_ids, preloaded_metadata_contexts)

    work_packages =
      repo
      |> work_packages_by_id(missing_ids(work_package_ids, preloaded_work_packages))
      |> Map.merge(preloaded_work_packages)

    preloaded_progress_events =
      preloaded_contexts
      |> Map.take(work_package_ids)
      |> Enum.flat_map(fn
        {id, %{progress_events: events}} when is_list(events) -> [{id, events}]
        _context -> []
      end)
      |> Map.new()

    progress_events =
      repo
      |> progress_events_by_work_package_id(missing_ids(work_package_ids, preloaded_progress_events))
      |> Map.merge(preloaded_progress_events)

    loaded_progress_events = Map.new(metadata_fallback_ids, &{&1, Map.get(progress_events, &1, [])})

    activity_contexts =
      repo
      |> activity_contexts_by_id(missing_ids(work_package_ids, preloaded_activity_contexts), loaded_progress_events)
      |> Map.merge(preloaded_activity_contexts)

    # Atomic plan revisions use the ledger projection, without querying Herdr or Git for display fields.
    live_signals? = Keyword.get(opts, :include_live_signals?, true)

    {:ok,
     %{
       work_packages: work_packages,
       progress_events: progress_events,
       activity_contexts: activity_contexts,
       metadata_contexts: preloaded_metadata_contexts,
       observations: Observer.observations(repo, work_package_ids),
       live_signals?: live_signals?,
       workers: if(live_signals?, do: Ownership.workers(repo, work_package_ids), else: %{}),
       hidden_work_package_ids: hidden_work_package_ids
     }}
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
  end

  defp visible_work_package_ids(work_package_ids, :all), do: work_package_ids
  defp visible_work_package_ids(work_package_ids, nil), do: work_package_ids

  defp visible_work_package_ids(work_package_ids, visible_ids) when is_list(visible_ids) do
    visible_ids = MapSet.new(visible_ids)
    Enum.filter(work_package_ids, &MapSet.member?(visible_ids, &1))
  end

  defp work_packages_by_id(_repo, []), do: %{}

  defp work_packages_by_id(repo, work_package_ids) do
    work_package_ids
    |> context_lookup_chunks()
    |> Enum.flat_map(fn work_package_id_chunk ->
      repo.all(from(work_package in WorkPackage, where: work_package.id in ^work_package_id_chunk))
    end)
    |> Map.new(&{&1.id, &1})
  end

  defp preloaded_work_packages(work_package_ids, contexts) when is_map(contexts) do
    allowed_ids = MapSet.new(work_package_ids)

    contexts
    |> Enum.flat_map(&preloaded_work_package(&1, allowed_ids))
    |> Map.new()
  end

  defp preloaded_work_package({work_package_id, %{work_package: %WorkPackage{} = work_package}}, allowed_ids) do
    if MapSet.member?(allowed_ids, work_package_id) do
      [{work_package_id, work_package}]
    else
      []
    end
  end

  defp preloaded_work_package(_context, _allowed_ids), do: []

  defp preloaded_activity_contexts(work_package_ids, contexts) when is_map(contexts) do
    allowed_ids = MapSet.new(work_package_ids)

    contexts
    |> Enum.flat_map(&preloaded_activity_context(&1, allowed_ids))
    |> Map.new()
  end

  defp preloaded_activity_context({work_package_id, context}, allowed_ids) when is_map(context) do
    case {MapSet.member?(allowed_ids, work_package_id), preloaded_activity_context(context)} do
      {true, {:ok, activity_context}} -> [{work_package_id, activity_context}]
      _missing -> []
    end
  end

  defp preloaded_activity_context(_context, _allowed_ids), do: []

  defp preloaded_metadata_contexts(work_package_ids, contexts) when is_map(contexts) do
    allowed_ids = MapSet.new(work_package_ids)

    contexts
    |> Enum.flat_map(&preloaded_metadata_context(&1, allowed_ids))
    |> Map.new()
  end

  defp preloaded_metadata_context({work_package_id, context}, allowed_ids) when is_map(context) do
    case {MapSet.member?(allowed_ids, work_package_id), preloaded_metadata_context(context)} do
      {true, {:ok, metadata}} -> [{work_package_id, metadata}]
      _missing -> []
    end
  end

  defp preloaded_metadata_context(_context, _allowed_ids), do: []

  defp preloaded_metadata_context(%{metadata: metadata}) when is_map(metadata) and map_size(metadata) > 0 do
    {:ok, metadata}
  end

  defp preloaded_metadata_context(%{card: %{metadata: metadata}}) when is_map(metadata) and map_size(metadata) > 0 do
    {:ok, metadata}
  end

  defp preloaded_metadata_context(_context), do: :error

  defp preloaded_activity_context(%{blocker_state: blocker_state, runtime_state: runtime_state} = context)
       when is_map(blocker_state) and is_map(runtime_state) do
    {:ok, %{blocker_state: blocker_state, runtime_state: runtime_state, worker_signal: Map.get(context, :worker_signal)}}
  end

  defp preloaded_activity_context(%{card: %{operational_state: operational_state}} = context) when is_map(operational_state) do
    worker_signal = Map.get(context, :worker_signal)

    {:ok,
     %{
       blocker_state: %{active?: card_blocked?(operational_state), latest_gate_at: nil},
       runtime_state: %{active?: map_value(operational_state, "has_active_worker") == true, latest_gate_at: nil},
       worker_signal: worker_signal
     }}
  end

  defp preloaded_activity_context(_context), do: :error

  defp card_blocked?(operational_state) do
    operational_state
    |> map_value("attention_items")
    |> List.wrap()
    |> Enum.any?(&(is_map(&1) and map_value(&1, "key") == "active_blocker"))
  end

  defp missing_ids(work_package_ids, preloaded_by_id) do
    Enum.reject(work_package_ids, &Map.has_key?(preloaded_by_id, &1))
  end

  defp progress_events_by_work_package_id(_repo, []), do: %{}

  defp progress_events_by_work_package_id(repo, work_package_ids) do
    work_package_ids
    |> context_lookup_chunks()
    |> Enum.flat_map(fn work_package_id_chunk ->
      repo.all(
        from(progress_event in ProgressEvent,
          where: progress_event.work_package_id in ^work_package_id_chunk,
          order_by: [asc: progress_event.work_package_id, asc: progress_event.sequence, asc: progress_event.created_at, asc: progress_event.id]
        )
      )
    end)
    |> Enum.group_by(& &1.work_package_id)
  end

  defp activity_contexts_by_id(_repo, [], _progress_events_by_id), do: %{}

  defp activity_contexts_by_id(repo, work_package_ids, progress_events_by_id) do
    work_package_ids
    |> context_lookup_chunks()
    |> Enum.map(&WorkPackageActivity.contexts(repo, &1, progress_events_by_id))
    |> Enum.reduce(%{}, &Map.merge/2)
  end

  # `row_work_package_ids` limits the rows and counts a caller gets back. The
  # graph, successors and visibility still cover every package. A row also reads
  # the activity of its own unmet prerequisites, including ended ones.
  defp context_packages(work_packages, _execution_graphs, nil), do: work_packages

  defp context_packages(work_packages, execution_graphs, row_ids) do
    context_ids =
      for {_id, graph} <- execution_graphs,
          unmet <- graph.unmet_dependencies,
          MapSet.member?(row_ids, unmet.work_package_id),
          id <- unmet.prerequisite_work_package_ids,
          into: row_ids,
          do: id

    row_packages(work_packages, context_ids)
  end

  defp row_packages(work_packages, nil), do: work_packages
  defp row_packages(work_packages, ids), do: Enum.filter(work_packages, &MapSet.member?(ids, &1.id))

  defp project_slices(work_packages, deliveries_by_slice_id, context, opts) do
    slices_by_scope = work_packages_by_scope(work_packages)

    work_packages
    |> row_packages(opts[:row_work_package_ids])
    |> Enum.map(&project_slice(&1, deliveries_by_slice_id, slices_by_scope, context, opts))
  end

  defp project_slice(%WorkPackage{} = work_package, deliveries_by_slice_id, slices_by_scope, context, opts) do
    delivery = delivery_for_slice(deliveries_by_slice_id, work_package)
    work_package_summary = slice_work_package_summary(work_package.id, delivery, context, opts)
    events = Map.get(context.progress_events, work_package.id, [])
    blockers = package_blockers(work_package, context, events)
    work_package_summary = if work_package_summary, do: Map.put(work_package_summary, :blockers, blockers)
    operational_work_package = work_package_summary || hidden_work_package_marker(work_package, context)
    operational_state = operational_state(work_package, delivery, operational_work_package)
    eligibility = merge_eligibility(work_package, context, operational_state.key, blockers, work_package_summary[:pr_signal])

    activity_signal =
      Signals.activity(
        work_package,
        Map.put(work_package_summary || %{}, :merge_eligibility, eligibility),
        operational_state,
        events
      )

    operational_state = Map.put(operational_state, :activity_signal, activity_signal)
    work_package_summary = if(work_package_summary, do: Map.put(work_package_summary, :activity_signal, activity_signal))

    work_package_summary =
      if(work_package_summary, do: Map.put(work_package_summary, :board_state, Signals.board_state(work_package, work_package_summary, delivery)))

    if Keyword.get(opts, :slice_projection) == :operational_state do
      operational_slice(work_package, delivery, operational_state, eligibility, context)
    else
      successor = successor_context(delivery, slices_by_scope, context)

      full_slice(work_package, delivery, context, work_package_summary, successor, operational_state, eligibility)
    end
  end

  defp package_blockers(%WorkPackage{status: "ended"}, _context, _events), do: []

  defp package_blockers(work_package, context, events),
    do: BlockerProjection.blockers(events) ++ Signals.dependency_blockers(context, work_package.id)

  defp operational_slice(%WorkPackage{} = work_package, delivery, operational_state, eligibility, context) do
    %{
      id: work_package.id,
      work_request_id: work_package.work_request_id,
      raw_status: work_package.status,
      delivery_outcome: delivery && delivery.outcome,
      successor_work_package_id: visible_work_package_id(delivery && delivery.successor_work_package_id, context),
      operational_state: operational_state,
      merge_eligibility: eligibility,
      attention_reason_codes: Enum.uniq(Map.fetch!(operational_state, :attention_reason_codes) ++ dependency_attention(eligibility))
    }
  end

  defp full_slice(%WorkPackage{} = work_package, delivery, context, work_package_summary, successor, operational_state, eligibility) do
    %{
      id: work_package.id,
      work_request_id: work_package.work_request_id,
      sequence: work_package.sequence,
      title: work_package.title,
      raw_status: work_package.status,
      delivery_outcome: delivery && delivery.outcome,
      delivery: delivery_summary(delivery, context),
      work_package: work_package_summary,
      work_package_hidden?: hidden_work_package?(work_package.id, context),
      successor: successor,
      operational_state: operational_state,
      merge_eligibility: eligibility,
      attention_reason_codes: Enum.uniq(Map.fetch!(operational_state, :attention_reason_codes) ++ dependency_attention(eligibility))
    }
  end

  defp merge_eligibility(work_package, context, operational_key, blockers, pr) do
    entries = get_in(context, [:execution_graphs, work_package.work_request_id, :merge_eligibility]) || []
    eligibility = Enum.find(entries, &(&1.work_package_id == work_package.id)) || %{eligible: false, reason_codes: ["dependencies_unavailable"]}

    cond do
      operational_key == "pr_closed" ->
        eligibility
        |> Map.put(:eligible, false)
        |> Map.update!(:reason_codes, &Enum.uniq(["pr_closed" | &1]))
        |> Map.put(:next_action, "close_work_package")

      get_in(context, [:activity_contexts, work_package.id, :blocker_state, :active?]) == true ->
        eligibility
        |> Map.put(:eligible, false)
        |> Map.update!(:reason_codes, &Enum.uniq(["active_blocker" | &1]))
        |> Map.put(:next_action, Signals.blocker_action(blockers) || "wait")

      Signals.blocker_action(blockers) == "replan" ->
        Map.put(eligibility, :next_action, "replan")

      # A package whose GitHub or review state can't be read isn't merge
      # eligible until the Observer reads it again.
      observation_stale(context, work_package.id) != [] ->
        eligibility
        |> Map.put(:eligible, false)
        |> Map.update!(:reason_codes, &Enum.uniq(["observation_stale" | &1]))
        |> Map.put(:next_action, "wait")

      true ->
        pr_eligibility(eligibility, pr)
    end
  end

  defp pr_eligibility(%{eligible: true} = eligibility, %{status: "open", head_matches: true, conflicting: true}),
    do: %{eligibility | eligible: false, reason_codes: ["merge_conflict"], next_action: "resolve_merge_conflict"}

  defp pr_eligibility(eligibility, _pr), do: eligibility

  defp observation_stale(context, work_package_id) do
    case get_in(context, [:observations, work_package_id]) do
      %{stale: stale} when is_list(stale) -> stale
      _none -> []
    end
  end

  defp observed_stacking(context, work_package_id) do
    case get_in(context, [:observations, work_package_id]) do
      %{stacked_on: stacked_on} when is_list(stacked_on) -> stacked_on
      _none -> []
    end
  end

  defp observed_review(context, work_package_id) do
    case get_in(context, [:observations, work_package_id]) do
      %{review: %{} = review} -> review
      _none -> nil
    end
  end

  defp observed_pr(context, work_package_id) do
    case get_in(context, [:observations, work_package_id]) do
      %{pr: %{} = pr} -> pr
      _none -> nil
    end
  end

  defp dependency_attention(eligibility), do: Enum.filter(eligibility.reason_codes, &(&1 == "delivery_order_violation"))

  defp slice_work_package_summary(work_package_id, delivery, context, opts) do
    if Keyword.get(opts, :slice_projection) == :operational_state do
      operational_work_package_summary(work_package_id, context)
    else
      work_package_summary(work_package_id, delivery, context)
    end
  end

  defp operational_work_package_summary(nil, _context), do: nil
  defp operational_work_package_summary("", _context), do: nil

  defp operational_work_package_summary(work_package_id, context) do
    visible_operational_work_package_summary(work_package_id, context)
  end

  defp visible_operational_work_package_summary(work_package_id, context) do
    case get_in(context, [:work_packages, work_package_id]) do
      %WorkPackage{} = work_package ->
        events = Map.get(context.progress_events, work_package_id, [])
        activity = Map.get(context.activity_contexts, work_package_id, WorkPackageActivity.empty_context())
        metadata = Map.get(context.metadata_contexts, work_package_id) || metadata_from_progress_events(events)

        %{
          id: work_package.id,
          raw_status: work_package.status,
          merge_required: merge_required?(work_package),
          pr_required: pr_required?(work_package),
          pr: pr_summary(legacy_pr_metadata(metadata), nil),
          pr_signal: Signals.pr(metadata),
          dependency_signal: Signals.dependency(work_package, context),
          worker_signal: Map.get(activity, :worker_signal),
          worker_terminal: Signals.worker_terminal(Map.get(Map.get(context, :workers, %{}), work_package.id)),
          observation_stale: observation_stale(context, work_package.id),
          github_hold: if(Lifecycle.in_flight?(work_package), do: Observer.github_hold(context.observations[work_package.id])),
          stacked_on: observed_stacking(context, work_package.id),
          review_signal: Signals.review(work_package, metadata, observed_review(context, work_package.id)),
          blocker_state: Map.fetch!(activity, :blocker_state),
          runtime_state: Map.fetch!(activity, :runtime_state)
        }

      _missing ->
        nil
    end
  end

  defp delivery_summary(nil, _context), do: nil

  defp delivery_summary(%WorkPackageDelivery{} = delivery, context) do
    %{
      id: delivery.id,
      outcome: delivery.outcome,
      legacy_status: delivery.legacy_status,
      recorded_by: delivery.recorded_by,
      recorded_at: delivery.recorded_at,
      pr_url: delivery.pr_url,
      pr_number: delivery.pr_number,
      pr_repository: delivery.pr_repository,
      pr_merged_at: delivery.pr_merged_at,
      merge_commit_sha: delivery.merge_commit_sha,
      no_pr_evidence: bounded_string(delivery.no_pr_evidence),
      successor_work_package_id: visible_work_package_id(delivery.successor_work_package_id, context),
      superseded_reason: bounded_string(delivery.superseded_reason),
      abandoned_rationale: bounded_string(delivery.abandoned_rationale)
    }
  end

  defp work_package_summary(nil, _delivery, _context), do: nil
  defp work_package_summary("", _delivery, _context), do: nil

  defp work_package_summary(work_package_id, delivery, context) do
    visible_work_package_summary(work_package_id, delivery, context)
  end

  defp visible_work_package_summary(work_package_id, delivery, context) do
    case get_in(context, [:work_packages, work_package_id]) do
      %WorkPackage{} = work_package ->
        events = Map.get(context.progress_events, work_package_id, [])
        activity = Map.get(context.activity_contexts, work_package_id, WorkPackageActivity.empty_context())
        metadata = Map.get(context.metadata_contexts, work_package_id) || metadata_from_progress_events(events)

        %{
          id: work_package.id,
          title: work_package.title,
          kind: work_package.kind,
          repo: work_package.repo,
          base_branch: work_package.base_branch,
          branch_pattern: work_package.branch_pattern,
          raw_status: work_package.status,
          status: work_package.status,
          merge_required: merge_required?(work_package),
          pr_required: pr_required?(work_package),
          branch: branch_summary(map_value(metadata, "branch")),
          pr: pr_summary(legacy_pr_metadata(metadata), delivery),
          worker_signal: Map.get(activity, :worker_signal),
          repo_signal: if(context.live_signals?, do: FactoryRepos.repo_signal(work_package.repo), else: %{}),
          pr_signal: Signals.pr(metadata, delivery, observed_pr(context, work_package.id)),
          worker_terminal: Signals.worker_terminal(Map.get(Map.get(context, :workers, %{}), work_package.id)),
          observation_stale: observation_stale(context, work_package.id),
          github_hold: if(Lifecycle.in_flight?(work_package), do: Observer.github_hold(context.observations[work_package.id])),
          stacked_on: observed_stacking(context, work_package.id),
          review_signal: Signals.review(work_package, metadata, observed_review(context, work_package.id)),
          ci_override: Signals.ci_override(work_package),
          dependency_signal: Signals.dependency(work_package, context),
          blocker_state: Map.fetch!(activity, :blocker_state),
          runtime_state: Map.fetch!(activity, :runtime_state)
        }

      _missing ->
        nil
    end
  end

  defp metadata_from_progress_events(events) do
    branch = latest_payload(events, "branch", "attach_branch")
    current = MetadataProjection.metadata(events)

    %{
      branch: branch,
      pr: map_value(current, "pr"),
      legacy_pr: latest_pr_payload(events)
    }
  end

  defp legacy_pr_metadata(metadata), do: map_value(metadata, "legacy_pr") || map_value(metadata, "pr")

  defp branch_summary(nil), do: nil
  defp branch_summary(payload) when not is_map(payload), do: nil

  defp branch_summary(%{} = payload) do
    %{
      type: bounded_string(map_value(payload, "type")),
      source_tool: bounded_string(map_value(payload, "source_tool")),
      branch: bounded_string(map_value(payload, "branch")),
      head_sha: bounded_string(map_value(payload, "head_sha"))
    }
    |> reject_nil_values()
    |> non_empty_map()
  end

  defp pr_summary(nil, _delivery), do: nil
  defp pr_summary(payload, _delivery) when not is_map(payload), do: nil

  defp pr_summary(%{} = payload, delivery) do
    %{
      type: bounded_string(map_value(payload, "type")),
      source_tool: bounded_string(map_value(payload, "source_tool")),
      url: bounded_string(map_value(payload, "url")),
      pr_number: integer_value(first_map_value(payload, ["pr_number", "number"])),
      pr_repository: bounded_string(first_map_value(payload, ["pr_repository", "repository"])),
      head_sha: bounded_string(map_value(payload, "head_sha")),
      current_head_sha: bounded_string(map_value(payload, "current_head_sha")),
      base_ref: bounded_string(map_value(payload, "base_ref")),
      head_ref: bounded_string(map_value(payload, "head_ref")),
      merged: boolean_or_bounded_string(map_value(payload, "merged")),
      state: bounded_string(map_value(payload, "state")),
      status: bounded_string(map_value(payload, "status")),
      conclusion: bounded_string(map_value(payload, "conclusion")),
      stale: boolean_or_bounded_string(map_value(payload, "stale")),
      merge_state: merge_state_summary(map_value(payload, "merge_state"), delivery)
    }
    |> reject_nil_values()
    |> non_empty_map()
  end

  defp merge_state_summary(_merge_state, %{outcome: "pr_merged"}), do: %{merged: true, status: "merged"}

  defp merge_state_summary(%{} = merge_state, _delivery) do
    %{
      merged: boolean_or_bounded_string(map_value(merge_state, "merged")),
      state: bounded_string(map_value(merge_state, "state")),
      status: bounded_string(map_value(merge_state, "status")),
      mergeable_state: bounded_string(map_value(merge_state, "mergeable_state"))
    }
    |> reject_nil_values()
    |> non_empty_map()
  end

  defp merge_state_summary(_merge_state, _delivery), do: nil

  defp successor_context(nil, _slices_by_scope, _context), do: nil

  defp successor_context(%WorkPackageDelivery{outcome: "superseded"} = delivery, slices_by_scope, context) do
    successor_work_package = Map.get(slices_by_scope, {delivery.work_request_id, delivery.successor_work_package_id})
    successor_work_package_id = delivery.successor_work_package_id

    %{
      work_package_id: visible_work_package_id(successor_work_package_id, context),
      work_package: successor_slice_summary(successor_work_package, context)
    }
  end

  defp successor_context(%WorkPackageDelivery{}, _slices_by_scope, _context), do: nil

  defp successor_slice_summary(nil, _context), do: nil

  defp successor_slice_summary(%WorkPackage{} = work_package, context) do
    %{
      id: work_package.id,
      sequence: work_package.sequence,
      title: work_package.title,
      raw_status: work_package.status,
      work_package_id: visible_work_package_id(work_package.id, context)
    }
  end

  defp operational_state(%WorkPackage{} = work_package, %WorkPackageDelivery{} = delivery, work_package_summary) do
    {key, label, tone, reason} = Map.fetch!(@delivery_states, delivery.outcome)
    codes = terminal_delivery_attention_codes(delivery, work_package_summary)

    state(key, label, tone, reason, work_package.status, delivery.outcome, work_package_summary, codes)
  end

  defp operational_state(%WorkPackage{} = work_package, nil, work_package_summary) do
    no_delivery_operational_state(work_package, work_package_summary)
  end

  defp hidden_work_package_marker(%WorkPackage{} = work_package, context) do
    if hidden_work_package?(work_package.id, context), do: :hidden
  end

  defp no_delivery_operational_state(%WorkPackage{status: "planned"} = work_package, nil) do
    state("planned", "Planned", "neutral", "WorkPackage is planned and has not been dispatched.", work_package.status, nil, nil, [])
  end

  defp no_delivery_operational_state(%WorkPackage{} = work_package, :hidden) do
    state(
      "dispatched",
      "Dispatched",
      "neutral",
      "WorkPackage is hidden by the current scope.",
      work_package.status,
      nil,
      nil,
      []
    )
  end

  defp no_delivery_operational_state(%WorkPackage{} = work_package, nil) do
    state(
      "dispatched",
      "Dispatched",
      "warning",
      "WorkPackage projection is unavailable.",
      work_package.status,
      nil,
      nil,
      []
    )
  end

  defp no_delivery_operational_state(%WorkPackage{} = work_package, work_package_summary) when is_map(work_package_summary) do
    {key, label, tone, reason, codes} = no_delivery_work_package_state(work_package_summary)
    state(key, label, tone, reason, work_package.status, nil, work_package_summary, codes)
  end

  defp no_delivery_work_package_state(work_package) do
    cond do
      pr_merged?(work_package.pr) ->
        {
          "needs_closeout",
          "Needs Closeout",
          "warning",
          "Merged PR needs delivery closeout.",
          ["pr_merged_without_delivery_outcome"]
        }

      Lifecycle.ended?(work_package.raw_status) ->
        {
          "needs_closeout",
          "Needs Closeout",
          "warning",
          "Terminal package needs delivery closeout.",
          ["terminal_package_without_delivery_outcome"]
        }

      get_in(work_package, [:pr_signal, :status]) == "closed" ->
        {label, tone, reason} = Map.fetch!(@attention_details, "pr_closed")
        {"pr_closed", label, tone, reason, ["pr_closed"]}

      true ->
        active_work_package_state(work_package)
    end
  end

  defp active_work_package_state(work_package) do
    cond do
      active_blocker?(work_package) ->
        {"blocked", "Blocked", "critical", "Active blocker.", ["active_blocker"]}

      active_runtime?(work_package) ->
        {"active", "Active", "info", "Worker activity is current.", ["active_runtime"]}

      true ->
        status_work_package_state(work_package)
    end
  end

  defp status_work_package_state(%{raw_status: raw_status, merge_required: true}) when raw_status in @ready_statuses do
    {"merge_ready", "Ready", "success", "Ready for merge.", []}
  end

  defp status_work_package_state(%{raw_status: raw_status}) when raw_status in @ready_statuses do
    {"ready_to_finish", "Ready To Finish", "success", "Ready to finish with closeout evidence.", []}
  end

  defp status_work_package_state(%{
         id: work_package_id,
         raw_status: "dispatched",
         dependency_signal: %{unmet_work_package_ids: [_ | _] = prerequisite_ids}
       }) do
    {
      "dependency_blocked",
      "Dependency Blocked",
      "warning",
      "WorkPackage #{work_package_id} is waiting for prerequisites: #{Enum.join(prerequisite_ids, ", ")}.",
      ["unmet_dependencies"]
    }
  end

  defp status_work_package_state(%{raw_status: "dispatched"}) do
    {"dispatched", "Dispatched", "neutral", "Dispatched; waiting for its worker.", []}
  end

  defp status_work_package_state(work_package) do
    key = work_package.raw_status || "unknown"
    {key, status_label(key), "neutral", "Package status: #{key}.", []}
  end

  defp terminal_delivery_attention_codes(%WorkPackageDelivery{}, :hidden), do: []

  defp terminal_delivery_attention_codes(%WorkPackageDelivery{}, work_package) do
    if active_runtime?(work_package), do: ["work_package_active_after_delivery"], else: []
  end

  defp state(key, label, tone, reason, raw_status, delivery_outcome, work_package, attention_reason_codes) do
    work_package = if is_map(work_package), do: work_package

    %{
      key: key,
      label: label,
      tone: tone,
      reason: reason,
      raw_status: raw_status,
      delivery_outcome: delivery_outcome,
      work_package_status: work_package && work_package.raw_status,
      merge_required: work_package && Map.get(work_package, :merge_required),
      pr_required: work_package && Map.get(work_package, :pr_required),
      attention_reason_codes: attention_reason_codes,
      attention_items: Enum.map(attention_reason_codes, &attention_item/1)
    }
  end

  defp attention_item(code) do
    {label, tone, reason} = Map.get(@attention_details, code, {status_label(code), "warning", "Delivery-board attention code #{code}."})

    %{
      key: code,
      label: label,
      tone: tone,
      reason: reason
    }
  end

  defp active_blocker?(work_package), do: get_in(work_package, [:blocker_state, :active?]) == true

  defp active_runtime?(work_package), do: get_in(work_package, [:runtime_state, :active?]) == true

  defp merge_required?(%WorkPackage{} = work_package) do
    case Templates.for_work_package(work_package) do
      {:ok, policy} ->
        required_gates = Map.get(policy, :required_gates, [])
        "human_merge" in required_gates or "orchestrator_merge" in required_gates

      {:error, _reason} ->
        work_package.kind in @runtime_merge_required_kinds
    end
  end

  defp pr_required?(%WorkPackage{} = work_package) do
    case Templates.for_work_package(work_package) do
      {:ok, policy} -> "human_merge" in Map.get(policy, :required_gates, [])
      {:error, _reason} -> work_package.kind in @runtime_merge_required_kinds
    end
  end

  defp latest_pr_payload(events), do: latest_payload(events, "pr", ["attach_pr", "sync_pr"])

  defp latest_payload(events, type, source_tool) do
    events
    |> Enum.reverse()
    |> Enum.find(&payload_matches?(&1, type, source_tool))
    |> case do
      %ProgressEvent{payload: payload} -> payload || %{}
      nil -> nil
    end
  end

  defp payload_matches?(%ProgressEvent{payload: payload}, type, source_tool) when is_map(payload) do
    map_value(payload, "type") == type and source_tool_matches?(map_value(payload, "source_tool"), source_tool)
  end

  defp payload_matches?(%ProgressEvent{}, _type, _source_tool), do: false
  defp source_tool_matches?(value, expected) when is_list(expected), do: value in expected
  defp source_tool_matches?(value, expected), do: value == expected

  defp pr_merged?(%{} = pr), do: PullRequestProgress.merged?(pr)
  defp pr_merged?(_pr), do: false

  defp state_counts(slices) do
    Enum.frequencies_by(slices, &get_in(&1, [:operational_state, :key]))
  end

  defp visible_work_package_id(nil, _context), do: nil
  defp visible_work_package_id("", _context), do: nil

  defp visible_work_package_id(work_package_id, context) do
    if hidden_work_package?(work_package_id, context) do
      nil
    else
      work_package_id
    end
  end

  defp hidden_work_package?(work_package_id, context) when is_binary(work_package_id) do
    MapSet.member?(Map.fetch!(context, :hidden_work_package_ids), work_package_id)
  end

  defp hidden_work_package?(_work_package_id, _context), do: false

  defp status_label(value) when is_binary(value) do
    value
    |> String.replace("_", " ")
    |> String.split(" ", trim: true)
    |> Enum.map_join(" ", &String.capitalize/1)
  end

  defp status_label(_value), do: "Unknown"

  defp bounded_string(value, limit \\ @bounded_string_limit)

  defp bounded_string(value, limit) when is_binary(value) and is_integer(limit) do
    value
    |> String.trim()
    |> case do
      "" -> nil
      trimmed -> String.slice(trimmed, 0, limit)
    end
  end

  defp bounded_string(_value, _limit), do: nil

  defp boolean_or_bounded_string(value) when is_boolean(value), do: value
  defp boolean_or_bounded_string(value), do: bounded_string(value)

  defp integer_value(value) when is_integer(value), do: value
  defp integer_value(_value), do: nil

  defp first_map_value(map, keys) when is_map(map) and is_list(keys) do
    Enum.find_value(keys, &map_value(map, &1))
  end

  defp reject_nil_values(map) when is_map(map) do
    Map.reject(map, fn {_key, value} -> is_nil(value) end)
  end

  defp non_empty_map(map) when is_map(map) do
    if map_size(map) == 0, do: nil, else: map
  end

  defp map_value(%{} = map, key) when is_binary(key) do
    case Map.fetch(map, key) do
      {:ok, value} -> value
      :error -> atom_map_value(map, key)
    end
  end

  defp map_value(_value, _key), do: nil

  defp atom_map_value(map, key) do
    Map.get(map, String.to_existing_atom(key))
  rescue
    _error in ArgumentError -> nil
  end

  defp filled_string?(value), do: is_binary(value) and String.trim(value) != ""

  defp normalize_exqlite_error(error) do
    message = Exception.message(error)

    if String.contains?(String.downcase(message), "busy") or String.contains?(String.downcase(message), "locked") do
      {:error, :database_busy}
    else
      {:error, {:storage_failed, message}}
    end
  end
end
