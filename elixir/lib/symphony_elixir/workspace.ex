defmodule SymphonyElixir.Workspace do
  @moduledoc """
  Creates isolated per-issue workspaces for parallel Codex agents.
  """

  require Logger
  alias SymphonyElixir.{Config, PathSafety, Shell, SSH}
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor

  @remote_workspace_marker "__SYMPHONY_WORKSPACE__"
  @after_create_marker_prefix ".symphony-after-create"

  @max_hook_output_bytes 2_048
  @credential_words "token|secret|passw|passphrase|[_-]pass\\b|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|cookie"

  @type worker_host :: String.t() | nil

  @spec create_for_issue(map() | String.t() | nil, worker_host()) ::
          {:ok, Path.t()} | {:error, term()}
  def create_for_issue(issue_or_identifier, worker_host \\ nil) do
    issue_context = issue_context(issue_or_identifier)

    try do
      safe_id = safe_identifier(issue_context.issue_identifier)

      with {:ok, workspace} <- workspace_path_for_issue(safe_id, worker_host),
           :ok <- validate_workspace_path(workspace, worker_host),
           {:ok, workspace, created?} <- ensure_workspace(workspace, worker_host),
           :ok <- maybe_run_after_create_hook(workspace, issue_context, created?, worker_host) do
        {:ok, workspace}
      end
    rescue
      error in [ArgumentError, ErlangError, File.Error] ->
        Logger.error("Workspace creation failed #{issue_log_context(issue_context)} worker_host=#{worker_host_for_log(worker_host)} error=#{Exception.message(error)}")
        {:error, error}
    end
  end

  defp ensure_workspace(workspace, nil) do
    cond do
      File.dir?(workspace) and after_create_failed?(workspace, nil) ->
        {:ok, workspace, true}

      File.dir?(workspace) ->
        {:ok, workspace, false}

      File.exists?(workspace) ->
        File.rm_rf!(workspace)
        create_workspace(workspace)

      true ->
        create_workspace(workspace)
    end
  end

  defp ensure_workspace(workspace, worker_host) when is_binary(worker_host) do
    script =
      [
        "set -eu",
        remote_shell_assign("workspace", workspace),
        "if [ -d \"$workspace\" ]; then",
        "  created=0",
        "elif [ -e \"$workspace\" ]; then",
        "  rm -rf \"$workspace\"",
        "  mkdir -p \"$workspace\"",
        "  created=1",
        "else",
        "  mkdir -p \"$workspace\"",
        "  created=1",
        "fi",
        remote_enter_script(workspace),
        "printf '%s\\t%s\\t%s\\n' '#{@remote_workspace_marker}' \"$created\" \"$(pwd -P)\""
      ]
      |> Enum.reject(&(&1 == ""))
      |> Enum.join("\n")

    case run_remote_command(worker_host, script, Config.settings!().hooks.timeout_ms) do
      {:ok, {output, 0}} ->
        parse_remote_workspace_output(output)

      {:ok, {output, status}} ->
        {:error, {:workspace_prepare_failed, worker_host, status, sanitize_hook_output(output)}}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp create_workspace(workspace) do
    File.rm_rf!(workspace)
    File.mkdir_p!(workspace)
    {:ok, workspace, true}
  end

  @spec remove(Path.t()) :: {:ok, [String.t()]} | {:error, term(), String.t()}
  def remove(workspace), do: remove(workspace, nil)

  @spec remove(Path.t(), worker_host()) :: {:ok, [String.t()]} | {:error, term(), String.t()}
  def remove(workspace, nil) do
    case File.exists?(workspace) do
      true ->
        case validate_workspace_path(workspace, nil) do
          :ok ->
            run_before_remove_hook(workspace, nil)
            File.rm_rf(workspace)

          {:error, reason} ->
            {:error, reason, ""}
        end

      false ->
        File.rm_rf(workspace)
    end
  end

  def remove(workspace, worker_host) when is_binary(worker_host) do
    run_before_remove_hook(workspace, worker_host)

    script =
      [
        remote_shell_assign("workspace", workspace),
        "rm -rf \"$workspace\""
      ]
      |> Enum.join("\n")

    case run_remote_command(worker_host, script, Config.settings!().hooks.timeout_ms) do
      {:ok, {_output, 0}} ->
        {:ok, []}

      {:ok, {output, status}} ->
        {:error, {:workspace_remove_failed, worker_host, status, output}, ""}

      {:error, reason} ->
        {:error, reason, ""}
    end
  end

  @spec remove_issue_workspaces(term()) :: :ok
  def remove_issue_workspaces(identifier), do: remove_issue_workspaces(identifier, nil)

  @spec remove_issue_workspaces(term(), worker_host()) :: :ok
  def remove_issue_workspaces(identifier, worker_host) when is_binary(identifier) and is_binary(worker_host) do
    safe_id = safe_identifier(identifier)

    with {:ok, workspace} <- workspace_path_for_issue(safe_id, worker_host) do
      remove(workspace, worker_host)
    end

    :ok
  end

  def remove_issue_workspaces(identifier, nil) when is_binary(identifier) do
    safe_id = safe_identifier(identifier)

    case Config.settings!().worker.ssh_hosts do
      [] ->
        case workspace_path_for_issue(safe_id, nil) do
          {:ok, workspace} -> remove(workspace, nil)
          {:error, _reason} -> :ok
        end

      worker_hosts ->
        Enum.each(worker_hosts, &remove_issue_workspaces(identifier, &1))
    end

    :ok
  end

  def remove_issue_workspaces(_identifier, _worker_host) do
    :ok
  end

  @spec run_before_run_hook(Path.t(), map() | String.t() | nil, worker_host()) ::
          :ok | {:error, term()}
  def run_before_run_hook(workspace, issue_or_identifier, worker_host \\ nil) when is_binary(workspace) do
    issue_context = issue_context(issue_or_identifier)
    hooks = Config.settings!().hooks

    case hooks.before_run do
      nil ->
        :ok

      command ->
        run_contained_hook(command, workspace, issue_context, "before_run", worker_host)
    end
  end

  @spec run_after_run_hook(Path.t(), map() | String.t() | nil, worker_host()) :: :ok
  def run_after_run_hook(workspace, issue_or_identifier, worker_host \\ nil) when is_binary(workspace) do
    issue_context = issue_context(issue_or_identifier)
    hooks = Config.settings!().hooks

    case hooks.after_run do
      nil ->
        :ok

      command ->
        run_contained_hook(command, workspace, issue_context, "after_run", worker_host)
        |> ignore_hook_failure()
    end
  end

  @doc "Checks, on the worker host, that a workspace still resolves to a directory below the configured root."
  @spec check_containment(Path.t(), worker_host()) :: :ok | {:error, term()}
  def check_containment(workspace, nil), do: validate_workspace_path(workspace, nil)

  def check_containment(workspace, worker_host) when is_binary(worker_host) do
    case run_remote_command(worker_host, remote_enter_script(workspace), Config.settings!().hooks.timeout_ms) do
      {:ok, {_output, 0}} -> :ok
      {:ok, {output, status}} -> {:error, {:workspace_check_failed, worker_host, status, sanitize_hook_output(output)}}
      {:error, reason} -> {:error, reason}
    end
  end

  defp workspace_path_for_issue(safe_id, nil) when is_binary(safe_id) do
    Config.settings!().workspace.root
    |> Path.join(safe_id)
    |> PathSafety.canonicalize()
  end

  defp workspace_path_for_issue(safe_id, worker_host) when is_binary(safe_id) and is_binary(worker_host) do
    {:ok, Path.join(Config.settings!().workspace.root, safe_id)}
  end

  defp safe_identifier(identifier) do
    String.replace(identifier || "issue", ~r/[^a-zA-Z0-9._-]/, "_")
  end

  defp maybe_run_after_create_hook(workspace, issue_context, created?, worker_host) do
    hooks = Config.settings!().hooks

    case created? do
      true ->
        run_after_create_hook(hooks.after_create, workspace, issue_context, worker_host)

      false ->
        :ok
    end
  end

  defp run_after_create_hook(nil, workspace, _issue_context, nil) do
    remove_after_create_marker(workspace)
    :ok
  end

  defp run_after_create_hook(command, workspace, issue_context, nil) do
    write_after_create_marker!(workspace, "running")

    case run_hook(command, workspace, issue_context, "after_create", nil) do
      :ok ->
        remove_after_create_marker(workspace)
        :ok

      {:error, _reason} = error ->
        write_after_create_marker!(workspace, "failed")
        error
    end
  end

  defp run_after_create_hook(nil, _workspace, _issue_context, _worker_host), do: :ok

  defp run_after_create_hook(command, workspace, issue_context, worker_host) do
    run_hook(command, workspace, issue_context, "after_create", worker_host)
  end

  defp after_create_failed?(workspace, nil) do
    recover_stale_after_create_marker(workspace)
    claim_failed_after_create_marker(workspace)
  end

  defp claim_failed_after_create_marker(workspace) do
    case File.rename(after_create_marker_path(workspace, "failed"), after_create_marker_path(workspace, "running")) do
      :ok -> true
      {:error, _reason} -> false
    end
  end

  defp recover_stale_after_create_marker(workspace) do
    running_marker = after_create_marker_path(workspace, "running")
    timeout_ms = Config.settings!().hooks.timeout_ms

    with {:ok, stat} <- File.stat(running_marker, time: :posix),
         true <- stale_after_create_marker?(stat.mtime, timeout_ms) do
      _ = File.rm(running_marker)
      File.write(after_create_marker_path(workspace, "failed"), "")
    end

    :ok
  end

  defp stale_after_create_marker?(mtime, timeout_ms) do
    stale_after_seconds = max(1, div(timeout_ms + 999, 1_000))
    System.os_time(:second) - mtime >= stale_after_seconds
  end

  defp write_after_create_marker!(workspace, status) when status in ["running", "failed"] do
    remove_after_create_marker(workspace)
    File.write!(after_create_marker_path(workspace, status), "")
  end

  defp remove_after_create_marker(workspace) do
    _ = File.rm(after_create_marker_path(workspace, "failed"))
    _ = File.rm(after_create_marker_path(workspace, "running"))
    :ok
  end

  defp after_create_marker_path(workspace, status) do
    Path.join(Path.dirname(workspace), "#{@after_create_marker_prefix}-#{status}-#{Path.basename(workspace)}")
  end

  @doc false
  @spec run_before_remove_hook(Path.t(), worker_host()) :: :ok
  def run_before_remove_hook(workspace, nil) do
    hooks = Config.settings!().hooks

    case File.dir?(workspace) do
      true ->
        case hooks.before_remove do
          nil ->
            :ok

          command ->
            run_hook(
              command,
              workspace,
              %{issue_id: nil, issue_identifier: Path.basename(workspace)},
              "before_remove",
              nil
            )
            |> ignore_hook_failure()
        end

      false ->
        :ok
    end
  end

  def run_before_remove_hook(workspace, worker_host) when is_binary(worker_host) do
    hooks = Config.settings!().hooks

    case hooks.before_remove do
      nil ->
        :ok

      command ->
        script =
          [
            remote_shell_assign("workspace", workspace),
            "if [ -d \"$workspace\" ]; then",
            remote_enter_script(workspace),
            "  #{command}",
            "fi"
          ]
          |> Enum.join("\n")

        run_remote_command(worker_host, script, Config.settings!().hooks.timeout_ms)
        |> case do
          {:ok, {output, status}} ->
            handle_hook_command_result(
              {output, status},
              workspace,
              %{issue_id: nil, issue_identifier: Path.basename(workspace)},
              "before_remove"
            )

          {:error, {:workspace_hook_timeout, "before_remove", _timeout_ms} = reason} ->
            {:error, reason}

          {:error, reason} ->
            {:error, reason}
        end
        |> ignore_hook_failure()
    end
  end

  # An earlier hook or the agent may have replaced the workspace directory since it was created.
  # SSH hooks make this check on the remote host.
  defp run_contained_hook(command, workspace, issue_context, hook_name, nil) do
    case validate_workspace_path(workspace, nil) do
      :ok ->
        run_hook(command, workspace, issue_context, hook_name, nil)

      {:error, reason} ->
        Logger.warning("Workspace hook refused hook=#{hook_name} #{issue_log_context(issue_context)} workspace=#{workspace} worker_host=local error=#{inspect(reason)}")

        {:error, reason}
    end
  end

  defp run_contained_hook(command, workspace, issue_context, hook_name, worker_host) do
    run_hook(command, workspace, issue_context, hook_name, worker_host)
  end

  defp ignore_hook_failure(:ok), do: :ok
  defp ignore_hook_failure({:error, _reason}), do: :ok

  defp run_hook(command, workspace, issue_context, hook_name, nil) do
    timeout_ms = Config.settings!().hooks.timeout_ms

    Logger.info("Running workspace hook hook=#{hook_name} #{issue_log_context(issue_context)} workspace=#{workspace} worker_host=local")

    task = Task.async(fn -> run_local_hook(command, workspace, timeout_ms) end)

    case Task.await(task, :infinity) do
      :timeout ->
        Logger.warning("Workspace hook timed out hook=#{hook_name} #{issue_log_context(issue_context)} workspace=#{workspace} worker_host=local timeout_ms=#{timeout_ms}")

        {:error, {:workspace_hook_timeout, hook_name, timeout_ms}}

      cmd_result ->
        handle_hook_command_result(cmd_result, workspace, issue_context, hook_name)
    end
  end

  defp run_hook(command, workspace, issue_context, hook_name, worker_host) when is_binary(worker_host) do
    timeout_ms = Config.settings!().hooks.timeout_ms

    Logger.info("Running workspace hook hook=#{hook_name} #{issue_log_context(issue_context)} workspace=#{workspace} worker_host=#{worker_host}")

    case run_remote_command(worker_host, remote_enter_script(workspace) <> "\n" <> command, timeout_ms) do
      {:ok, cmd_result} ->
        handle_hook_command_result(cmd_result, workspace, issue_context, hook_name)

      {:error, {:workspace_hook_timeout, ^hook_name, _timeout_ms} = reason} ->
        {:error, reason}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp handle_hook_command_result({_output, 0}, _workspace, _issue_id, _hook_name) do
    :ok
  end

  defp handle_hook_command_result({:error, reason}, workspace, issue_context, hook_name) do
    Logger.warning("Workspace hook failed hook=#{hook_name} #{issue_log_context(issue_context)} workspace=#{workspace} status=#{inspect(reason)} output=\"\"")

    {:error, {:workspace_hook_failed, hook_name, reason, ""}}
  end

  defp handle_hook_command_result({output, status}, workspace, issue_context, hook_name) do
    output = sanitize_hook_output(output)

    Logger.warning("Workspace hook failed hook=#{hook_name} #{issue_log_context(issue_context)} workspace=#{workspace} status=#{status} output=#{inspect(output)}")

    {:error, {:workspace_hook_failed, hook_name, status, output}}
  end

  defp run_local_hook(command, workspace, timeout_ms) do
    case local_hook_shell() do
      nil ->
        {:error, :shell_not_found}

      shell ->
        Process.send_after(self(), :timeout, timeout_ms)

        port =
          Port.open({:spawn_executable, shell}, [
            :binary,
            :exit_status,
            :stderr_to_stdout,
            :hide,
            cd: workspace,
            args: ["-lc", command]
          ])

        collect_hook_output(port, [])
    end
  end

  defp collect_hook_output(port, output) do
    receive do
      {^port, {:data, chunk}} ->
        collect_hook_output(port, [output, chunk])

      {^port, {:exit_status, status}} ->
        {IO.iodata_to_binary(output), status}

      :timeout ->
        case Port.info(port, :os_pid) do
          nil ->
            :ok

          {:os_pid, pid} ->
            stop_local_hook(Integer.to_string(pid))
        end

        :timeout
    end
  end

  # Closing a BEAM port alone leaves the shell and its children running.
  # On Unix the port starts a new process group led by the shell.
  defp stop_local_hook(pid) do
    {program, args} =
      case :os.type() do
        {:unix, _} -> {"/bin/sh", ["-c", "kill -KILL -$1", "kill", pid]}
        {:win32, _} -> {Path.join(System.fetch_env!("SystemRoot"), "System32/taskkill.exe"), ["/F", "/T", "/PID", pid]}
      end

    case System.cmd(program, args, stderr_to_stdout: true) do
      {_, 0} -> :ok
      {_, status} -> Logger.warning("Failed to stop local workspace hook pid=#{pid} status=#{status}")
    end
  rescue
    error in [ErlangError, System.EnvError] ->
      Logger.warning("Failed to stop local workspace hook pid=#{pid} error=#{Exception.message(error)}")
  end

  defp local_hook_shell do
    Shell.find_posix_shell(["sh", "bash"])
  end

  # Output of a failed hook or SSH preparation reaches logs, exceptions and retry errors. Named values go
  # behind URL logins and bearer tokens on a folded line because they consume whole lines, and before other
  # token shapes because those can occur in a name. Truncation follows so a cut cannot leave part of a credential.
  defp sanitize_hook_output(output) do
    output
    |> IO.iodata_to_binary()
    |> redact_known_secrets()
    |> String.replace(~r/-----BEGIN [^\n]*PRIVATE KEY.*?(?:-----END [^\n]*|\z)/s, "[REDACTED]")
    |> String.replace(~r{(://)[^\s/]*@}, "\\1[REDACTED]@")
    |> String.replace(~r/bearer\s+[\w.~+\/=-]{8,}/i, "[REDACTED]")
    |> String.replace(credential_pattern(), "\\1\\4\\5[REDACTED]")
    |> Redactor.redact_text()
    |> truncate_hook_output()
    |> String.replace_invalid()
  end

  defp redact_known_secrets(output) do
    inherited = for {name, value} <- System.get_env(), name =~ ~r/#{@credential_words}/i, do: value

    [Config.settings!().tracker.api_key | inherited]
    |> Enum.reject(&(&1 in [nil, ""]))
    |> Enum.sort_by(&byte_size/1, :desc)
    |> Enum.reduce(output, &String.replace(&2, known_secret_pattern(&1), "[REDACTED]"))
  end

  # A short value such as `true` also occurs inside ordinary words.
  defp known_secret_pattern(secret) when byte_size(secret) < 8, do: ~r/(?<!\w)#{Regex.escape(secret)}(?!\w)/
  defp known_secret_pattern(secret), do: secret

  # Matches credentials in one pass from left to right, because separate passes could take away the quote that
  # ends another value. A value runs to the end of its line, because `env` prints values unquoted, and past
  # line breaks inside quoted values. The atomic group and (*SKIP) try each name once, which keeps a long run
  # of credential words linear.
  defp credential_pattern do
    name = ~S/(?>[\w.-]*?/ <> "(?i:#{@credential_words}))" <> ~S/[\w.-]*+/
    mark = ~S/["'\\]*+[ \t]*+(?:=>|[:=])[ \t]*+/
    string = ~S/"(?:[^"\\]++|\\.)*+"|'[^']*+'/
    quoted = "(?:\\$?(?:#{string}))?"

    # A list or object up to its own closing bracket, nested four deep. An unclosed one ends with its line. A
    # quoted label at the end of a line goes on with the indented line below.
    object = Enum.reduce(1..4, "(?!)", fn _depth, inner -> ~S/[{\[](?:[^{}\[\]"']++|/ <> "#{string}|#{inner})*+[}\\]]" end)
    value = "#{quoted}(?:#{object}|[= \\t]#{quoted}|[^\\n= \\t{\\[]++|[{\\[]|(?<=[\"']:|[\"']: |[\"']:\\r)\\n(?=[ \\t]))*+"

    # A YAML or JSON field with its value in the deeper lines or list items below. The field itself is empty or
    # opens a block, so the stack trace of a `TokenError: text` stays. Behind a `- ` a field starts two columns
    # further in, so its siblings stay as well. Behind a `{` or `,` every indented line below counts as deeper.
    block_field = ~S/((?:^([ \t]*)(- +)?|[{,][ \t]*+)["'\\]*+/ <> "(?:[Vv]alue|#{name})#{mark})"
    block = "(?:(?=[|>&!{#]|\\[(?!REDACTED\\]))(?!#{object})#{value})?" <> ~S/(?:\s*\n(?(2)\2)(?(3)[ ]{2})(?:[ \t]|- )[ \t]*+/ <> "#{value})+"

    # The `value` field of a name/value record is an assignment whatever its name. Behind other words only
    # `value=` counts, so `invalid value: text` stays. It ends at a space, so `value=3 err=text` keeps its error,
    # unless a credential name stands before it.
    record = ~S/(?:^|[{,])[ \t]*+(?:- +)?["'\\]*+[Vv]alue/ <> mark
    assignment = ~S/(?<!\w)[A-Z_][A-Z0-9_]*+=/
    flag = ~S/(?<![\w.-])(?=-)/ <> name <> ~S/[ \t]++/
    field = "(?i:#{@credential_words})" <> ~S/[\w.-]*+(*SKIP)(?:["']?[ \t]++[Vv]alue=|/ <> mark <> ")"
    inline = "([ \\t][Vv]alue=)(?:#{object}|#{string}|[^\\s\"'{\\[]++|[\"'{\\[][^\\n]*+)*+"

    ~r/#{block_field}#{block}|(#{record}|#{assignment}|#{flag}|#{field})#{value}|#{inline}/ms
  end

  defp truncate_hook_output(output) when byte_size(output) <= @max_hook_output_bytes, do: output
  defp truncate_hook_output(output), do: binary_part(output, 0, @max_hook_output_bytes) <> "... (truncated)"

  defp validate_workspace_path(workspace, nil) when is_binary(workspace) do
    expanded_workspace = Path.expand(workspace)
    expanded_root = Path.expand(Config.settings!().workspace.root)
    expanded_root_prefix = expanded_root <> "/"

    with {:ok, canonical_workspace} <- PathSafety.canonicalize(expanded_workspace),
         {:ok, canonical_root} <- PathSafety.canonicalize(expanded_root) do
      canonical_root_prefix = canonical_root <> "/"

      cond do
        canonical_workspace == canonical_root ->
          {:error, {:workspace_equals_root, canonical_workspace, canonical_root}}

        String.starts_with?(canonical_workspace <> "/", canonical_root_prefix) ->
          :ok

        String.starts_with?(expanded_workspace <> "/", expanded_root_prefix) ->
          {:error, {:workspace_symlink_escape, expanded_workspace, canonical_root}}

        true ->
          {:error, {:workspace_outside_root, canonical_workspace, canonical_root}}
      end
    else
      {:error, {:path_canonicalize_failed, path, reason}} ->
        {:error, {:workspace_path_unreadable, path, reason}}
    end
  end

  defp validate_workspace_path(workspace, worker_host)
       when is_binary(workspace) and is_binary(worker_host) do
    cond do
      String.trim(workspace) == "" ->
        {:error, {:workspace_path_unreadable, workspace, :empty}}

      String.contains?(workspace, ["\n", "\r", <<0>>]) ->
        {:error, {:workspace_path_unreadable, workspace, :invalid_characters}}

      true ->
        :ok
    end
  end

  @doc """
  Shell lines that enter `workspace` on an SSH host, or exit with status 1 unless it resolves to a
  directory below the configured workspace root.
  """
  @spec remote_enter_script(Path.t()) :: String.t()
  def remote_enter_script(workspace) when is_binary(workspace) do
    [
      remote_shell_assign("symphony_root", Config.settings!().workspace.root),
      remote_shell_assign("symphony_workspace", workspace),
      "symphony_root=$(cd \"$symphony_root\" && pwd -P) || exit 1",
      "cd \"$symphony_workspace\" || exit 1",
      "case \"$(pwd -P)\" in",
      "  \"${symphony_root%/}\"/?*) ;;",
      "  *) echo 'workspace is outside its root' >&2; exit 1 ;;",
      "esac"
    ]
    |> Enum.join("\n")
  end

  defp remote_shell_assign(variable_name, raw_path)
       when is_binary(variable_name) and is_binary(raw_path) do
    [
      "#{variable_name}=#{shell_escape(raw_path)}",
      "case \"$#{variable_name}\" in",
      "  '~') #{variable_name}=\"$HOME\" ;;",
      "  '~/'*) " <> variable_name <> "=\"$HOME/${" <> variable_name <> "#??}\" ;;",
      "esac"
    ]
    |> Enum.join("\n")
  end

  defp parse_remote_workspace_output(output) do
    lines = String.split(IO.iodata_to_binary(output), "\n", trim: true)

    payload =
      Enum.find_value(lines, fn line ->
        case String.split(line, "\t", parts: 3) do
          [@remote_workspace_marker, created, path] when created in ["0", "1"] and path != "" ->
            {created == "1", String.trim(path)}

          _ ->
            nil
        end
      end)

    case payload do
      {created?, workspace} when is_boolean(created?) and is_binary(workspace) ->
        {:ok, workspace, created?}

      _ ->
        {:error, {:workspace_prepare_failed, :invalid_output, sanitize_hook_output(output)}}
    end
  end

  defp run_remote_command(worker_host, script, timeout_ms)
       when is_binary(worker_host) and is_binary(script) and is_integer(timeout_ms) and timeout_ms > 0 do
    task =
      Task.async(fn ->
        SSH.run(worker_host, script, stderr_to_stdout: true)
      end)

    case Task.yield(task, timeout_ms) do
      {:ok, result} ->
        result

      nil ->
        Task.shutdown(task, :brutal_kill)
        {:error, {:workspace_hook_timeout, "remote_command", timeout_ms}}
    end
  end

  defp shell_escape(value) when is_binary(value) do
    "'" <> String.replace(value, "'", "'\"'\"'") <> "'"
  end

  defp worker_host_for_log(nil), do: "local"
  defp worker_host_for_log(worker_host), do: worker_host

  defp issue_context(%{id: issue_id, identifier: identifier}) do
    %{
      issue_id: issue_id,
      issue_identifier: identifier || "issue"
    }
  end

  defp issue_context(identifier) when is_binary(identifier) do
    %{
      issue_id: nil,
      issue_identifier: identifier
    }
  end

  defp issue_context(_identifier) do
    %{
      issue_id: nil,
      issue_identifier: "issue"
    }
  end

  defp issue_log_context(%{issue_id: issue_id, issue_identifier: issue_identifier}) do
    "issue_id=#{issue_id || "n/a"} issue_identifier=#{issue_identifier || "issue"}"
  end
end
