defmodule SymphonyElixirWeb.SymppDashboardAPI.LocalOperatorDashboard do
  @moduledoc false

  alias SymphonyElixir.SymphonyPlusPlus.Asks
  alias SymphonyElixir.SymphonyPlusPlus.Cards
  alias SymphonyElixir.SymphonyPlusPlus.Dashboard

  alias SymphonyElixir.SymphonyPlusPlus.Dashboard.{
    ArchivedInputs,
    OperationalProjection,
    Sanitizer,
    WorkRequestCards
  }

  alias SymphonyElixir.SymphonyPlusPlus.DeploymentObservation
  alias SymphonyElixir.SymphonyPlusPlus.OfflineSandbox
  alias SymphonyElixir.SymphonyPlusPlus.OperatorConfig
  alias SymphonyElixir.SymphonyPlusPlus.OperatorSettings.Repository, as: OperatorSettingsRepository
  alias SymphonyElixir.SymphonyPlusPlus.OperatorSettings.Retention
  alias SymphonyElixir.SymphonyPlusPlus.OperatorSettings.Settings, as: OperatorSettings
  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.OperatorReport
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Phase
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository, as: WorkRequestRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  import Ecto.Query, only: [from: 2]

  @local_operator_actor "local-operator"

  @spec operator_dashboard_payload(module()) :: {:ok, map()} | {:error, term()}
  def operator_dashboard_payload(repo) do
    with {:ok, repo_identity_catalog} <- Dashboard.local_operator_repo_identity_catalog(repo) do
      operator_dashboard_payload(repo, repo_identity_catalog)
    end
  end

  @doc false
  @spec operator_dashboard_payload(module(), map()) :: {:ok, map()} | {:error, term()}
  def operator_dashboard_payload(repo, repo_identity_catalog) do
    operator_config = OperatorConfig.load()

    with {:ok, settings} <- OperatorSettingsRepository.get(repo),
         {:ok, active_ids} <- active_work_package_ids(repo),
         {:ok, work_requests} <- WorkRequestRepository.list(repo) do
      context = execution_context(repo, repo_identity_catalog, settings, active_ids, operator_config)
      priority_dashboard_payload(repo, context, work_requests)
    end
  end

  defp priority_dashboard_payload(repo, context, work_requests) do
    priority_dashboard_payload(repo, context, work_requests, %{})
  end

  defp priority_dashboard_payload(repo, context, work_requests, projection_context) do
    ordered_work_requests = WorkRequestCards.ordered_work_requests(work_requests)

    with {:ok, cards} <-
           WorkRequestCards.priority_cards(repo, ordered_work_requests, dashboard_opts(context, projection_context)) do
      {:ok,
       context
       |> base_payload()
       |> Map.merge(%{
         work_requests: %{
           work_requests: Enum.map(cards, &put_work_request_location(put_area_path(&1, context), context, projection_context)),
           total_count: length(cards)
         },
         deferred: %{dashboard_sections: true}
       })}
    end
  end

  @spec operator_dashboard_deferred_payload(module()) :: {:ok, map()} | {:error, term()}
  def operator_dashboard_deferred_payload(repo) do
    operator_config = OperatorConfig.load()

    with {:ok, work_requests} <- WorkRequestRepository.list(repo),
         {:ok, inputs} <- Dashboard.operator_projection_inputs(repo, work_requests),
         {:ok, context} <- operator_execution_context(repo, work_requests, inputs, operator_config),
         {:ok, projection_context} <- operator_projection_context(repo, work_requests, inputs) do
      execution_dashboard_payload(repo, context, work_requests, projection_context)
    end
  end

  defp execution_dashboard_payload(repo, context, work_requests, projection_context) do
    opts = dashboard_opts(context, projection_context)

    board_detail_opts =
      opts
      |> Keyword.put(:work_requests, work_requests)
      |> Keyword.put(:work_packages_by_request, projection_context.work_packages_by_request)

    with {:ok, execution_signals} <-
           Dashboard.operator_work_package_signals(repo, context.active_work_request_work_package_ids, opts),
         {:ok, work_request_details} <-
           operator_work_request_board_details(repo, work_requests, context.repo_identity_catalog, board_detail_opts) do
      {:ok,
       %{
         generated_at: DateTime.utc_now(:microsecond) |> DateTime.to_iso8601(),
         active_blocking_edges: execution_signals.active_blocking_edges,
         work_packages: execution_signals.work_packages,
         work_request_details: operator_board_labels(work_request_details, context, projection_context),
         cards: Cards.list(repo, context.settings_record.card_retention_days),
         deferred: %{dashboard_sections: false}
       }}
    end
  end

  @spec operator_dashboard_surface_payload(module(), String.t()) :: {:ok, map()} | {:error, term()}
  def operator_dashboard_surface_payload(repo, surface) when surface in ["archived"] do
    with {:ok, repo_identity_catalog} <- Dashboard.local_operator_repo_identity_catalog(repo) do
      opts = [repo_identity_catalog: repo_identity_catalog]
      dashboard_surface_payload(repo, surface, opts)
    end
  end

  defp dashboard_surface_payload(repo, "archived", opts) do
    with {:ok, archived_work_requests} <- Dashboard.archived_work_requests(repo, opts) do
      {:ok, %{generated_at: timestamp(DateTime.utc_now(:microsecond)), archived_work_requests: archived_work_requests}}
    end
  end

  @spec operator_dashboard_hydrated_payload(module()) :: {:ok, map()} | {:error, term()}
  def operator_dashboard_hydrated_payload(repo) do
    operator_config = OperatorConfig.load()

    case repo.transaction(fn -> hydrated_dashboard_payload(repo, operator_config) end) do
      {:ok, {:ok, payload}} -> {:ok, DeploymentObservation.enrich(payload, operator_config, async: true)}
      {:ok, result} -> result
      {:error, reason} -> {:error, reason}
    end
  end

  defp hydrated_dashboard_payload(repo, operator_config) do
    with {:ok, work_requests, inputs} <- Dashboard.live_projection_inputs(repo),
         {:ok, context} <- operator_execution_context(repo, work_requests, inputs, operator_config),
         {:ok, projection_context} <- operator_projection_context(repo, work_requests, inputs),
         {:ok, base} <- priority_dashboard_payload(repo, context, work_requests, projection_context),
         {:ok, active} <- execution_dashboard_payload(repo, context, work_requests, projection_context) do
      {:ok, Map.merge(base, active) |> Map.put(:runtime, %{offline: OfflineSandbox.enabled?()})}
    end
  end

  @spec herdr_dashboard_payload(module()) :: {:ok, map()} | {:error, term()}
  def herdr_dashboard_payload(repo) do
    operator_config = OperatorConfig.load()
    cache_archive? = not repo.in_transaction?()

    case repo.transaction(fn -> native_dashboard_payload(repo, operator_config, cache_archive?) end) do
      {:ok, {:ok, payload}} -> {:ok, payload |> DeploymentObservation.enrich(operator_config, async: true) |> native_projection()}
      {:ok, result} -> result
      {:error, reason} -> {:error, reason}
    end
  end

  defp native_dashboard_payload(repo, operator_config, cache_archive?) do
    with {:ok, live_requests, live_inputs} <- Dashboard.live_projection_inputs(repo),
         {:ok, archive} <- ArchivedInputs.load(repo, cache_archive?),
         work_requests = WorkRequestCards.ordered_work_requests(live_requests ++ archive.work_requests),
         {:ok, context} <- operator_execution_context(repo, work_requests, live_inputs, operator_config),
         inputs = merge_archived_inputs(live_inputs, archive.projection_inputs),
         {:ok, projection_context} <- operator_projection_context(repo, work_requests, inputs),
         opts = dashboard_opts(context, projection_context),
         opts =
           Keyword.merge(opts,
             work_requests: work_requests,
             work_packages_by_request: projection_context.work_packages_by_request
           ),
         {:ok, details} <-
           operator_work_request_board_details(repo, work_requests, context.repo_identity_catalog, opts) do
      details = details |> operator_board_labels(context, projection_context) |> Enum.map(&native_attention_detail/1)

      {:ok,
       %{
         generated_at: timestamp(DateTime.utc_now(:microsecond)),
         work_request_details: details,
         cards: Cards.list(repo, context.settings_record.card_retention_days)
       }
       |> Map.put(:runtime, %{offline: OfflineSandbox.enabled?(), repos_root: SymphonyElixir.Config.factory_repos_root()})}
    end
  end

  defp merge_archived_inputs(live, archive) do
    Map.merge(live, archive, fn
      :package_records, live, archive -> Map.merge(live, archive, fn _kind, rows, archived_rows -> Map.merge(rows, archived_rows) end)
      _kind, live, archive -> Map.merge(live, archive)
    end)
  end

  defp native_attention_detail(detail) do
    detail
    |> Map.put(:asks, native_asks(detail))
    |> Map.put(:decisions_to_review, native_decisions_to_review(detail))
  end

  # Keep this projection aligned with parseBoard/buildJob/buildPackage in Herdr's model.js.
  # The web inspector continues to receive the complete detail projection.
  defp native_projection(payload) do
    Map.update!(payload, :work_request_details, &Enum.map(&1, fn detail -> native_detail(detail) end))
  end

  defp native_detail(detail) do
    detail
    |> Map.take([:work_request, :work_packages, :product_tree, :asks, :decisions_to_review])
    |> Map.update!(
      :work_request,
      &Map.take(&1, [
        :id,
        :title,
        :phase,
        :repo,
        :repo_display,
        :repo_remote,
        :area_path,
        :base_branch,
        :default_branch,
        :inserted_at,
        :completed_at,
        :archived_at,
        :operator_report,
        :blockers,
        :worked_on,
        :owner_status,
        :dispatched_by,
        :deployments
      ])
    )
    |> Map.update!(:work_packages, fn packages -> Enum.map(packages, &native_package/1) end)
    |> Map.update!(:product_tree, &native_product_tree/1)
  end

  @native_review_fields ~w(type mode status round provider_status next_action step current total steps
                           observation_state observed_at started_at round_started_at round_history)

  # The board includes archived packages too. Send the signals the panel draws
  # and leave supporting evidence on the per-request detail route.
  defp native_package(package) do
    package
    |> Map.take([
      :id,
      :title,
      :repo,
      :repo_display,
      :sequence,
      :group,
      :status,
      :dispatched_at,
      :inserted_at,
      :dispatched_by,
      :repo_signal,
      :blockers,
      :session_location,
      :observation_stale,
      :progress
    ])
    |> Map.merge(%{
      operational_state: Map.take(package.operational_state, [:key]),
      delivery: native_fields(package[:delivery], ~w(outcome legacy_status recorded_at)),
      board_state: native_fields(package[:board_state], ~w(entered_at)),
      worker_terminal: native_fields(package.worker_terminal, ~w(address state status)),
      dependency_signal: native_fields(package[:dependency_signal], ~w(unmet_work_package_ids)),
      activity_signal: native_fields(package[:activity_signal], ~w(observation_state waiting_reason next_actor)),
      pr_signal: native_pr(package[:pr_signal]),
      review_signal: native_fields(package[:review_signal], @native_review_fields)
    })
    |> Map.reject(fn {_key, value} -> is_nil(value) end)
  end

  defp native_pr(nil), do: nil

  defp native_pr(pr) do
    pr
    |> Map.take(~w(status number url repository checks))
    |> Map.update("checks", nil, &native_fields(&1, ~w(status changed_at)))
  end

  # Delivery signals have already passed through Sanitizer.redacted_json/1.
  defp native_fields(nil, _fields), do: nil
  defp native_fields(signal, fields), do: Map.take(signal, fields)

  @doc false
  @spec native_asks(map()) :: [map()]
  def native_asks(detail) do
    for ask <- detail.asks, ask.state == "open", is_binary(ask.question) and String.trim(ask.question) != "" do
      %{
        id: ask.id,
        kind: "ask",
        text: ask.question,
        work_package_id: ask.work_package_id,
        decision_prompt: ask.decision_prompt,
        asked_by: ask.asked_by,
        asked_at: ask.asked_at,
        answer_route: "/api/v1/sympp/herdr/asks/#{URI.encode_www_form(ask.id)}/answer"
      }
    end
  end

  @doc false
  @spec native_decisions_to_review(map()) :: [map()]
  def native_decisions_to_review(detail) do
    for decision <- detail.decisions_to_review do
      base = "/api/v1/sympp/herdr/decisions/#{URI.encode_www_form(decision.id)}"
      Map.merge(decision, native_decision_routes(decision.next_action, base))
    end
  end

  defp native_decision_routes("ack or feedback", base), do: %{ack_route: base <> "/ack", feedback_route: base <> "/feedback"}
  defp native_decision_routes("dismiss", base), do: %{dismiss_route: base <> "/dismiss"}
  defp native_decision_routes(_wait, _base), do: %{}

  defp native_product_tree(tree) do
    edges = Enum.map(tree.execution_graph.effective_edges, &Map.take(&1, [:prerequisite_work_package_id, :dependent_work_package_id]))
    %{execution_graph: %{effective_edges: edges}}
  end

  defp put_area_path(work_request, context) do
    Map.put(work_request, :area_path, OperatorConfig.area_path(context.operator_config, work_request))
  end

  defp operator_board_labels(details, context, projection_context) do
    Enum.map(details, fn detail ->
      work_packages =
        Enum.map(detail.work_packages, &put_session_location(&1, context.operator_config, projection_context))

      work_request =
        detail.work_request
        |> put_area_path(context)
        |> put_work_request_location(context, projection_context)

      %{detail | work_request: work_request, work_packages: work_packages}
    end)
  end

  defp put_session_location(work_package, operator_config, projection_context) do
    session = get_in(projection_context, [:work_package_contexts, work_package.id, :current_worker_session])

    case OperatorConfig.session_location(operator_config, session) do
      nil -> work_package
      location -> Map.put(work_package, :session_location, location)
    end
  end

  # Which Herdr terminal works on the WorkRequest, with live / unknown /
  # finished liveness.
  defp put_work_request_location(work_request, _context, projection_context) do
    case get_in(projection_context, [:worked_on, work_request.id]) do
      nil -> work_request
      owner -> Map.put(work_request, :worked_on, owner)
    end
  end

  defp operator_projection_context(repo, work_requests, inputs) do
    with {:ok, projection} <- Dashboard.operator_projection_context(repo, work_requests, inputs) do
      {:ok, Map.put(projection, :worked_on, Ownership.owners(repo, Enum.map(work_requests, & &1.id)))}
    end
  end

  defp operator_execution_context(repo, work_requests, inputs, operator_config) do
    with {:ok, settings} <- OperatorSettingsRepository.get(repo),
         {:ok, repo_identity_catalog} <- Dashboard.local_operator_repo_identity_catalog(repo, work_requests) do
      active_ids =
        inputs.work_packages_by_request
        |> Map.values()
        |> Enum.flat_map(fn packages -> Enum.map(packages, & &1.id) end)
        |> Enum.sort()

      {:ok, execution_context(repo, repo_identity_catalog, settings, active_ids, operator_config)}
    end
  end

  defp execution_context(repo, repo_identity_catalog, settings, active_ids, operator_config) do
    %{
      repo: repo,
      repo_identity_catalog: repo_identity_catalog,
      settings_record: settings,
      settings: operator_settings_payload(settings),
      active_work_request_work_package_ids: active_ids,
      operator_config: operator_config
    }
  end

  defp dashboard_opts(context, projection_context) do
    projection_opts =
      case projection_context do
        %{
          work_packages: work_packages,
          work_package_contexts: work_package_contexts,
          product_trees_by_request: product_trees_by_request,
          phase_deliveries: phase_deliveries,
          deliveries_by_slice_id: deliveries_by_slice_id,
          lineage: lineage
        } ->
          [
            work_packages: work_packages,
            work_package_contexts: work_package_contexts,
            product_trees_by_request: product_trees_by_request,
            phase_deliveries: phase_deliveries,
            deliveries_by_slice_id: deliveries_by_slice_id,
            lineage: lineage
          ]

        _other ->
          []
      end

    [repo_identity_catalog: context.repo_identity_catalog] ++ projection_opts
  end

  defp base_payload(context) do
    %{
      generated_at: DateTime.utc_now(:microsecond) |> DateTime.to_iso8601(),
      ledger: %{database: dashboard_ledger_database(context.repo)},
      settings: context.settings,
      linked_work_package_ids: context.active_work_request_work_package_ids
    }
  end

  defp active_work_package_ids(repo) do
    {:ok,
     repo.all(
       from(work_package in WorkPackage,
         join: work_request in WorkRequest,
         on: work_request.id == work_package.work_request_id,
         where: is_nil(work_request.archived_at),
         order_by: [asc: work_package.id],
         select: work_package.id
       )
     )}
  rescue
    error in Exqlite.Error -> normalize_exqlite_error(error)
  end

  @spec operator_work_request_detail_payload(module(), String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def operator_work_request_detail_payload(repo, work_request_id, opts \\ []) when is_binary(work_request_id) do
    with {:ok, work_request} <- WorkRequestRepository.get(repo, work_request_id),
         {:ok, phase} <- Phase.load_one(repo, work_request),
         {:ok, decisions} <- WorkRequestRepository.list_decisions(repo, work_request_id),
         {:ok, selected_work_package} <- operator_selected_work_package(repo, work_request_id, opts) do
      newest_decisions = Enum.reverse(decisions)
      visible_decisions = if Keyword.get(opts, :all_decisions?, false), do: newest_decisions, else: Enum.take(newest_decisions, 3)
      asks = Map.get(Asks.by_work_request(repo, [work_request_id]), work_request_id, [])

      payload =
        %{
          work_request: operator_work_request_enrichment(work_request, phase),
          asks: Enum.map(asks, &Dashboard.ask/1),
          decision_logs: Enum.map(visible_decisions, &Dashboard.decision_log_entry/1),
          summary: %{
            open_ask_count: Enum.count(asks, &(&1.state == "open")),
            decision_count: length(decisions)
          }
        }

      {:ok,
       if selected_work_package do
         Map.put(
           payload,
           :work_packages,
           Dashboard.work_package_payloads([selected_work_package], %{}, false, delivery_board: nil)
         )
       else
         payload
       end}
    end
  end

  @spec herdr_work_request_detail_payload(module(), String.t()) :: {:ok, map()} | {:error, term()}
  def herdr_work_request_detail_payload(repo, work_request_id) when is_binary(work_request_id) do
    with {:ok, payload} <- operator_work_request_detail_payload(repo, work_request_id, all_decisions?: true),
         {:ok, [board_detail]} <- operator_work_request_board_details(repo, [%{id: work_request_id}], nil),
         {:ok, work_packages} <- WorkRequestRepository.list_work_packages(repo, work_request_id),
         {:ok, contexts} <- Dashboard.work_package_work_package_contexts(repo, work_packages) do
      graph = get_in(board_detail, [:product_tree, :execution_graph])

      {:ok,
       payload
       |> Map.put(:work_packages, board_detail.work_packages)
       |> Map.put(:product_tree, board_detail.product_tree)
       |> Map.put(:execution_graph, graph)
       |> Map.put(:attention_keys, herdr_attention_keys(board_detail))
       |> Map.put(:worker_sessions, herdr_worker_sessions(work_packages, contexts))}
    end
  end

  # A package needing attention marks itself and every group on its path, so
  # the inspector opens the groups that lead to it. A group's id is its path.
  defp herdr_attention_keys(board_detail) do
    board_detail.work_packages
    |> Enum.filter(&((get_in(&1, [:operational_state, :attention_items]) || []) != []))
    |> Enum.flat_map(fn package -> ["work_package:#{package.id}" | Enum.map(group_path_prefixes(package[:group]), &"group:#{&1}")] end)
    |> Enum.uniq()
    |> Enum.sort()
  end

  defp group_path_prefixes(path) do
    path
    |> WorkPackage.group_segments()
    |> Enum.scan(&"#{&2} / #{&1}")
  end

  defp herdr_worker_sessions(work_packages, contexts) do
    work_packages
    |> Enum.flat_map(fn work_package ->
      contexts
      |> Map.get(work_package.id, %{})
      |> Map.get(:agent_runs, [])
      |> OperationalProjection.latest_active_agent_run()
      |> case do
        %{session_id: session_id} when is_binary(session_id) and session_id != "" ->
          [%{work_package_id: work_package.id, agent_session_id: session_id}]

        _run ->
          []
      end
    end)
  end

  defp operator_selected_work_package(repo, work_request_id, opts) do
    case Keyword.get(opts, :work_package_id) do
      nil -> {:ok, nil}
      work_package_id -> WorkRequestRepository.get_work_package(repo, work_request_id, work_package_id)
    end
  end

  defp operator_work_request_enrichment(%WorkRequest{} = work_request, phase) do
    %{
      id: work_request.id,
      title: Sanitizer.redacted_text(work_request.title),
      repo: work_request.repo,
      base_branch: work_request.base_branch,
      work_type: work_request.work_type,
      human_description: Sanitizer.redacted_text(work_request.human_description),
      constraints: Sanitizer.redacted_json(work_request.constraints || %{}),
      desired_dispatch_shape: work_request.desired_dispatch_shape,
      blockers: OperatorReport.blockers(work_request.report),
      creator: %{
        kind: work_request.creator_kind,
        name: Sanitizer.redacted_text(work_request.creator_name),
        via: work_request.created_via
      },
      phase: phase.phase,
      owner_status: WorkRequest.owner_status(work_request, phase.phase),
      completed_at: timestamp(phase.completed_at),
      operator_completed_at: timestamp(work_request.operator_completed_at),
      archived_at: timestamp(work_request.archived_at),
      archive_reason: work_request.archive_reason,
      inserted_at: timestamp(work_request.inserted_at),
      updated_at: timestamp(work_request.updated_at)
    }
    |> Dashboard.put_attribution(:dispatched_by, work_request.dispatched_by)
  end

  @spec operator_work_request_board_details(module(), [map()], term()) :: {:ok, [map()]} | {:error, term()}
  def operator_work_request_board_details(repo, work_request_cards, repo_identity_catalog)
      when is_list(work_request_cards) do
    operator_work_request_board_details(repo, work_request_cards, repo_identity_catalog, [])
  end

  @spec operator_work_request_board_details(module(), [map()], term(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def operator_work_request_board_details(repo, work_request_cards, repo_identity_catalog, opts)
      when is_list(work_request_cards) and is_list(opts) do
    work_request_ids =
      work_request_cards
      |> Enum.map(&Map.get(&1, :id))
      |> Enum.reject(&is_nil/1)

    Dashboard.work_request_board_details(repo, work_request_ids, Keyword.put(opts, :repo_identity_catalog, repo_identity_catalog))
  end

  @spec work_request_attrs(map()) :: map()
  def work_request_attrs(params) do
    %{
      "title" => text_param(params, "title"),
      "repo" => text_param(params, "repo"),
      "base_branch" => text_param(params, "base_branch"),
      "work_type" => text_param(params, "work_type", "feature"),
      "human_description" => text_param(params, "human_description"),
      "desired_dispatch_shape" => WorkRequest.dispatch_shape(text_param(params, "desired_dispatch_shape")),
      "creator_kind" => text_param(params, "creator_kind", "human"),
      "creator_name" => text_param(params, "creator_name", @local_operator_actor),
      "created_via" => text_param(params, "created_via", "cockpit"),
      "constraints" => constraints_param(params)
    }
  end

  @spec operator_settings_attrs(map()) :: map()
  def operator_settings_attrs(params) do
    %{}
    |> put_settings_param(params, "work_request_archive_after_days")
    |> put_settings_param(params, "work_request_never_started_archive_after_days")
    |> put_settings_param(params, "card_retention_days")
    |> put_settings_param(params, "open_dashboard_on_boot")
  end

  defp put_settings_param(attrs, params, key) do
    case Map.fetch(params, key) do
      {:ok, value} -> Map.put(attrs, key, value)
      :error -> put_atom_settings_param(attrs, params, key)
    end
  end

  defp put_atom_settings_param(attrs, params, key) do
    atom_key = String.to_existing_atom(key)

    case Map.fetch(params, atom_key) do
      {:ok, value} -> Map.put(attrs, key, value)
      :error -> attrs
    end
  end

  @spec operator_settings_payload(OperatorSettings.t()) :: map()
  def operator_settings_payload(%OperatorSettings{} = settings) do
    %{
      work_request_archive_after_days: settings.work_request_archive_after_days,
      work_request_never_started_archive_after_days: settings.work_request_never_started_archive_after_days,
      card_retention_days: settings.card_retention_days,
      open_dashboard_on_boot: settings.open_dashboard_on_boot,
      hidden_work_package_ids: Enum.uniq(settings.hidden_work_package_ids)
    }
  end

  @spec run_operator_retention(module(), OperatorSettings.t(), keyword()) :: :ok | {:error, term()}
  def run_operator_retention(repo, %OperatorSettings{} = settings, opts \\ []) do
    Retention.run(repo, settings, opts)
  end

  @doc "The WorkRequest after an operator complete, archive or restore."
  @spec work_request_mutation_payload(module(), WorkRequest.t()) :: {:ok, map()} | {:error, term()}
  def work_request_mutation_payload(repo, %WorkRequest{} = work_request) do
    with {:ok, phase} <- Phase.load_one(repo, work_request) do
      {:ok,
       %{
         id: work_request.id,
         phase: phase.phase,
         completed_at: timestamp(phase.completed_at),
         operator_completed_at: timestamp(work_request.operator_completed_at),
         archived_at: timestamp(work_request.archived_at),
         archive_reason: work_request.archive_reason
       }}
    end
  end

  defp dashboard_ledger_database(repo) do
    Repo.operator_database_path(repo)
  end

  defp timestamp(%DateTime{} = timestamp), do: DateTime.to_iso8601(timestamp)
  defp timestamp(nil), do: nil

  defp constraints_param(%{"constraints" => constraints}) when is_map(constraints), do: constraints
  defp constraints_param(%{constraints: constraints}) when is_map(constraints), do: constraints

  defp constraints_param(params) do
    params
    |> Map.take(["allowed_paths", "forbidden_paths", "stop_conditions", "compatibility_stance", "validation_expectations", "dependencies_notes"])
    |> Enum.reject(fn {_key, value} -> blank_param?(value) end)
    |> Map.new(fn {key, value} -> {key, normalize_constraint_value(value)} end)
  end

  defp normalize_constraint_value(value) when is_list(value), do: value |> Enum.map(&text_value/1) |> Enum.reject(&(&1 == ""))
  defp normalize_constraint_value(value) when is_binary(value), do: newline_list(value)
  defp normalize_constraint_value(value), do: value

  defp newline_list(value) do
    value
    |> String.split(["\r\n", "\n"], trim: true)
    |> Enum.map(&String.trim/1)
    |> Enum.reject(&(&1 == ""))
  end

  defp text_param(params, key, default \\ nil) do
    case Map.get(params, key) || Map.get(params, String.to_atom(key)) do
      value when is_binary(value) ->
        value = String.trim(value)
        if value == "", do: default, else: value

      nil ->
        default

      value ->
        to_string(value)
    end
  end

  defp text_value(value) when is_binary(value), do: String.trim(value)
  defp text_value(nil), do: ""
  defp text_value(value), do: to_string(value)

  defp blank_param?(value) when is_binary(value), do: String.trim(value) == ""
  defp blank_param?(value) when is_list(value), do: value |> Enum.map(&text_value/1) |> Enum.all?(&(&1 == ""))
  defp blank_param?(nil), do: true
  defp blank_param?(_value), do: false

  defp normalize_exqlite_error(error) do
    message = Exception.message(error)

    if message |> String.downcase() |> busy_message?() do
      {:error, :database_busy}
    else
      {:error, {:storage_failed, message}}
    end
  end

  defp busy_message?(message) do
    String.contains?(message, "busy") or String.contains?(message, "locked")
  end
end
