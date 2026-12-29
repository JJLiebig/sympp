defmodule SymphonyElixir.SymphonyPlusPlus.MCP.Server do
  @moduledoc """
  The sympp MCP protocol handler.

  Access, per tool call:
  - every trusted caller may read;
  - writes need the Herdr terminal identity the sympp bridge sends in
    `_meta.herdr` (`read_only_outside_herdr` otherwise);
  - orchestrator writes can take or require ownership of the target WorkRequest.
    Chiefs can write without taking ownership.
  """

  import SymphonyElixir.SymphonyPlusPlus.MCP.ToolArguments,
    only: [
      optional_object_argument: 2,
      optional_string_argument: 3,
      required_argument: 2,
      tool_arguments: 2
    ]

  alias SymphonyElixir.SymphonyPlusPlus.DashboardPubSub
  alias SymphonyElixir.SymphonyPlusPlus.HerdrCore

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{
    AskTools,
    BlockerTools,
    Config,
    ErrorDetails,
    FailedCall,
    HandleStateStore,
    Health,
    LocalTrustedTools,
    OrchestratorDeliveryTools,
    OrchestratorProductTreeTools,
    OrchestratorWorkRequestTools,
    Repository,
    Response,
    ToolCatalog,
    ToolError,
    ToolResult,
    WorkRequestPayloads
  }

  alias SymphonyElixir.SymphonyPlusPlus.OfflineSandbox
  alias SymphonyElixir.SymphonyPlusPlus.OperatorAudit
  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeCleanupQueue
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Completion
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.OperatorReport
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Phase
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @protocol_version "2025-03-26"
  @health_tool ToolCatalog.health_tool()
  @work_request_tools OrchestratorWorkRequestTools.tools()
  @product_tree_tools OrchestratorProductTreeTools.tools()
  @delivery_tools OrchestratorDeliveryTools.tools()
  @ask_tools AskTools.tools()
  @version_resource "sympp://health/version"
  @version_resource_spec %{"uri" => @version_resource, "name" => "sympp version", "mimeType" => "application/json"}
  @chief_ownership_note "Orchestrators own WorkRequests. This write ran without taking ownership."

  @enforce_keys [:config]
  defstruct [
    :config,
    :state_key,
    :state_key_version,
    local_daemon_trusted: false,
    state_key_explicit: false,
    initialized: false
  ]

  @type t :: %__MODULE__{
          config: Config.t(),
          state_key: term(),
          state_key_version: integer() | nil,
          local_daemon_trusted: boolean(),
          state_key_explicit: boolean(),
          initialized: boolean()
        }

  defguardp valid_request_id(id) when is_binary(id) or is_number(id) or is_nil(id)
  defguardp invalid_request_id(id) when not is_binary(id) and not is_number(id) and not is_nil(id)

  @spec new(Config.t(), keyword()) :: t()
  def new(%Config{} = config, opts \\ []) do
    {state_key, state_key_explicit?} = state_key_option(opts)

    %__MODULE__{
      config: config,
      state_key: state_key,
      state_key_version: nil,
      local_daemon_trusted: Keyword.get(opts, :local_daemon_trusted, config.local_daemon_trusted),
      state_key_explicit: state_key_explicit?,
      initialized: Keyword.get(opts, :initialized, false)
    }
  end

  defp state_key_option(opts) do
    case Keyword.fetch(opts, :state_key) do
      {:ok, state_key} -> explicit_state_key_option(state_key)
      :error -> {make_ref(), false}
    end
  end

  defp explicit_state_key_option(nil), do: {make_ref(), false}

  defp explicit_state_key_option(state_key) when is_binary(state_key) do
    if String.trim(state_key) == "", do: {make_ref(), false}, else: {state_key, true}
  end

  defp explicit_state_key_option(state_key), do: {state_key, true}

  @spec handle(term(), t()) :: map() | [map()] | nil
  def handle(payload, %__MODULE__{} = server) do
    payload
    |> handle_response_state(server)
    |> elem(0)
  end

  @doc false
  @spec mcp_contract_identity() :: map()
  defdelegate mcp_contract_identity, to: Health

  @doc false
  @spec handle_response_state(term(), t()) :: {map() | [map()] | nil, t()}
  def handle_response_state(payload, %__MODULE__{} = server) do
    if OfflineSandbox.enabled?() do
      id = if is_map(payload), do: Map.get(payload, "id")
      {Response.error(id, -32_003, "MCP is disabled in the offline beta sandbox", %{"reason" => "offline_sandbox"}), server}
    else
      HandleStateStore.cleanup_default_handle_states()
      server = HandleStateStore.restore(payload, server)
      {response, updated_server} = handle_state(payload, server)
      {response, HandleStateStore.persist(payload, response, server, updated_server)}
    end
  end

  @spec handle_state(term(), t()) :: {map() | [map()] | nil, t()}
  def handle_state(%{"jsonrpc" => "2.0", "method" => "initialize"} = payload, %__MODULE__{} = server) do
    response = do_handle(payload, server)

    case response do
      %{"result" => _result} -> {response, %{server | initialized: true}}
      _response -> {response, server}
    end
  end

  def handle_state(payloads, %__MODULE__{} = server) when is_list(payloads) do
    cond do
      payloads == [] ->
        {Response.error(nil, -32_600, "Invalid Request", %{"reason" => "empty_batch"}), server}

      Enum.any?(payloads, &initialize_request?/1) ->
        {Response.error(nil, -32_600, "Invalid Request", %{"reason" => "initialize_must_be_standalone"}), server}

      true ->
        responses =
          payloads
          |> Enum.map(&handle_batch_item(&1, server))
          |> Enum.reject(&is_nil/1)

        {if(responses == [], do: nil, else: responses), server}
    end
  end

  def handle_state(%{"jsonrpc" => "2.0", "method" => "tools/call"} = payload, %__MODULE__{initialized: true} = server) do
    id = Map.get(payload, "id")

    response =
      observe_tool_call(payload, server, fn ->
        if Map.has_key?(payload, "id") and invalid_request_id(id),
          do: Response.error(nil, -32_600, "Invalid Request", %{"reason" => "invalid_request_id"}),
          else: dispatch_request(request_params(payload), "tools/call", id, server)
      end)

    if Map.has_key?(payload, "id"), do: {response, server}, else: {nil, server}
  end

  def handle_state(%{"jsonrpc" => "2.0", "method" => "tools/call"} = payload, %__MODULE__{} = server),
    do: {observe_tool_call(payload, server, fn -> do_handle(payload, server) end), server}

  def handle_state(payload, %__MODULE__{} = server), do: {do_handle(payload, server), server}

  defp handle_batch_item(payload, %__MODULE__{} = server) when is_map(payload), do: payload |> handle_state(server) |> elem(0)
  defp handle_batch_item(_payload, _server), do: Response.error(nil, -32_600, "Invalid Request", %{"reason" => "request_must_be_object"})

  defp observe_tool_call(payload, %__MODULE__{} = server, fun) when is_function(fun, 0) do
    FailedCall.protect(server, payload, :tool, fn -> FailedCall.observe_response(server, payload, fun.(), :tool) end)
  end

  defp do_handle(%{"id" => id}, %__MODULE__{}) when invalid_request_id(id) do
    Response.error(nil, -32_600, "Invalid Request", %{"reason" => "invalid_request_id"})
  end

  defp do_handle(%{"jsonrpc" => "2.0", "id" => id, "method" => method}, %__MODULE__{initialized: false})
       when is_binary(method) and method != "initialize" and valid_request_id(id) do
    Response.error(id, -32_000, "Server error", %{"reason" => "server_not_initialized"})
  end

  defp do_handle(%{"jsonrpc" => "2.0", "id" => id, "method" => "initialize"}, %__MODULE__{initialized: true})
       when valid_request_id(id) do
    Response.error(id, -32_600, "Invalid Request", %{"reason" => "already_initialized"})
  end

  defp do_handle(%{"jsonrpc" => "2.0", "id" => id, "method" => method} = request, %__MODULE__{} = server)
       when is_binary(method) and valid_request_id(id) do
    request
    |> request_params()
    |> dispatch_request(method, id, server)
  end

  defp do_handle(%{"jsonrpc" => "2.0", "id" => id, "method" => _method}, %__MODULE__{}) when valid_request_id(id) do
    Response.error(id, -32_600, "Invalid Request", %{"reason" => "invalid_method"})
  end

  defp do_handle(%{"jsonrpc" => "2.0", "method" => "initialize"}, %__MODULE__{}) do
    Response.error(nil, -32_600, "Invalid Request", %{"reason" => "initialize_requires_id"})
  end

  defp do_handle(%{"jsonrpc" => "2.0", "method" => method} = notification, %__MODULE__{}) when is_binary(method) do
    if Map.has_key?(notification, "id") do
      Response.error(nil, -32_600, "Invalid Request", %{"reason" => "invalid_request_id"})
    end
  end

  defp do_handle(%{"jsonrpc" => "2.0", "id" => id}, %__MODULE__{}) when valid_request_id(id) do
    Response.error(id, -32_600, "Invalid Request", %{"reason" => "missing_method"})
  end

  defp do_handle(%{"jsonrpc" => version, "id" => id}, %__MODULE__{}) when version != "2.0" and valid_request_id(id) do
    Response.error(id, -32_600, "Invalid Request", %{"reason" => "invalid_jsonrpc_version"})
  end

  defp do_handle(%{"jsonrpc" => version}, %__MODULE__{}) when version != "2.0" do
    Response.error(nil, -32_600, "Invalid Request", %{"reason" => "invalid_jsonrpc_version"})
  end

  defp do_handle(%{"id" => id, "method" => method}, %__MODULE__{}) when is_binary(method) do
    Response.error(id, -32_600, "Invalid Request", %{"reason" => "invalid_jsonrpc_version"})
  end

  defp do_handle(%{"id" => id, "method" => _method}, %__MODULE__{}) when valid_request_id(id) do
    Response.error(id, -32_600, "Invalid Request", %{"reason" => "invalid_method"})
  end

  defp do_handle(%{"id" => id}, %__MODULE__{}) do
    Response.error(id, -32_600, "Invalid Request", %{"reason" => "missing_method"})
  end

  defp do_handle(_payload, %__MODULE__{}) do
    Response.error(nil, -32_600, "Invalid Request", %{"reason" => "request_must_be_object"})
  end

  defp dispatch_request({:ok, params}, method, id, %__MODULE__{} = server) do
    case ToolResult.with_text_profile(response_text_profile(server), fn -> dispatch(method, params, server) end) do
      {:ok, result} -> Response.response(id, result)
      {:error, code, message, data} -> Response.error(id, code, message, data)
    end
  end

  defp dispatch_request({:error, code, message, data}, _method, id, %__MODULE__{}), do: Response.error(id, code, message, data)

  defp dispatch(
         "initialize",
         %{"protocolVersion" => protocol_version, "clientInfo" => client_info, "capabilities" => capabilities},
         %__MODULE__{config: config}
       )
       when is_binary(protocol_version) and is_map(client_info) and is_map(capabilities) do
    {:ok,
     %{
       "protocolVersion" => @protocol_version,
       "capabilities" => %{"tools" => %{}, "resources" => %{}},
       "serverInfo" => %{"name" => "sympp", "version" => config.version}
     }}
  end

  defp dispatch("initialize", %{"protocolVersion" => protocol_version}, _server) when is_binary(protocol_version) do
    {:error, -32_602, "Invalid params", %{"reason" => "invalid_initialize_params"}}
  end

  defp dispatch("initialize", _params, _server) do
    {:error, -32_602, "Invalid params", %{"reason" => "missing_protocol_version", "supported" => @protocol_version}}
  end

  defp dispatch("tools/list", params, %__MODULE__{}) when is_map(params) do
    {:ok, %{"tools" => ToolCatalog.tool_specs()}}
  end

  defp dispatch("tools/list", _params, _server), do: {:error, -32_602, "Invalid params", %{"reason" => "params_must_be_object"}}

  defp dispatch("tools/call", %{"name" => name} = params, %__MODULE__{} = server) when is_binary(name) do
    arguments = Map.get(params, "arguments", %{})

    name
    |> tool_call(params, arguments, server)
    |> ToolError.contract(name, arguments, server.config.repo)
  end

  defp dispatch("tools/call", params, _server) when is_map(params), do: {:error, -32_602, "Invalid params", %{"reason" => "missing_tool_name"}}
  defp dispatch("tools/call", _params, _server), do: {:error, -32_602, "Invalid params", %{"reason" => "params_must_be_object"}}

  defp dispatch("resources/list", params, _server) when is_map(params), do: {:ok, %{"resources" => [@version_resource_spec]}}
  defp dispatch("resources/list", _params, _server), do: {:error, -32_602, "Invalid params", %{"reason" => "params_must_be_object"}}

  defp dispatch("resources/read", %{"uri" => @version_resource}, %__MODULE__{config: %Config{} = config}) do
    payload = %{"version" => config.version, "source" => Health.source_identity(config), "mode" => Atom.to_string(config.mode)}
    {:ok, Response.json_resource(@version_resource, payload)}
  end

  defp dispatch("resources/read", %{"uri" => uri}, _server) when is_binary(uri), do: {:error, -32_601, "Method not found", %{"resource" => uri}}
  defp dispatch("resources/read", _params, _server), do: {:error, -32_602, "Invalid params", %{"reason" => "missing_resource_uri"}}
  defp dispatch(_method, _params, _server), do: {:error, -32_601, "Method not found", %{}}

  defp tool_call(name, params, arguments, %__MODULE__{} = server) do
    cond do
      not is_map(arguments) -> early_arguments_error(name)
      not ToolCatalog.known_tool?(name) -> {:error, -32_601, "Method not found", %{"tool" => name}}
      name == @health_tool and arguments != %{} -> early_arguments_error(name)
      name == @health_tool -> {:ok, ToolResult.tool_result(Health.health(server, Terminal.from_params(params)))}
      true -> call_tool(name, params, arguments, Terminal.from_params(params), server)
    end
  end

  # Refused before the caller's access is checked, so it reports no state.
  defp early_arguments_error(name),
    do: {:error, -32_602, "Invalid params", %{"tool" => name, "reason" => "invalid_tool_arguments", "state" => nil, "next_action" => "fix_arguments"}}

  defp call_tool(name, params, arguments, terminal, %__MODULE__{config: config} = server) do
    with :ok <- LocalTrustedTools.authorize(server, name),
         :ok <- require_write_identity(name, arguments, terminal),
         :ok <- prepare_repository(config.repo, name),
         {:ok, arguments} <- tool_arguments(params, name) do
      run = runner(name, params, terminal, server)

      if ToolCatalog.owner_gated_call?(name, arguments, terminal),
        do: owner_gated(name, arguments, terminal, config, run),
        else: run.(arguments)
    end
  rescue
    error in Exqlite.Error ->
      # Some tools also run inside the board's audited transaction. Only a
      # refused BEGIN guarantees the tool's transaction made no change.
      if error.statement == "BEGIN IMMEDIATE TRANSACTION" and Repository.busy?(error),
        do: ErrorDetails.ledger_busy(name),
        else: reraise(error, __STACKTRACE__)
  end

  defp owner_gated(name, arguments, %Terminal{} = terminal, config, run) do
    case target_work_request_id(config.repo, arguments) do
      {:ok, work_request_id} ->
        arguments = Map.put(arguments, "work_request_id", work_request_id)

        with_ownership(name, config.repo, work_request_id, terminal, fn -> run.(arguments) end)
        |> ownership_result(name)

      {:error, :missing_target} ->
        {:error, -32_602, "Invalid params", %{"tool" => name, "reason" => "missing_work_request_id"}}

      {:error, :not_found} ->
        not_found_error(name)
    end
  end

  defp with_ownership("move_work_request", repo, id, terminal, fun) do
    with :ok <- Ownership.require_owner(repo, id, terminal), do: fun.()
  end

  defp with_ownership(_tool, repo, id, %Terminal{role: "chief"} = terminal, fun) do
    with {:ok, work_request} <- WorkRequestService.get(repo, id),
         :ok <- Phase.require_writable(work_request) do
      chief_write_result(fun.(), terminal)
    end
  end

  defp with_ownership(_tool, repo, id, terminal, fun), do: Ownership.gated(repo, id, terminal, fun)

  defp chief_write_result({:ok, result}, %Terminal{role: "chief"}), do: {:ok, ToolResult.put_note(result, @chief_ownership_note)}
  defp chief_write_result(result, _terminal), do: result

  defp target_work_request_id(repo, %{"work_request_id" => id}) when is_binary(id) and id != "" do
    case WorkRequestService.get(repo, id) do
      {:ok, %WorkRequest{id: id}} -> {:ok, id}
      {:error, _reason} -> {:error, :not_found}
    end
  end

  defp target_work_request_id(repo, %{"work_package_id" => id}) when is_binary(id) and id != "" do
    case WorkPackageRepository.get(repo, id) do
      {:ok, %{work_request_id: work_request_id}} when is_binary(work_request_id) -> {:ok, work_request_id}
      _missing -> {:error, :not_found}
    end
  end

  defp target_work_request_id(_repo, _arguments), do: {:error, :missing_target}

  defp ownership_result({:error, {:owned_by_other_terminal, owner}}, name) do
    {:error, -32_003, "Forbidden",
     %{
       "tool" => name,
       "reason" => "owned_by_other_terminal",
       "state" => "owned",
       "owner" => Map.delete(owner, "next_action"),
       "next_action" => owner["next_action"]
     }}
  end

  defp ownership_result({:error, :not_found}, name), do: not_found_error(name)

  defp ownership_result({:error, :work_request_unowned}, name) do
    {:error, -32_003, "Forbidden",
     %{
       "tool" => name,
       "reason" => "work_request_unowned",
       "message" => "This WorkRequest has no owner.",
       "next_action" => "Ask a chief to move this WorkRequest or take ownership through a plan write."
     }}
  end

  defp ownership_result({:error, :work_request_archived}, name), do: archived_error(name)

  defp ownership_result({:error, :database_busy}, name), do: ErrorDetails.ledger_busy(name)

  defp ownership_result({:error, reason}, name) when is_atom(reason) or is_tuple(reason), do: service_error(name)
  defp ownership_result(result, _name), do: result

  defp runner(name, params, terminal, %{config: config}) when name in @work_request_tools do
    launch? = match?(%{"_meta" => %{"herdr/launch" => true}}, params)
    &OrchestratorWorkRequestTools.call(name, config, terminal, &1, herdr_launch: launch?)
  end

  defp runner(name, _params, terminal, server), do: &run(name, &1, terminal, server)

  defp run(name, arguments, terminal, %__MODULE__{config: config}) when name in @product_tree_tools,
    do: OrchestratorProductTreeTools.call(name, config, terminal, arguments)

  defp run(name, arguments, terminal, %__MODULE__{config: config}) when name in @delivery_tools,
    do: OrchestratorDeliveryTools.call(name, config, terminal, arguments)

  defp run(name, arguments, terminal, %__MODULE__{config: config}) when name in @ask_tools,
    do: AskTools.call(name, config, terminal, arguments)

  defp run("set_blocker", arguments, terminal, %__MODULE__{config: config}),
    do: BlockerTools.call("set_blocker", config, terminal, arguments)

  defp run("complete_work_request" = tool, %{"work_request_id" => id} = arguments, %Terminal{} = terminal, %__MODULE__{config: config}) do
    id = String.trim(id)

    case complete_work_request(config.repo, id, terminal, Map.fetch(arguments, "then")) do
      {:ok, phase} ->
        {:ok, ToolResult.receipt_result(%{"work_request_id" => id, "phase" => phase})}

      {:error, :chief_only} ->
        {:error, -32_003, "Only chiefs can archive or delete a WorkRequest.", %{"tool" => tool, "reason" => "chief_only"}}

      {:error, :invalid_completion_action} ->
        {:error, -32_602, "Invalid params: then must be archive or delete.", %{"tool" => tool, "reason" => "invalid_completion_action"}}

      {:error, :not_found} ->
        not_found_error(tool)

      {:error, :work_request_archived} ->
        archived_error(tool)

      {:error, reason} ->
        completion_error(tool, reason)
    end
  end

  defp run("release_work_request" = tool, %{"work_request_id" => id}, %Terminal{role: "chief"} = terminal, %__MODULE__{config: config}) do
    id = String.trim(id)

    case Ownership.release_as_chief(config.repo, id, terminal) do
      {:ok, released} ->
        {:ok, ToolResult.receipt_result(%{"work_request_id" => id, "released" => Ownership.public(released), "finish_reason" => released.finish_reason})}

      {:error, :not_owned} ->
        {:error, -32_003, "Forbidden", %{"tool" => tool, "reason" => "not_owned", "message" => "This WorkRequest has no live owner.", "next_action" => "read_work_request"}}

      {:error, :database_busy} ->
        ErrorDetails.ledger_busy(tool)

      {:error, :not_found} ->
        not_found_error(tool)

      {:error, _reason} ->
        service_error(tool)
    end
  end

  defp run("release_work_request" = tool, _arguments, _terminal, _server) do
    {:error, -32_003, "Forbidden", %{"tool" => tool, "reason" => "chief_only", "next_action" => "Ask a chief to release this WorkRequest."}}
  end

  defp run("set_report", arguments, terminal, %__MODULE__{config: config}) do
    case OperatorReport.set(config.repo, Map.fetch!(arguments, "work_request_id"), arguments, terminal.role) do
      {:ok, %WorkRequest{id: work_request_id}, applied} ->
        {:ok, ToolResult.receipt_result(%{"work_request_id" => work_request_id, "applied" => applied})}

      {:tool_error, reason} ->
        {:error, -32_602, "Invalid params", %{"tool" => "set_report", "reason" => reason}}

      {:error, :not_found} ->
        not_found_error("set_report")

      {:error, :work_request_archived} ->
        archived_error("set_report")

      {:error, :database_busy} ->
        ErrorDetails.ledger_busy("set_report")

      {:error, _reason} ->
        service_error("set_report")
    end
  end

  defp run("create_work_request", arguments, terminal, %__MODULE__{config: config}) do
    with {:ok, attrs} <- create_work_request_attrs(arguments, terminal),
         {:ok, work_request} <- WorkRequestService.create(config.repo, attrs) do
      result =
        ToolResult.tool_result(%{
          "status" => "created",
          "work_request" => WorkRequestPayloads.work_request(work_request),
          "next_action" => "an orchestrator takes ownership of #{work_request.id} with its first owner-gated write"
        })

      chief_write_result({:ok, result}, terminal)
    else
      {:tool_error, reason} -> {:error, -32_602, "Invalid params", %{"tool" => "create_work_request", "reason" => reason}}
      {:error, reason} -> create_work_request_error(reason)
    end
  end

  defp run("summarize_failed_mcp_calls", arguments, _terminal, %__MODULE__{config: config}) do
    case FailedCall.summary(config.repo, arguments) do
      {:ok, summary} -> {:ok, ToolResult.tool_result(summary)}
      {:tool_error, reason} -> {:error, -32_602, "Invalid params", %{"tool" => "summarize_failed_mcp_calls", "reason" => reason}}
      {:error, _reason} -> service_error("summarize_failed_mcp_calls")
    end
  end

  # Reads are open to every trusted caller. Writes need a bridge-asserted Herdr
  # terminal; when the factory's own herdr-core can see that terminal, it must
  # not have finished.
  defp require_write_identity(name, arguments, terminal) do
    cond do
      ToolCatalog.read_call?(name, arguments) ->
        :ok

      is_nil(terminal) ->
        {:error, -32_001, "Unauthorized",
         %{
           "tool" => name,
           "reason" => "read_only_outside_herdr",
           "message" => "Writes need a Herdr terminal identity from the sympp bridge. Run this agent in a Herdr terminal; reads still work here."
         }}

      HerdrCore.view(terminal.core_id, terminal.address, confirm: true) == :finished ->
        {:error, -32_001, "Unauthorized", %{"tool" => name, "reason" => "terminal_not_live"}}

      true ->
        :ok
    end
  end

  defp create_work_request_attrs(arguments, terminal) do
    with {:ok, repo} <- required_argument(arguments, "repo"),
         {:ok, base_branch} <- required_argument(arguments, "base_branch"),
         {:ok, title} <- required_argument(arguments, "title"),
         {:ok, work_type} <- required_argument(arguments, "work_type"),
         {:ok, description} <- required_argument(arguments, "description"),
         {:ok, dispatch_shape} <- optional_string_argument(arguments, "desired_dispatch_shape", nil),
         {:ok, constraints} <- optional_object_argument(arguments, "constraints"),
         {:ok, default_review_mode} <- optional_string_argument(arguments, "default_review_mode", nil) do
      {:ok,
       %{
         "repo" => repo,
         "base_branch" => base_branch,
         "title" => title,
         "work_type" => work_type,
         "human_description" => description,
         "desired_dispatch_shape" => WorkRequest.dispatch_shape(dispatch_shape),
         "constraints" => constraints || %{},
         "default_review_mode" => default_review_mode,
         "creator_kind" => "agent",
         "creator_name" => terminal.display_address,
         "creator_terminal" => terminal.key,
         "created_via" => "mcp",
         "dispatched_by" => Terminal.attribution(terminal)
       }}
    end
  end

  defp completion_error(tool, :work_request_owner_required),
    do: {:error, -32_003, "Forbidden", %{"tool" => tool, "reason" => "work_request_owner_required", "next_action" => "Ask the owning orchestrator or a chief to complete the WorkRequest."}}

  defp completion_error(tool, :worktree_cleanup_failed), do: ErrorDetails.cleanup_failed(tool)
  defp completion_error(tool, {:worktree_cleanup_failed, _reason}), do: ErrorDetails.cleanup_failed(tool)
  defp completion_error(tool, :database_busy), do: ErrorDetails.ledger_busy(tool)
  defp completion_error(tool, _reason), do: service_error(tool)

  defp create_work_request_error(%Ecto.Changeset{} = changeset),
    do: ErrorDetails.changeset_invalid_params_error("create_work_request", "invalid_work_request", changeset)

  defp create_work_request_error(:id_already_exists),
    do: {:error, -32_602, "Invalid params", %{"tool" => "create_work_request", "reason" => "id_already_exists"}}

  defp create_work_request_error(:database_busy), do: ErrorDetails.ledger_busy("create_work_request")
  defp create_work_request_error({:storage_failed, _reason}), do: service_error("create_work_request")

  defp create_work_request_error(reason),
    do: ErrorDetails.invalid_params_error("create_work_request", reason)

  defp prepare_repository(repo, resource) do
    case Repository.ensure_migrated(repo) do
      :ok -> :ok
      {:error, _reason} -> service_error(resource)
    end
  end

  defp complete_work_request(repo, id, terminal, :error) do
    with {:ok, _request} <- WorkRequestService.complete(repo, id, terminal) do
      WorktreeCleanupQueue.wake()
      {:ok, "done"}
    end
  end

  defp complete_work_request(repo, id, %Terminal{role: "chief"} = terminal, {:ok, action}) when action in ["archive", "delete"] do
    result =
      WorktreeCleanupQueue.write_with_cleanup(repo, {:work_request_id, id}, fn ->
        with :ok <- complete_before_followup(repo, id, terminal),
             {:ok, phase} <- complete_then(repo, id, action),
             {:ok, _audit} <- OperatorAudit.append_completion(repo, id, terminal, action) do
          {:ok, phase}
        end
      end)

    with {:ok, _phase} <- result do
      DashboardPubSub.broadcast_changed()
      WorktreeCleanupQueue.wake()
    end

    result
  end

  defp complete_work_request(_repo, _id, %Terminal{role: "chief"}, {:ok, _action}), do: {:error, :invalid_completion_action}
  defp complete_work_request(_repo, _id, _terminal, {:ok, _action}), do: {:error, :chief_only}

  defp complete_before_followup(repo, id, terminal) do
    case repo.get(WorkRequest, id) do
      %WorkRequest{archived_at: %DateTime{}} -> :ok
      _ -> with {:ok, _request} <- Completion.complete(repo, id, terminal), do: :ok
    end
  end

  defp complete_then(repo, id, "archive") do
    with {:ok, _request} <- Completion.archive(repo, id), do: {:ok, "archived"}
  end

  defp complete_then(repo, id, "delete") do
    with {:ok, _id} <- Completion.delete(repo, id), do: {:ok, "deleted"}
  end

  defp archived_error(tool), do: ErrorDetails.lifecycle_error(tool, :work_request_archived, %{"state" => "archived"})

  defp not_found_error(tool), do: {:error, -32_004, "Not found", %{"tool" => tool, "reason" => "not_found"}}
  defp service_error(resource), do: {:error, -32_000, "Server error", %{"resource" => resource, "reason" => "ledger_unavailable"}}

  defp request_params(%{"params" => params}) when is_map(params), do: {:ok, params}
  defp request_params(%{"params" => params}) when is_list(params), do: {:error, -32_602, "Invalid params", %{"reason" => "params_must_be_object"}}
  defp request_params(%{"params" => _params}), do: {:error, -32_602, "Invalid params", %{"reason" => "params_must_be_object_or_array"}}
  defp request_params(_request), do: {:ok, %{}}

  defp response_text_profile(%__MODULE__{config: %Config{mode: :stdio}}), do: :full
  defp response_text_profile(%__MODULE__{}), do: :canonical

  defp initialize_request?(%{"jsonrpc" => "2.0", "method" => "initialize"}), do: true
  defp initialize_request?(_payload), do: false
end
