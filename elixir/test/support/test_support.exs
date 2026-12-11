defmodule SymphonyElixir.TestSupport do
  @workflow_prompt "You are an agent for this repository."

  defmacro __using__(_opts) do
    quote do
      use ExUnit.Case

      alias SymphonyElixir.AgentRunner
      alias SymphonyElixir.Codex.AppServer
      alias SymphonyElixir.Linear.Client
      alias SymphonyElixir.Linear.Issue
      alias SymphonyElixir.StatusDashboard
      alias SymphonyElixir.Workflow
      alias SymphonyElixir.Workspace

      import SymphonyElixir.TestSupport,
        only: [
          write_workflow_file!: 1,
          write_workflow_file!: 2,
          stop_default_http_server: 0,
          shell_path: 1,
          symlink_supported?: 0,
          unique_tmp_path: 1
        ]

      setup do
        workflow_root = unique_tmp_path("symphony-elixir-workflow")

        File.mkdir_p!(workflow_root)
        workflow_file = Path.join(workflow_root, "WORKFLOW.md")
        write_workflow_file!(workflow_file)
        {:ok, _started} = Application.ensure_all_started(:symphony_elixir)
        Workflow.set_workflow_file_path(workflow_file)
        if Process.whereis(SymphonyElixir.WorkflowStore), do: SymphonyElixir.WorkflowStore.force_reload()
        stop_default_http_server()

        on_exit(fn ->
          Application.delete_env(:symphony_elixir, :workflow_file_path)
          Application.delete_env(:symphony_elixir, :server_port_override)
          Application.delete_env(:symphony_elixir, :memory_tracker_issues)
          Application.delete_env(:symphony_elixir, :memory_tracker_recipient)
          File.rm_rf(workflow_root)
        end)

        :ok
      end
    end
  end

  def write_workflow_file!(path, overrides \\ []) do
    workflow = workflow_content(overrides)
    File.write!(path, workflow)

    if Process.whereis(SymphonyElixir.WorkflowStore) do
      try do
        SymphonyElixir.WorkflowStore.force_reload()
      catch
        :exit, _reason -> :ok
      end
    end

    :ok
  end

  def symlink_supported? do
    test_root = unique_tmp_path("symphony-elixir-symlink-capability")

    try do
      target = Path.join(test_root, "target")
      link = Path.join(test_root, "link")

      File.mkdir_p!(target)

      case File.ln_s(target, link) do
        :ok -> true
        {:error, reason} when reason in [:eperm, :eacces, :enotsup] -> false
        {:error, reason} -> raise File.LinkError, reason: reason, existing: target, new: link
      end
    after
      File.rm_rf(test_root)
    end
  end

  def shell_path(path) when is_binary(path) do
    path
    |> Path.expand()
    |> windows_bash_path()
    |> shell_escape()
  end

  def unique_tmp_path(prefix) when is_binary(prefix) do
    Path.join(System.tmp_dir!(), unique_tmp_segment(prefix))
  end

  def git_repo_fixture!(base_branch, opts \\ []) when is_binary(base_branch) do
    prefix = Keyword.get(opts, :prefix, "sympp-git-fixture")
    root = unique_tmp_path(prefix)
    origin = Path.join(root, "origin.git")
    repo_root = Path.join(root, "repo")

    File.mkdir_p!(root)
    git!(root, ["init", "--bare", origin])
    git!(root, ["init", repo_root])
    git!(repo_root, ["checkout", "-b", base_branch])
    git!(repo_root, ["config", "user.email", "sympp@example.com"])
    git!(repo_root, ["config", "user.name", "Symphony Test"])
    File.write!(Path.join(repo_root, "README.md"), "# fixture\n")
    git!(repo_root, ["add", "README.md"])
    git!(repo_root, ["commit", "-m", "Initial commit"])
    git!(repo_root, ["remote", "add", "origin", origin])
    git!(repo_root, ["push", "-u", "origin", base_branch])

    ExUnit.Callbacks.on_exit(fn -> File.rm_rf(root) end)

    %{root: root, origin: origin, repo_root: repo_root}
  end

  def git_output!(cwd, args), do: git!(cwd, args)

  def git_repo_with_origin_fixture!(origin, opts \\ []) when is_binary(origin) do
    prefix = Keyword.get(opts, :prefix, "sympp-git-origin-fixture")
    repo_root = unique_tmp_path(prefix)

    File.mkdir_p!(repo_root)
    git!(repo_root, ["init", "-q"])
    git!(repo_root, ["remote", "add", "origin", origin])

    ExUnit.Callbacks.on_exit(fn -> File.rm_rf(repo_root) end)

    repo_root
  end

  def stop_default_http_server do
    case Enum.find(Supervisor.which_children(SymphonyElixir.Supervisor), fn
           {SymphonyElixir.HttpServer, _pid, _type, _modules} -> true
           _child -> false
         end) do
      {SymphonyElixir.HttpServer, pid, _type, _modules} when is_pid(pid) ->
        :ok = Supervisor.terminate_child(SymphonyElixir.Supervisor, SymphonyElixir.HttpServer)

        if Process.alive?(pid) do
          Process.exit(pid, :normal)
        end

        :ok

      _ ->
        :ok
    end
  end

  defp unique_tmp_segment(prefix) do
    id = "#{System.pid()}-#{System.os_time(:nanosecond)}-#{System.unique_integer([:positive])}"
    safe_id = String.replace(id, ~r/[^A-Za-z0-9_.-]/, "-")
    "#{prefix}-#{safe_id}"
  end

  defp workflow_content(overrides) do
    config = %{
      tracker: %{
        kind: "linear",
        api_key: Keyword.get(overrides, :tracker_api_token, "token"),
        project_slug: Keyword.get(overrides, :tracker_project_slug, "project"),
        active_states: Keyword.get(overrides, :tracker_active_states, ["Todo", "In Progress"]),
        terminal_states: Keyword.get(overrides, :tracker_terminal_states, ["Closed", "Cancelled", "Canceled", "Duplicate", "Done"])
      },
      workspace: %{root: Keyword.get(overrides, :workspace_root, Path.join(System.tmp_dir!(), "symphony_workspaces"))},
      worker: %{ssh_hosts: Keyword.get(overrides, :worker_ssh_hosts, [])},
      codex: %{
        command: Keyword.get(overrides, :codex_command, "codex app-server"),
        approval_policy: Keyword.get(overrides, :codex_approval_policy, %{reject: %{sandbox_approval: true, rules: true, mcp_elicitations: true}}),
        turn_timeout_ms: Keyword.get(overrides, :codex_turn_timeout_ms, 3_600_000),
        stall_timeout_ms: Keyword.get(overrides, :codex_stall_timeout_ms, 300_000)
      },
      hooks: %{
        after_create: Keyword.get(overrides, :hook_after_create),
        before_remove: Keyword.get(overrides, :hook_before_remove),
        timeout_ms: Keyword.get(overrides, :hook_timeout_ms, 60_000)
      },
      observability: %{dashboard_enabled: Keyword.get(overrides, :observability_enabled, true)}
    }

    "---\n#{Jason.encode!(config)}\n---\n#{Keyword.get(overrides, :prompt, @workflow_prompt)}\n"
  end

  defp windows_bash_path(<<drive::binary-size(1), ":", rest::binary>>) do
    if match?({:win32, _}, :os.type()) do
      "/#{String.downcase(drive)}#{String.replace(rest, "\\", "/")}"
    else
      <<drive::binary, ":", rest::binary>>
    end
  end

  defp windows_bash_path(path), do: String.replace(path, "\\", "/")

  defp git!(cwd, args) do
    git =
      System.find_executable("git") ||
        ExUnit.Assertions.flunk("git executable is required for worktree lifecycle tests")

    {output, status} = System.cmd(git, ["-C", cwd | args], stderr_to_stdout: true)

    if status != 0 do
      ExUnit.Assertions.flunk("git #{Enum.join(args, " ")} failed with #{status}: #{output}")
    end

    output
  end

  defp shell_escape(value) do
    "'" <> String.replace(value, "'", "'\"'\"'") <> "'"
  end
end
