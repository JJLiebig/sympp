Code.require_file("../mcp_harness.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.MCPCase do
  @moduledoc false

  import ExUnit.Assertions

  alias SymphonyElixir.MCPHarness
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository, as: WorkRequestRepository

  def create_work_request!(repo, overrides) do
    assert {:ok, work_request} = WorkRequestRepository.create(repo, work_request_attrs(overrides))
    work_request
  end

  defp work_request_attrs(overrides) do
    defaults = %{
      id: "WR-MCP-#{System.unique_integer([:positive])}",
      title: "Improve WorkRequest intake",
      repo: "nextide/symphony-plus-plus",
      base_branch: "main",
      work_type: "feature",
      human_description: "Record the human outcome before slicing.",
      constraints: %{"allowed_paths" => ["elixir/lib"], "requires_secret" => false},
      desired_dispatch_shape: "single_package"
    }

    Enum.into(overrides, defaults)
  end

  def test_terminal(address), do: Terminal.from_meta(MCPHarness.herdr_meta(address))

  def restore_env(key, nil), do: System.delete_env(key)
  def restore_env(key, value), do: System.put_env(key, value)

  def sqlite_file_uri(path, query) do
    encoded_path =
      path
      |> String.replace("\\", "/")
      |> URI.encode(fn char -> URI.char_unreserved?(char) or char in [?/, ?:] end)

    "file:#{encoded_path}?#{query}"
  end

  defmacro __using__(_opts) do
    quote do
      use ExUnit.Case, async: false

      import Ecto.Query, only: [from: 2]
      import ExUnit.CaptureLog, only: [capture_log: 1]
      import unquote(__MODULE__), only: [create_work_request!: 2, restore_env: 2, sqlite_file_uri: 2, test_terminal: 1]

      alias SymphonyElixir.MCPHarness
      alias SymphonyElixir.SymphonyPlusPlus.MCP.Config
      alias SymphonyElixir.SymphonyPlusPlus.Ownership
      alias SymphonyElixir.SymphonyPlusPlus.Ownership.WorkedOn
      alias SymphonyElixir.SymphonyPlusPlus.Repo
      alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
      alias SymphonyElixir.TestSupport
      alias SymphonyElixir.WorkPackageFactory

      setup_all do
        database_path = WorkPackageFactory.database_path()

        start_supervised!({Repo, database: database_path, pool_size: 1})
        assert :ok = WorkPackageRepository.migrate(Repo)

        on_exit(fn -> File.rm(database_path) end)

        {:ok, repo: Repo}
      end
    end
  end
end
