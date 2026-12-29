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

  @spec open(pid() | nil, tuple(), list()) :: port()
  def open(nil, name, options), do: Port.open(name, options)

  def open(owner, name, options) do
    send(owner, {:open, self(), name, options})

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

      {:open, caller, name, options} ->
        result = open_port(name, options)
        send(caller, result)

        case result do
          {:opened, next} -> supervise(runner, next, caller, on_cancel)
          {:open_failed, _, _} -> supervise(runner, port, recipient, on_cancel)
        end

      {^port, _} = message when is_port(port) ->
        send(recipient, message)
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
