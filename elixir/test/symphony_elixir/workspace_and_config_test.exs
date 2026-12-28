defmodule SymphonyElixir.WorkspaceAndConfigTest do
  use SymphonyElixir.TestSupport

  import ExUnit.CaptureLog

  test "workspace rejects symlink escapes under the configured root" do
    if symlink_supported?() do
      test_root = unique_tmp_path("symphony-elixir-workspace-symlink")

      try do
        workspace_root = Path.join(test_root, "workspaces")
        outside_root = Path.join(test_root, "outside")
        symlink_path = Path.join(workspace_root, "MT-SYM")

        File.mkdir_p!(workspace_root)
        File.mkdir_p!(outside_root)
        File.ln_s!(outside_root, symlink_path)

        write_workflow_file!(Workflow.workflow_file_path(), workspace_root: workspace_root)

        assert {:ok, canonical_outside_root} = SymphonyElixir.PathSafety.canonicalize(outside_root)
        assert {:ok, canonical_workspace_root} = SymphonyElixir.PathSafety.canonicalize(workspace_root)

        assert {:error, {:workspace_outside_root, ^canonical_outside_root, ^canonical_workspace_root}} =
                 Workspace.create_for_issue("MT-SYM")
      after
        File.rm_rf(test_root)
      end
    end
  end

  test "workspace canonicalizes symlinked workspace roots before creating issue directories" do
    if symlink_supported?() do
      test_root = unique_tmp_path("symphony-elixir-workspace-root-symlink")

      try do
        actual_root = Path.join(test_root, "actual-workspaces")
        linked_root = Path.join(test_root, "linked-workspaces")

        File.mkdir_p!(actual_root)
        File.ln_s!(actual_root, linked_root)

        write_workflow_file!(Workflow.workflow_file_path(), workspace_root: linked_root)

        assert {:ok, canonical_workspace} =
                 SymphonyElixir.PathSafety.canonicalize(Path.join(actual_root, "MT-LINK"))

        assert {:ok, workspace} = Workspace.create_for_issue("MT-LINK")
        assert workspace == canonical_workspace
        assert File.dir?(workspace)
      after
        File.rm_rf(test_root)
      end
    end
  end

  test "workspace remove rejects the workspace root itself with a distinct error" do
    workspace_root =
      Path.join(
        System.tmp_dir!(),
        "symphony-elixir-workspace-root-remove-#{System.unique_integer([:positive])}"
      )

    try do
      File.mkdir_p!(workspace_root)
      write_workflow_file!(Workflow.workflow_file_path(), workspace_root: workspace_root)

      assert {:ok, canonical_workspace_root} =
               SymphonyElixir.PathSafety.canonicalize(workspace_root)

      assert {:error, {:workspace_equals_root, ^canonical_workspace_root, ^canonical_workspace_root}, ""} =
               Workspace.remove(workspace_root)
    after
      File.rm_rf(workspace_root)
    end
  end

  test "run hooks refuse a workspace that setup replaced with a link outside the root" do
    if symlink_supported?() do
      %{root: root, outside: outside} = containment_fixture!()
      # The system follows "jump" before "..", so "jump/../checkout" is outside/checkout.
      File.mkdir_p!(Path.join(outside, "nested"))
      File.mkdir_p!(Path.join(outside, "checkout"))
      File.ln_s!(Path.join(outside, "nested"), Path.join(root, "jump"))
      # Going up from a missing directory or a file fails, so such a link must not lead to MT-KEEP.
      File.mkdir_p!(Path.join(root, "MT-KEEP"))
      File.write!(Path.join(root, "file"), "")

      for {identifier, target, reason} <- [
            {"MT-OUT", outside, :workspace_symlink_escape},
            {"MT-NESTED", "jump/../checkout", :workspace_symlink_escape},
            {"MT-LOOP", "MT-LOOP", :workspace_path_unreadable},
            {"MT-GONE", "gone/../MT-KEEP", :workspace_path_unreadable},
            {"MT-FILE", "file/../MT-KEEP", :workspace_path_unreadable}
          ] do
        write_workflow_file!(Workflow.workflow_file_path(),
          workspace_root: root,
          hook_after_create: replace_with_link(target),
          hook_before_run: "touch before_run",
          hook_after_run: "touch after_run"
        )

        assert {:ok, workspace} = Workspace.create_for_issue(identifier)
        assert {:error, {^reason, ^workspace, _detail}} = Workspace.run_before_run_hook(workspace, identifier)
        assert :ok = Workspace.run_after_run_hook(workspace, identifier)
        assert :ok = Workspace.remove_issue_workspaces(identifier)
      end

      assert File.dir?(Path.join(root, "MT-KEEP"))
      assert Enum.sort(File.ls!(outside)) == ["checkout", "nested"]
      assert File.ls!(Path.join(outside, "checkout")) == []
    end
  end

  describe "on an SSH worker" do
    setup do
      home = unique_tmp_path("symphony-elixir-ssh-home")
      File.mkdir_p!(home)
      on_exit(fn -> File.rm_rf(home) end)
      if posix?(), do: install_local_ssh_peer!(home)
      {:ok, home: home}
    end

    test "hooks and the agent run inside a workspace under a linked root in the remote home", %{home: home} do
      if posix?() do
        %{root: root, base: base} = containment_fixture!()
        File.ln_s!(root, Path.join(home, "work"))
        # Earlier versions created remote workspaces in a directory named "~".
        earlier_work = Path.join(home, "~/work/MT-1/unpushed")
        File.mkdir_p!(Path.dirname(earlier_work))
        File.write!(earlier_work, "keep")
        configure_remote_markers!("~/work", Path.join(base, "removed"), "touch after_create")

        assert {:ok, workspace} = Workspace.create_for_issue("MT-1", "worker")
        assert {:ok, ^workspace} = SymphonyElixir.PathSafety.canonicalize(Path.join(root, "MT-1"))
        assert :ok = Workspace.run_before_run_hook(workspace, "MT-1", "worker")
        assert {:error, _agent_exited} = AppServer.start_session(workspace, worker_host: "worker")
        assert :ok = Workspace.run_after_run_hook(workspace, "MT-1", "worker")
        assert Enum.sort(File.ls!(workspace)) == ["after_create", "after_run", "agent", "before_run"]

        assert :ok = Workspace.remove_issue_workspaces("MT-1", "worker")
        assert File.read!(Path.join(base, "removed")) =~ workspace
        refute File.exists?(workspace)
        assert File.read!(earlier_work) == "keep"
      end
    end

    test "a workspace that resolves to the root or outside it is refused before any hook" do
      if posix?() do
        %{root: root, outside: outside, base: base} = containment_fixture!()
        File.ln_s!(outside, Path.join(root, "MT-LINK"))
        configure_remote_markers!(root, Path.join(base, "removed"), "touch after_create")

        for identifier <- ["MT-LINK", ".", ".."] do
          assert {:error, {:workspace_prepare_failed, "worker", 1, output}} =
                   Workspace.create_for_issue(identifier, "worker")

          assert output =~ "outside its root"
          assert :ok = Workspace.remove_issue_workspaces(identifier, "worker")
        end

        assert Enum.sort(File.ls!(base)) == ["outside", "workspaces"]
        assert File.ls!(outside) == []
      end
    end

    test "run hooks and the agent refuse a workspace that setup replaced with a link outside the root" do
      if posix?() do
        %{root: root, outside: outside, base: base} = containment_fixture!()
        configure_remote_markers!(root, Path.join(base, "removed"), replace_with_link(outside))

        assert {:ok, workspace} = Workspace.create_for_issue("MT-SWAP", "worker")

        assert {:error, {:workspace_hook_failed, "before_run", 1, output}} =
                 Workspace.run_before_run_hook(workspace, "MT-SWAP", "worker")

        assert output =~ "outside its root"
        assert {:error, _launch_refused} = AppServer.start_session(workspace, worker_host: "worker")
        assert :ok = Workspace.run_after_run_hook(workspace, "MT-SWAP", "worker")
        assert File.ls!(outside) == []
      end
    end
  end

  test "an agent that replaces its workspace with a link outside the root gets no further turn" do
    if posix?() do
      home = unique_tmp_path("symphony-elixir-ssh-home")
      File.mkdir_p!(home)
      on_exit(fn -> File.rm_rf(home) end)
      install_local_ssh_peer!(home)

      for worker_host <- [nil, "worker"] do
        %{root: root, outside: outside, base: base} = containment_fixture!()
        turns = Path.join(base, "turns")
        peer = Path.join(base, "agent.sh")

        # Stands in for the agent: answers the protocol and swaps its directory during a turn.
        File.write!(peer, """
        while read -r request; do
          case "$request" in
            *'"initialize"'*) echo '{"id":1,"result":{}}' ;;
            *thread/start*) echo '{"id":2,"result":{"thread":{"id":"thread"}}}' ;;
            *turn/start*)
              echo turn >> '#{turns}'
              #{replace_with_link(outside)}
              echo '{"id":3,"result":{"turn":{"id":"turn"}}}'
              echo '{"method":"turn/completed","params":{"turn":{"status":"completed"}}}'
              ;;
          esac
        done
        """)

        write_workflow_file!(Workflow.workflow_file_path(), workspace_root: root, codex_command: "sh '#{peer}'")
        issue = %Issue{id: "issue", identifier: "MT-TURN", title: "Continue", state: "In Progress"}

        assert_raise RuntimeError, ~r/workspace_symlink_escape|outside its root/, fn ->
          SymphonyElixir.AgentRunner.run(issue, nil,
            worker_host: worker_host,
            max_turns: 2,
            issue_state_fetcher: fn _ids -> {:ok, [issue]} end
          )
        end

        assert File.read!(turns) == "turn\n"
      end
    end
  end

  if match?({:unix, _}, :os.type()) do
    @tag :tmp_dir
    test "a timed out hook releases the workspace even with a blocked child", %{tmp_dir: root} do
      {"", 0} = System.cmd("mkfifo", ["signal", "gate"], cd: root)

      # Both shells hold the writer. The reader sees EOF only when both have stopped.
      reader = Port.open({:spawn_executable, System.find_executable("cat")}, [:binary, :exit_status, cd: root, args: ["signal"]])

      write_workflow_file!(Workflow.workflow_file_path(),
        workspace_root: root,
        hook_timeout_ms: 500,
        hook_after_create: """
        exec 3>../signal
        sh -c 'echo ready >&3; read line < ../gate'
        echo late > written
        """
      )

      assert {:error, {:workspace_hook_timeout, "after_create", 500}} = Workspace.create_for_issue("MT-TIMEOUT")
      assert_receive {^reader, {:data, "ready\n"}}, 1_000
      assert_receive {^reader, {:exit_status, 0}}, 1_000
    end
  end

  test "workspace does not rerun after_create hook while one is in flight" do
    test_root =
      Path.join(
        System.tmp_dir!(),
        "symphony-elixir-workspace-hook-in-flight-#{System.os_time(:nanosecond)}"
      )

    try do
      workspace_root = Path.join(test_root, "workspaces")
      counter = Path.join(test_root, "after_create.count")
      gate = Path.join(test_root, "after_create.release")

      File.mkdir_p!(test_root)

      write_workflow_file!(Workflow.workflow_file_path(),
        workspace_root: workspace_root,
        hook_timeout_ms: 5_000,
        hook_after_create: "echo call >> #{shell_path(counter)}\nwhile [ ! -f #{shell_path(gate)} ]; do sleep 0.05; done"
      )

      task = Task.async(fn -> Workspace.create_for_issue("MT-CONCURRENT") end)
      assert_eventually(fn -> File.exists?(counter) end)

      workspace = Path.join(workspace_root, "MT-CONCURRENT")
      assert {:ok, canonical_workspace} = SymphonyElixir.PathSafety.canonicalize(workspace)
      assert {:ok, ^canonical_workspace} = Workspace.create_for_issue("MT-CONCURRENT")

      File.write!(gate, "go")
      assert {:ok, ^canonical_workspace} = Task.await(task, 5_000)

      assert File.read!(counter) |> String.trim() |> String.split("\n") |> length() == 1
    after
      File.rm_rf(test_root)
    end
  end

  test "workspace failed after_create retry is claimed once" do
    test_root =
      Path.join(
        System.tmp_dir!(),
        "symphony-elixir-workspace-hook-retry-claim-#{System.os_time(:nanosecond)}"
      )

    try do
      workspace_root = Path.join(test_root, "workspaces")
      counter = Path.join(test_root, "after_create.count")
      block_retry = Path.join(test_root, "block_retry")
      gate = Path.join(test_root, "after_create.release")

      File.mkdir_p!(test_root)

      write_workflow_file!(Workflow.workflow_file_path(),
        workspace_root: workspace_root,
        hook_timeout_ms: 5_000,
        hook_after_create: "echo call >> #{shell_path(counter)}\nif [ -f #{shell_path(block_retry)} ]; then while [ ! -f #{shell_path(gate)} ]; do sleep 0.05; done; fi\nexit 17"
      )

      assert {:error, {:workspace_hook_failed, "after_create", 17, _output}} =
               Workspace.create_for_issue("MT-RETRY-CLAIM")

      File.write!(block_retry, "block")

      first_retry = Task.async(fn -> Workspace.create_for_issue("MT-RETRY-CLAIM") end)
      assert_eventually(fn -> after_create_call_count(counter) == 2 end)
      second_retry = Task.async(fn -> Workspace.create_for_issue("MT-RETRY-CLAIM") end)

      workspace = Path.join(workspace_root, "MT-RETRY-CLAIM")
      assert {:ok, canonical_workspace} = SymphonyElixir.PathSafety.canonicalize(workspace)
      assert {:ok, ^canonical_workspace} = Task.await(second_retry, 5_000)

      File.write!(gate, "go")

      assert {:error, {:workspace_hook_failed, "after_create", 17, _output}} =
               Task.await(first_retry, 5_000)

      assert after_create_call_count(counter) == 2
    after
      File.rm_rf(test_root)
    end
  end

  test "failed hook output keeps diagnostics without repeating credentials" do
    workspace_root = unique_tmp_path("symphony-elixir-hook-output")
    env = %{"HOOK_TEST_TOKEN" => "sentinel-inherited", "HOOK_TEST_DB_PASS" => "s3nt1", "HOOK_TEST_TRACKER" => "sentinel-tracker"}
    System.put_env(env)

    on_exit(fn ->
      Enum.each(env, fn {name, _value} -> System.delete_env(name) end)
      File.rm_rf(workspace_root)
    end)

    # Every credential contains "sentinel" or "s3nt1"; none has a recognizable token prefix.
    write_workflow_file!(Workflow.workflow_file_path(),
      workspace_root: workspace_root,
      tracker_api_key: "$HOOK_TEST_TRACKER",
      hook_after_create: """
      cat <<'EOF'
      fetching dependencies
      DATABASE_DSN=sentinel one two
      declare -x SETTINGS="first
      sentinel second"
      CONFIG='
      host: sentinel
      password:
        third'
      + MODE=ci DEPLOY_KEY='first
      sentinel' ./deploy
      {"apiKey": "sentinel", "n": 1}
      db_password: sentinel
      > Authorization: Basic sentinel
      > Cookie: session=sentinel
      + docker login --username ci --password sentinel registry.example.test
      + MODE=ci login --password 'first
      sentinel' registry.example.test
      + migrate --db-pass sentinel
      - name: SMTP_PASS
        optional: false
        value: sentinel
      - {"value": "sentinel", "name": "SMTP_PASS"}
      {"region": "north", "credentials": {"user": "sentinel",
        "account": "sentinel"}}
      {"token": "sentinel", "credentials": {"user": "sentinel",
        "account": "sentinel"}}
      {"token": "sentinel", "credentials":
        {"user": "sentinel"}}
      {"credentials": {"user": "sentinel"}}
        dependency missing
      raw_secret_key: |
        sentinel
      > Authorization: Bearer
        sentinel-folded
      level=debug name=SMTP_PASS value=sentinel
      level=debug value=sentinel name=SMTP_PASS
      Name=SMTP_PASS Value=sentinel
      level=debug Value="sentinel sentinel" name=DATABASE_DSN
      level=error value=3 err="connection refused"
      api_key: |
        sentinel

        sentinel
      port: 5432
      smtp_password: # rotated weekly
          sentinel
      "credentials": {
        "user": "sentinel"
      }
      secret:
      - sentinel
      - OTHER='first
      sentinel'
      zone: east
      fatal: unable to access 'https://user:sentinel+A=@example.test/repo.git/'
      -----BEGIN PRIVATE KEY-----
      sentinel
      -----END PRIVATE KEY-----
      EOF
      printf 'password: %s\n  lockfile missing\n' "$HOOK_TEST_TOKEN"
      echo "received $HOOK_TEST_TOKEN $HOOK_TEST_TRACKER user:$HOOK_TEST_DB_PASS"
      echo "error: lockfile is out of date (é)"
      head -c 9000 /dev/zero | tr '\\0' .
      exit 17
      """
    )

    issue = %Issue{id: "issue-hook-output", identifier: "MT-HOOK-OUTPUT", title: "Hook output", state: "Todo"}

    log =
      capture_log(fn ->
        error = assert_raise RuntimeError, fn -> SymphonyElixir.AgentRunner.run(issue) end
        send(self(), {:message, error.message})
      end)

    assert_received {:message, message}

    for text <- [log, message] do
      refute text =~ ~r/sentinel|s3nt1/
      assert text =~ "after_create"
      assert text =~ "17"
      assert text =~ "fetching dependencies"
      assert text =~ "DATABASE_DSN=[REDACTED]"
      assert text =~ "north"
      assert text =~ "connection refused"
      assert text =~ "lockfile missing"
      assert text =~ "dependency missing"
      assert text =~ "port: 5432"
      assert text =~ "zone: east"
      assert text =~ "@example.test/repo.git/"
      assert text =~ "error: lockfile is out of date (é)"
      assert text =~ "(truncated)"
    end
  end

  test "failed SSH workspace preparation and checks keep diagnostics without repeating credentials" do
    if posix?() do
      bin = unique_tmp_path("symphony-elixir-fake-ssh")
      path = System.get_env("PATH")
      File.mkdir_p!(bin)

      on_exit(fn ->
        System.put_env("PATH", path)
        File.rm_rf(bin)
      end)

      System.put_env("PATH", bin <> ":" <> path)

      # The second peer exits cleanly without the workspace line that preparation expects.
      for status <- [17, 0] do
        File.write!(Path.join(bin, "ssh"), "#!/bin/sh\nprintf 'disk full\\nsecret:\\n  sentinel\\n'\nexit #{status}\n")
        File.chmod!(Path.join(bin, "ssh"), 0o755)

        assert {:error, reason} = Workspace.create_for_issue("MT-SSH-PREPARE", "build.example.test")
        assert elem(reason, 0) == :workspace_prepare_failed
        assert inspect(reason) =~ "disk full"
        refute inspect(reason) =~ "sentinel"

        if status == 17 do
          assert {:error, {:workspace_check_failed, "build.example.test", 17, output}} =
                   Workspace.check_containment("/workspaces/MT-SSH-PREPARE", "build.example.test")

          assert output =~ "disk full"
          refute output =~ "sentinel"
        end
      end
    end
  end

  test "path safety returns errors for invalid path segments" do
    invalid_segment = String.duplicate("a", 300)
    path = Path.join(System.tmp_dir!(), invalid_segment)
    expanded_path = Path.expand(path)

    assert {:error, {:path_canonicalize_failed, ^expanded_path, :enametoolong}} =
             SymphonyElixir.PathSafety.canonicalize(path)
  end

  test "path safety does not reject valid Windows unicode segments by byte length" do
    if match?({:win32, _}, :os.type()) do
      unicode_segment = String.duplicate("ü", 200)
      path = Path.join(System.tmp_dir!(), unicode_segment)
      expanded_path = Path.expand(path)

      assert {:ok, ^expanded_path} = SymphonyElixir.PathSafety.canonicalize(path)
    end
  end

  test "path safety rejects Windows segments beyond UTF-16 code unit limits" do
    if match?({:win32, _}, :os.type()) do
      invalid_segment = String.duplicate("😀", 200)
      path = Path.join(System.tmp_dir!(), invalid_segment)
      expanded_path = Path.expand(path)

      assert {:error, {:path_canonicalize_failed, ^expanded_path, :enametoolong}} =
               SymphonyElixir.PathSafety.canonicalize(path)
    end
  end

  defp posix?, do: not match?({:win32, _}, :os.type())

  defp containment_fixture! do
    base = unique_tmp_path("symphony-elixir-containment")
    root = Path.join(base, "workspaces")
    outside = Path.join(base, "outside")
    File.mkdir_p!(root)
    File.mkdir_p!(outside)
    on_exit(fn -> File.rm_rf(base) end)
    %{base: base, root: root, outside: outside}
  end

  defp replace_with_link(target) do
    "workspace=$(pwd -P) && cd .. && rmdir \"$workspace\" && ln -s '#{target}' \"$workspace\""
  end

  defp configure_remote_markers!(root, removed_log, after_create) do
    write_workflow_file!(Workflow.workflow_file_path(),
      workspace_root: root,
      hook_after_create: after_create,
      hook_before_run: "touch before_run",
      hook_after_run: "touch after_run",
      hook_before_remove: "pwd -P >> #{shell_path(removed_log)}",
      # Reads one request before it exits, so the session never writes to a closed port.
      codex_command: "sh -c 'touch agent; read -r _request'"
    )
  end

  # Stands in for ssh: runs the remote command, its last argument, on this machine in `home`.
  defp install_local_ssh_peer!(home) do
    bin = unique_tmp_path("symphony-elixir-ssh-peer")
    ssh = Path.join(bin, "ssh")
    path = System.get_env("PATH")
    File.mkdir_p!(bin)
    File.write!(ssh, "#!/bin/sh\nfor command; do :; done\nexport HOME=#{shell_path(home)}\ncd && exec sh -c \"$command\"\n")
    File.chmod!(ssh, 0o755)
    System.put_env("PATH", bin <> ":" <> path)

    on_exit(fn ->
      System.put_env("PATH", path)
      File.rm_rf(bin)
    end)
  end

  defp assert_eventually(fun, attempts_remaining \\ 100)

  defp assert_eventually(_fun, 0), do: flunk("condition was not met before timeout")

  defp assert_eventually(fun, attempts_remaining) when is_function(fun, 0) do
    if fun.() do
      :ok
    else
      Process.sleep(20)
      assert_eventually(fun, attempts_remaining - 1)
    end
  end

  defp after_create_call_count(path) do
    if File.exists?(path) do
      path
      |> File.read!()
      |> String.trim()
      |> String.split("\n", trim: true)
      |> length()
    else
      0
    end
  end
end
