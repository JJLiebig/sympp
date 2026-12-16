defmodule SymphonyElixir.SymphonyPlusPlus.MCP.OrchestratorWorkRequestTools do
  @moduledoc false

  import SymphonyElixir.SymphonyPlusPlus.MCP.ToolArguments,
    only: [
      optional_positive_integer_argument: 2,
      optional_string_argument: 2,
      required_argument: 2
    ]

  import SymphonyElixir.SymphonyPlusPlus.MCP.Payloads, only: [json_safe_payload: 1]

  alias SymphonyElixir.SymphonyPlusPlus.AgentFormat.WorkerContext
  alias SymphonyElixir.SymphonyPlusPlus.BranchPattern

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{
    Config,
    ErrorDetails,
    ToolResult,
    WorkPackageLaunch,
    WorkRequestPayloads,
    WorkRequestRead,
    WorkRequestScope
  }

  alias SymphonyElixir.SymphonyPlusPlus.HerdrCore
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDispatch
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Move
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Phase
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @tools [
    "list_work_requests",
    "read_work_request",
    "move_work_request",
    "dispatch_work_package"
  ]
  @default_list_limit 20
  @max_list_limit 200

  @spec tools() :: [String.t()]
  def tools, do: @tools

  @spec call(String.t(), Config.t(), Terminal.t() | nil, map(), keyword()) ::
          {:ok, term()} | {:error, integer(), String.t(), map()}
  def call(name, %Config{} = config, terminal, arguments, opts \\ []) when name in @tools do
    call_tool(name, config, terminal, arguments, opts)
  end

  defp call_tool("list_work_requests", config, _terminal, arguments, _opts) do
    with {:ok, phase} <- optional_work_request_phase(arguments),
         {:ok, repo_filter} <- optional_string_argument(arguments, "repo"),
         {:ok, pagination} <- list_pagination(arguments),
         filters = Map.reject(%{"phase" => phase, "repo" => repo_filter}, fn {_key, value} -> is_nil(value) end),
         {:ok, work_requests, next_cursor} <- local_work_request_page(config.repo, filters, pagination),
         {:ok, cards} <- WorkRequestPayloads.work_request_cards(config.repo, work_requests) do
      payload = work_request_list_payload(cards, filters, pagination.limit, next_cursor)
      {:ok, ToolResult.read_tool_result(payload, WorkerContext.encode_tool_payload(payload))}
    else
      {:tool_error, reason} -> {:error, -32_602, "Invalid params", %{"tool" => "list_work_requests", "reason" => reason}}
      {:error, reason} -> orchestrator_error(reason, "list_work_requests")
    end
  end

  defp call_tool("read_work_request", config, terminal, arguments, _opts) do
    case WorkRequestRead.call(config.repo, arguments, terminal) do
      {:ok, result} -> {:ok, result}
      {:tool_error, reason} -> {:error, -32_602, "Invalid params", %{"tool" => "read_work_request", "reason" => reason}}
      {:error, :not_found} -> not_found_error("read_work_request")
      {:error, reason} -> orchestrator_error(reason, "read_work_request")
    end
  end

  defp call_tool("move_work_request" = tool, config, terminal, arguments, _opts) do
    with {:ok, id} <- required_argument(arguments, "work_request_id"),
         {:ok, destination} <- required_argument(arguments, "repo"),
         {:ok, base_branch} <- optional_string_argument(arguments, "base_branch"),
         {:ok, rationale} <- required_argument(arguments, "rationale"),
         {:ok, result} <- Move.run(config.repo, id, %{repo: destination, base_branch: base_branch, rationale: rationale}, terminal) do
      {:ok, ToolResult.agent_tool_result(Redactor.redact_output(result))}
    else
      {:tool_error, reason} ->
        invalid_params_error(tool, reason)

      {:error, :not_found} ->
        not_found_error(tool)

      {:error, {:review_in_progress, _} = reason} ->
        ErrorDetails.review_conflict(tool, reason)

      {:error, :invalid_repo_remote} ->
        invalid_params_error(tool, "invalid_repo")

      {:error, {:attached_pull_requests, packages}} ->
        {:error, -32_009, "Move blocked",
         %{
           "tool" => tool,
           "reason" => "attached_pull_requests",
           "message" => "These packages have pull requests that cannot follow the move.",
           "next_action" => "Reconcile merged PRs or close the source PRs and end or supersede their packages. Then retry the move.",
           "packages" => packages
         }}

      {:error, :ambiguous_source_repository} ->
        {:error, -32_009, "Move blocked",
         %{
           "tool" => tool,
           "reason" => "ambiguous_source_repository",
           "message" => "The recorded checkout and pull requests do not establish the previous repository.",
           "next_action" => "Resolve conflicting source PRs or point the recorded checkout back to its original repository, then retry."
         }}

      {:error, :work_request_owner_changed} ->
        {:error, -32_003, "Forbidden",
         %{
           "tool" => tool,
           "reason" => "work_request_owner_changed",
           "message" => "Ownership changed while the move was running.",
           "next_action" => "Ask the current owner or a chief to move the WorkRequest."
         }}

      {:error, :work_request_scope_changed} ->
        {:error, -32_009, "Move blocked",
         %{
           "tool" => tool,
           "reason" => "work_request_scope_changed",
           "message" => "Repository scope changed while this call was running.",
           "next_action" => "Read the WorkRequest and retry if needed."
         }}

      {:error, reason} ->
        orchestrator_error(reason, tool)
    end
  end

  # Dispatch is the whole hand-off: the ledger dispatch (or its replay) commits
  # first, then the worktree, the assignment file and the launch line. When the
  # hand-off fails the package stays dispatched, and the response carries the
  # error and its next action instead of a launch line; dispatching again
  # retries the hand-off.
  defp call_tool("dispatch_work_package", config, terminal, arguments, _opts) do
    with {:ok, work_request_id} <- required_argument(arguments, "work_request_id"),
         {:ok, work_package_id} <- required_argument(arguments, "work_package_id"),
         {:ok, review_mode} <- optional_enum_argument(arguments, "review_mode", WorkPackage.review_modes(), nil),
         {:ok, agent} <- optional_enum_argument(arguments, "agent", WorkPackageLaunch.agents(), "codex"),
         {:ok, machine} <- optional_string_argument(arguments, "machine"),
         {:ok, target_repo_root} <- optional_string_argument(arguments, "target_repo_root"),
         {:ok, work_request, _work_package} <- WorkRequestScope.work_package_scope(config.repo, work_request_id, work_package_id),
         {:ok, review_mode} <- effective_review_mode(review_mode, work_request),
         {:ok, dispatch} <-
           WorkPackageDispatch.dispatch(config.repo, work_request_id, work_package_id,
             review_mode: review_mode,
             launch_machine: machine || HerdrCore.machine_name(),
             dispatched_by: Terminal.attribution(terminal)
           ) do
      payload =
        case WorkPackageLaunch.hand_off(config, terminal, dispatch.work_package, agent, target_repo_root) do
          {:ok, launch} -> launched_payload(dispatch, launch, agent)
          error -> hand_off_failed_payload(dispatch, error)
        end

      # Text consumers need the whole launch line, which the summary profile would cut.
      encode = fn -> WorkerContext.encode_tool_payload(payload) end
      {:ok, ToolResult.with_text_profile(:full, fn -> ToolResult.agent_tool_result(payload, encode) end)}
    else
      {:tool_error, reason} -> invalid_params_error("dispatch_work_package", reason)
      {:error, :not_found} -> not_found_error("dispatch_work_package")
      {:error, reason} -> dispatch_work_package_error(reason)
    end
  end

  defp launched_payload(%{work_package: work_package} = dispatch, launch, agent) do
    dispatch
    |> dispatched_payload()
    |> Map.merge(%{
      "worktree" => %{
        "machine" => work_package.launch_machine,
        "path" => launch.worktree.worktree_path,
        "branch" => launch.worktree.branch,
        "base_branch" => launch.worktree.base_branch
      },
      "assignment_file" => launch.assignment_file,
      "launch_line" => launch.launch_line,
      "next_action" => launch_next_action(agent, dispatch.replay?) <> " Run local launch lines on #{work_package.launch_machine}; --on requires a registered Herdr route from the command host."
    })
  end

  defp hand_off_failed_payload(dispatch, {:error, reason}) when reason in [:stale_dispatch, {:worktree_record_failed, :stale_dispatch}] do
    dispatched_payload(dispatch)
    |> Map.merge(%{"error" => %{"reason" => "stale_dispatch"}, "next_action" => "read_work_request"})
  end

  defp hand_off_failed_payload(%{work_package: work_package} = dispatch, error) do
    {:error, _code, _message, data} =
      case error do
        {:tool_error, reason, details} ->
          {:error, -32_602, "Invalid params", Map.put(details, "reason", reason)}

        {:tool_error, reason} ->
          invalid_params_error("dispatch_work_package", reason)

        {:error, {:worktree_progress_failed, reason}} ->
          {:error, code, message, data} = orchestrator_error(reason, "dispatch_work_package")
          {:error, code, message, Map.put(data, "stage", "worktree_progress")}

        {:error, reason} ->
          orchestrator_error(reason, "dispatch_work_package")
      end

    dispatch
    |> dispatched_payload()
    |> Map.merge(%{
      "error" => Map.delete(data, "tool"),
      "next_action" =>
        "Fix the error, then call dispatch_work_package again with review_mode #{work_package.review_mode}. Keep the same arguments, including any machine override, to reuse this dispatch."
    })
  end

  defp dispatched_payload(%{work_package: work_package, replay?: replay?}) do
    %{
      "work_package" => %{
        "id" => work_package.id,
        "status" => work_package.status,
        "review_mode" => work_package.review_mode,
        "review_id" => work_package.review_id
      },
      "replay" => replay?
    }
  end

  defp launch_next_action(agent, true),
    do: "If a worker already holds this package, message it to re-read assignment_file; do not launch another. Otherwise: " <> launch_next_action(agent, false)

  defp launch_next_action("claude", false),
    do: "Run launch_line, then read the worker's screen: approve Claude's trust prompt for this worktree only."

  defp launch_next_action(_agent, false), do: "Run launch_line."

  defp dispatch_work_package_error({:review_in_progress, _} = reason), do: ErrorDetails.review_conflict("dispatch_work_package", reason)

  defp dispatch_work_package_error(:review_in_progress) do
    {:error, -32_009, "Keep the current review",
     %{
       "tool" => "dispatch_work_package",
       "reason" => "review_in_progress",
       "next_action" => "Reuse the current review mode and machine. Check the live review and resolve any pause before upgrading with --restart-mode."
     }}
  end

  defp dispatch_work_package_error({:invalid_work_package_status, status} = reason) do
    {:error, -32_009, WorkPackageDispatch.error_message(reason),
     %{"tool" => "dispatch_work_package", "reason" => "invalid_work_package_status", "state" => status, "next_action" => dispatch_next_action(status)}}
  end

  defp dispatch_work_package_error({:execution_graph_cycle, cycles}) do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => "dispatch_work_package",
       "reason" => "execution_graph_cycle",
       "cycles" => cycles
     }}
  end

  defp dispatch_work_package_error({:unmet_work_package_dependencies, work_package_id, prerequisite_ids, waiting_for} = reason) do
    {:error, -32_009, WorkPackageDispatch.error_message(reason),
     %{
       "tool" => "dispatch_work_package",
       "reason" => "unmet_work_package_dependencies",
       "state" => "planned",
       "work_package_id" => work_package_id,
       "prerequisite_work_package_ids" => prerequisite_ids,
       "next_action" => WorkPackageDispatch.waiting_next_action(waiting_for)
     }}
  end

  defp dispatch_work_package_error({:unsupported_branch_pattern, branch_pattern, reason}) do
    invalid_params_error("dispatch_work_package", {:branch_pattern, branch_pattern, reason})
  end

  defp dispatch_work_package_error(:database_busy) do
    {:error, -32_000, "Ledger busy",
     %{
       "tool" => "dispatch_work_package",
       "reason" => "database_busy",
       "remediation" => "Another ledger writer prevented dispatch. Read the WorkPackage status before dispatching again."
     }}
  end

  defp dispatch_work_package_error(reason), do: orchestrator_error(reason, "dispatch_work_package")

  defp dispatch_next_action("ended"), do: "The package has ended; nothing to dispatch."
  defp dispatch_next_action(_status), do: "Read the WorkPackage before dispatching again."

  # An explicit mode wins; otherwise the WorkRequest's default applies.
  defp effective_review_mode(nil, %WorkRequest{default_review_mode: nil}), do: {:tool_error, "missing_review_mode"}
  defp effective_review_mode(nil, %WorkRequest{default_review_mode: mode}), do: {:ok, mode}
  defp effective_review_mode(mode, %WorkRequest{}), do: {:ok, mode}

  defp optional_enum_argument(arguments, key, allowed, default) do
    case Map.fetch(arguments, key) do
      missing when missing in [:error, {:ok, nil}] -> {:ok, default}
      {:ok, value} when is_binary(value) -> enum_value(String.trim(value), key, allowed)
      {:ok, _value} -> {:tool_error, {:invalid_enum, key, allowed}}
    end
  end

  defp enum_value(value, key, allowed) do
    if value in allowed, do: {:ok, value}, else: {:tool_error, {:invalid_enum, key, allowed}}
  end

  defp optional_work_request_phase(arguments) do
    case Map.fetch(arguments, "phase") do
      :error ->
        {:ok, nil}

      {:ok, phase} when is_binary(phase) ->
        phase = String.trim(phase)
        if phase in Phase.phases(), do: {:ok, phase}, else: {:tool_error, "invalid_phase"}

      {:ok, _phase} ->
        {:tool_error, "invalid_phase"}
    end
  end

  defp list_pagination(arguments) do
    with {:ok, limit} <- optional_positive_integer_argument(arguments, "limit"),
         limit = limit || @default_list_limit,
         :ok <- require_list_limit(limit),
         {:ok, cursor} <- optional_string_argument(arguments, "cursor"),
         {:ok, cursor} <- decode_list_cursor(cursor) do
      {:ok, %{limit: limit, cursor: cursor}}
    end
  end

  defp require_list_limit(limit) when limit <= @max_list_limit, do: :ok
  defp require_list_limit(_limit), do: {:tool_error, "limit_exceeds_maximum"}

  defp decode_list_cursor(nil), do: {:ok, nil}

  defp decode_list_cursor(cursor) do
    with {:ok, json} <- Base.url_decode64(cursor, padding: false),
         {:ok, %{"inserted_at" => inserted_at, "id" => id}} <- Jason.decode(json),
         {:ok, inserted_at, _offset} <- DateTime.from_iso8601(inserted_at),
         true <- is_binary(id) and String.trim(id) != "" do
      {:ok, {inserted_at, id}}
    else
      _invalid -> {:tool_error, "invalid_cursor"}
    end
  end

  defp local_work_request_page(repo, repository_filters, %{limit: limit, cursor: cursor}) do
    with {:ok, candidates} <- WorkRequestService.list_page(repo, repository_filters, limit + 1, cursor) do
      {work_requests, additional} = Enum.split(candidates, limit)
      next_cursor = if additional == [], do: nil, else: encode_list_cursor(List.last(work_requests))
      {:ok, work_requests, next_cursor}
    end
  end

  defp encode_list_cursor(%WorkRequest{} = work_request) do
    work_request
    |> list_cursor_position()
    |> then(fn {inserted_at, id} ->
      %{"inserted_at" => DateTime.to_iso8601(inserted_at), "id" => id}
      |> Jason.encode!()
      |> Base.url_encode64(padding: false)
    end)
  end

  defp list_cursor_position(%WorkRequest{inserted_at: %DateTime{} = inserted_at, id: id}) when is_binary(id),
    do: {inserted_at, id}

  defp work_request_list_payload(cards, filters, limit, next_cursor) do
    %{
      "work_requests" => cards,
      "total_count" => length(cards),
      "filters" => Redactor.redact_output(filters),
      "limit" => limit
    }
    |> maybe_put_next_cursor(next_cursor)
  end

  defp maybe_put_next_cursor(payload, nil), do: payload
  defp maybe_put_next_cursor(payload, next_cursor), do: Map.put(payload, "next_cursor", next_cursor)

  defp orchestrator_error(:database_busy, tool), do: service_error(:database_busy, tool)
  defp orchestrator_error({:storage_failed, _reason} = reason, tool), do: service_error(reason, tool)
  defp orchestrator_error({:migration_failed, _reason} = reason, tool), do: service_error(reason, tool)

  defp orchestrator_error(:work_request_archived, tool),
    do: ErrorDetails.lifecycle_error(tool, :work_request_archived, %{"state" => "archived"})

  defp orchestrator_error(reason, tool) when reason in [:invalid_repo_root, :missing_repo_root] do
    invalid_params_error(tool, reason)
  end

  defp orchestrator_error(reason, tool) when reason in [:invalid_target_repo_root, :missing_target_repo_root] do
    invalid_params_error(tool, reason)
  end

  defp orchestrator_error({:git_failed, status, details}, tool) do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => "git_failed",
       "git" => details |> Map.put(:status, status) |> json_safe_payload() |> Redactor.redact_output()
     }}
  end

  defp orchestrator_error({:stale_existing_branch, details}, tool) do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => "stale_existing_branch",
       "branch" => details.branch,
       "existing_revision" => details.existing_revision,
       "base_revision" => details.base_revision,
       "base_ref" => details.base_ref,
       "remediation" => details.remediation
     }}
  end

  defp orchestrator_error(reason, tool), do: {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason_text(reason)}}

  defp invalid_params_error(tool, {:branch_pattern, value, reason}) do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => Atom.to_string(reason),
       "validation_errors" => [
         %{
           "field" => "branch_pattern",
           "value" => value,
           "reason" => Atom.to_string(reason),
           "message" => BranchPattern.error_message(reason)
         }
       ]
     }}
  end

  defp invalid_params_error(tool, {:invalid_enum, _field, _allowed} = reason), do: ErrorDetails.invalid_params_error(tool, reason)

  defp invalid_params_error(tool, reason) when reason in [:missing_target_repo_root, "missing_target_repo_root"] do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => "missing_target_repo_root",
       "message" => "target_repo_root must point to the target product repository root used for git worktree operations."
     }}
  end

  defp invalid_params_error(tool, reason) when reason in [:invalid_target_repo_root, "invalid_target_repo_root"] do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => "invalid_target_repo_root",
       "message" => "target_repo_root must point to an existing target product repository root."
     }}
  end

  defp invalid_params_error(tool, reason) do
    {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason_text(reason)}}
  end

  defp service_error(_reason, resource) do
    {:error, -32_000, "Server error", %{"resource" => resource, "reason" => "ledger_unavailable"}}
  end

  defp not_found_error(tool) do
    {:error, -32_004, "Not found", %{"tool" => tool, "reason" => "not_found"}}
  end

  defp reason_text(reason) when is_binary(reason), do: reason
  defp reason_text(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp reason_text(reason), do: inspect(reason)
end
