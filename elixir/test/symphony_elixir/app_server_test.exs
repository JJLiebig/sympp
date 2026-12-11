defmodule SymphonyElixir.AppServerTest do
  use SymphonyElixir.TestSupport

  test "app server rejects the workspace root and paths outside workspace root" do
    test_root =
      Path.join(
        System.tmp_dir!(),
        "symphony-elixir-app-server-cwd-guard-#{System.unique_integer([:positive])}"
      )

    try do
      workspace_root = Path.join(test_root, "workspaces")
      outside_workspace = Path.join(test_root, "outside")

      File.mkdir_p!(workspace_root)
      File.mkdir_p!(outside_workspace)

      write_workflow_file!(Workflow.workflow_file_path(),
        workspace_root: workspace_root
      )

      issue = %Issue{
        id: "issue-workspace-guard",
        identifier: "MT-999",
        title: "Validate workspace guard",
        description: "Ensure app-server refuses invalid cwd targets",
        state: "In Progress",
        url: "https://example.org/issues/MT-999",
        labels: ["backend"]
      }

      assert {:error, {:invalid_workspace_cwd, :workspace_root, _path}} =
               AppServer.run(workspace_root, "guard", issue)

      assert {:error, {:invalid_workspace_cwd, :outside_workspace_root, _path, _root}} =
               AppServer.run(outside_workspace, "guard", issue)
    after
      File.rm_rf(test_root)
    end
  end

  test "app server rejects symlink escape cwd paths under the workspace root" do
    if symlink_supported?() do
      test_root =
        Path.join(
          System.tmp_dir!(),
          "symphony-elixir-app-server-symlink-cwd-guard-#{System.unique_integer([:positive])}"
        )

      try do
        workspace_root = Path.join(test_root, "workspaces")
        outside_workspace = Path.join(test_root, "outside")
        symlink_workspace = Path.join(workspace_root, "MT-1000")

        File.mkdir_p!(workspace_root)
        File.mkdir_p!(outside_workspace)
        File.ln_s!(outside_workspace, symlink_workspace)

        write_workflow_file!(Workflow.workflow_file_path(),
          workspace_root: workspace_root
        )

        issue = %Issue{
          id: "issue-workspace-symlink-guard",
          identifier: "MT-1000",
          title: "Validate symlink workspace guard",
          description: "Ensure app-server refuses symlink escape cwd targets",
          state: "In Progress",
          url: "https://example.org/issues/MT-1000",
          labels: ["backend"]
        }

        canonical_symlink_workspace = Path.expand(symlink_workspace)

        assert {:error, {:invalid_workspace_cwd, :symlink_escape, ^canonical_symlink_workspace, _root}} =
                 AppServer.run(symlink_workspace, "guard", issue)
      after
        File.rm_rf(test_root)
      end
    end
  end
end
