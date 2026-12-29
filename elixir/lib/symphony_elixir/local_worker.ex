defmodule SymphonyElixir.LocalWorker do
  @moduledoc false

  require Logger

  # Keep the supervised task as the owner throughout the attempt. It can stop a
  # shell even while the runner is blocked in a hook, initialization or a tool.
  @spec run((-> term())) :: :ok | no_return()
  def run(fun) do
    Process.flag(:trap_exit, true)
    owner = self()

    runner =
      spawn_link(fn ->
        Process.put(__MODULE__, owner)
        fun.()
      end)

    supervise(runner, nil, nil, nil)
  end

  @spec owner() :: pid() | nil
  def owner, do: Process.get(__MODULE__)

  @spec on_cancel((-> term()) | nil) :: :ok
  def on_cancel(callback) do
    if owner = owner() do
      send(owner, {:on_cancel, self(), callback})

      receive do
        {:registered, ^owner} -> :ok
      end
    else
      :ok
    end
  end

  # Keep the Unix process group leader alive until the runner decides whether
  # the protocol completed. The peer can exit with any status after its last
  # message. Separate an unterminated line and drain pending input until close.
  @launcher ~S"""
  marker=$1
  shift
  "$@"
  printf '\n%s:%d\n' "$marker" "$?"
  while IFS= read -r line; do :; done
  """

  @spec open_app_server(String.t(), String.t(), list()) :: port()
  def open_app_server(executable, command, options) do
    args = [~c"-lc", String.to_charlist(command)]

    case {owner(), :os.type()} do
      {owner, {:unix, _}} when is_pid(owner) ->
        marker = Base.encode16(:crypto.strong_rand_bytes(16))
        launch = ["-c", @launcher, "app-server", marker, executable | args]
        request_port(owner, {:spawn_executable, "/bin/sh"}, options ++ [args: launch], marker)

      {owner, _} ->
        open(owner, {:spawn_executable, String.to_charlist(executable)}, options ++ [args: args])
    end
  end

  @spec open(pid() | nil, tuple(), list()) :: port()
  def open(nil, name, options), do: Port.open(name, options)

  def open(owner, name, options), do: request_port(owner, name, options, nil)

  defp request_port(owner, name, options, marker) do
    send(owner, {:open, self(), name, options, marker})

    receive do
      {:opened, port} -> port
      {:open_failed, exception, stack} -> reraise exception, stack
    end
  end

  # The attempt runs one command at a time. Open and shutdown are serialized
  # here, so no command can start in the gap between cancellation and cleanup.
  defp supervise(runner, port, recipient, on_cancel) do
    receive do
      {:on_cancel, ^runner, callback} ->
        send(runner, {:registered, self()})
        supervise(runner, port, recipient, callback)

      {:open, caller, name, options, marker} ->
        result = open_port(name, options)
        send(caller, result)

        case result do
          {:opened, next} -> supervise(runner, next, {caller, marker}, on_cancel)
          {:open_failed, _, _} -> supervise(runner, port, recipient, on_cancel)
        end

      {^port, _} = message when is_port(port) ->
        forward(recipient, message)
        supervise(runner, port, recipient, on_cancel)

      {:EXIT, ^runner, :normal} ->
        :ok

      {:EXIT, ^runner, reason} ->
        stop(port)
        if on_cancel, do: on_cancel.()
        exit(reason)

      {:EXIT, parent, reason} when is_pid(parent) ->
        Process.exit(runner, :kill)
        stop(port)

        receive do
          {:EXIT, ^runner, _} ->
            if on_cancel, do: on_cancel.()
            exit(reason)
        end
    end
  end

  defp forward({recipient, marker}, {port, {:data, {:eol, <<marker::binary-size(32), ":", status::binary>>}}} = message) do
    case Integer.parse(status) do
      {code, ""} -> send(recipient, {port, {:exit_status, code}})
      _ -> send(recipient, message)
    end
  end

  defp forward({recipient, _}, message), do: send(recipient, message)

  # Preserve the caller's exception handling, including after_run on launch errors.
  defp open_port(name, options) do
    {:opened, Port.open(name, options)}
  rescue
    error -> {:open_failed, error, __STACKTRACE__}
  end

  @spec stop(port() | nil) :: :ok
  def stop(nil), do: :ok

  def stop(port) do
    case Port.info(port, :os_pid) do
      nil -> :ok
      {:os_pid, pid} -> stop_group(Integer.to_string(pid))
    end
  end

  # Closing a BEAM port alone leaves the shell and its children running.
  # On Unix the port starts a new process group led by the shell.
  defp stop_group(pid) do
    {program, args} =
      case :os.type() do
        {:unix, _} -> {"/bin/sh", ["-c", "kill -KILL -$1", "kill", pid]}
        {:win32, _} -> {Path.join(System.fetch_env!("SystemRoot"), "System32/taskkill.exe"), ["/F", "/T", "/PID", pid]}
      end

    case System.cmd(program, args, stderr_to_stdout: true) do
      {_, 0} -> :ok
      {_, status} -> Logger.warning("Failed to stop local command pid=#{pid} status=#{status}")
    end
  rescue
    error in [ErlangError, System.EnvError] ->
      Logger.warning("Failed to stop local command pid=#{pid} error=#{Exception.message(error)}")
  end
end
