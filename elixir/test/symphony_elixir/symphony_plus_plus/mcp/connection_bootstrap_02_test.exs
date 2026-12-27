defmodule SymphonyElixir.SymphonyPlusPlus.MCP.ConnectionBootstrap02Test do
  use ExUnit.Case, async: true

  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Health, ToolCatalog}

  @codex_forbidden_top_level_schema_keys ["oneOf", "anyOf", "allOf", "enum", "not"]

  test "the manifest declares every tool that requires ownership" do
    manifest = Path.expand("../../../../priv/symphony_plus_plus/mcp_contract.json", __DIR__)
    expected = manifest |> File.read!() |> Jason.decode!() |> get_in(["tool_sets", "owner_gated_tools"])

    assert expected == Enum.filter(ToolCatalog.tools(), &ToolCatalog.owner_gated_call?(&1, %{}))
  end

  test "help and catalog order do not change compatibility" do
    tools = ToolCatalog.tool_specs()
    edit = Enum.find(tools, &(&1["name"] == "edit_plan"))
    ops = ["inputSchema", "properties", "ops"]

    revised =
      edit
      |> Map.put("description", "New tool help")
      |> put_in(ops ++ ["description"], "New operation help")
      |> put_in(ops ++ ["items", "oneOf", Access.all(), "description"], "New variant help")
      |> update_in(ops ++ ["items", "oneOf"], &Enum.reverse/1)

    sync = Enum.find(tools, &(&1["name"] == "sync_pr"))
    number = ["inputSchema", "properties", "number", "anyOf"]

    revised_sync =
      sync
      |> put_in(number ++ [Access.at(0), "description"], "New number help")
      |> update_in(number, &Enum.reverse/1)

    reordered = [revised, revised_sync | Enum.reverse(tools -- [edit, sync])]
    assert Health.mcp_contract_fingerprint(reordered) == Health.mcp_contract_identity()["fingerprint"]

    stricter = put_in(sync, number ++ [Access.filter(&(&1["type"] == "integer")), "minimum"], 2)
    refute Health.mcp_contract_fingerprint([stricter]) == Health.mcp_contract_fingerprint([sync])
  end

  test "the description input, its constraints and tool access affect compatibility" do
    create = Enum.find(ToolCatalog.tool_specs(), &(&1["name"] == "create_work_request"))
    field = ["inputSchema", "properties", "description"]
    fingerprint = Health.mcp_contract_fingerprint([create])

    assert Health.mcp_contract_fingerprint([put_in(create, field ++ ["description"], "New help")]) == fingerprint
    refute Health.mcp_contract_fingerprint([put_in(create, field ++ ["minLength"], 1)]) == fingerprint
    refute Health.mcp_contract_fingerprint([update_in(create, ["inputSchema", "properties"], &Map.delete(&1, "description"))]) == fingerprint
    refute Health.mcp_contract_fingerprint([put_in(create, ["annotations", "readOnlyHint"], true)]) == fingerprint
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
