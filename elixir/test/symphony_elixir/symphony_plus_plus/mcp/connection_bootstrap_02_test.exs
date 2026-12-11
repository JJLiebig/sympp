Code.require_file("../../../support/symphony_plus_plus/mcp_case.exs", __DIR__)

defmodule SymphonyElixir.SymphonyPlusPlus.MCP.ConnectionBootstrap02Test do
  use SymphonyElixir.SymphonyPlusPlus.MCPCase

  alias SymphonyElixir.SymphonyPlusPlus.MCP.ToolCatalog

  test "the manifest declares every tool that requires ownership" do
    manifest = Path.expand("../../../../priv/symphony_plus_plus/mcp_contract.json", __DIR__)
    expected = manifest |> File.read!() |> Jason.decode!() |> get_in(["tool_sets", "owner_gated_tools"])

    assert expected == Enum.filter(ToolCatalog.tools(), &ToolCatalog.owner_gated_call?(&1, %{}))
  end

  test "tools list returns Codex-compatible top-level input schemas" do
    for tool <- ToolCatalog.tool_specs() do
      schema = Map.fetch!(tool, "inputSchema")

      assert schema["type"] == "object", "#{tool["name"]} inputSchema must be a top-level object"

      forbidden = Map.take(schema, @codex_forbidden_top_level_schema_keys)
      assert forbidden == %{}, "#{tool["name"]} has Codex-rejected top-level schema keys: #{inspect(Map.keys(forbidden))}"
    end
  end
end
