# From elixir/: mix run --no-start ../blood/check_catalog.exs /absolute/path/to/sympp
defmodule BloodCatalog do
  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Config, Health, Server, ToolCatalog}

  def check!(binary) do
    home = Path.join(System.tmp_dir!(), "sympp-catalog-" <> Base.url_encode64(:crypto.strong_rand_bytes(16)))
    File.mkdir!(home)

    try do
      database = Path.join(home, "ledger.sqlite3")
      init = request(1, "initialize", %{"protocolVersion" => "2025-03-26", "capabilities" => %{}, "clientInfo" => %{}})
      resources = request(3, "resources/list")
      requests = [init, request(2, "tools/list"), resources, request(4, "tools/call", %{"name" => ToolCatalog.health_tool()})]
      [initialized, catalog, listed, health] = run!(binary, home, database, requests)

      config = Config.default(database: database, source_revision: nil)
      {expected_init, server} = Server.handle_state(init, Server.new(config))
      {expected_resources, _} = Server.handle_state(resources, server)
      compare!("initialize", expected_init["result"], initialized)
      compare!("resources/list", expected_resources["result"], listed)

      compare!("tools/list fields", ["tools"], Map.keys(catalog))
      tools = Map.fetch!(catalog, "tools")
      expected = ToolCatalog.tool_specs()
      compare!("tool order", Enum.map(expected, & &1["name"]), Enum.map(tools, & &1["name"]))
      Enum.zip_with(expected, tools, fn spec, actual -> compare!(spec["name"], spec, actual) end)

      check_owner_rules!()
      compare!("health success", false, health["isError"])
      identity = get_in(health, ~w(structuredContent source mcp_contract))

      compare!(
        "health contract",
        %{
          "schema_version" => ToolCatalog.mcp_contract_schema_version(),
          "fingerprint" => Health.mcp_contract_fingerprint(tools)
        },
        identity
      )

      IO.puts("MCP catalog matches (#{length(tools)} tools, #{identity["fingerprint"]})")
    after
      File.rm_rf!(home)
    end
  end

  # The wire fingerprint includes the canonical owner gate, but the tool list
  # itself does not advertise it. Check the generated vector independently.
  defp check_owner_rules! do
    source = File.read!(Path.join(__DIR__, "mcp/catalog.blood"))
    pattern = ~r/pub fn owner_gated\([^)]*\) -> bool \{\s*let names: Vec<str> = (\[[^\]]*\])/
    [names] = Regex.run(pattern, source, capture: :all_but_first) || Mix.raise("Cannot read owner_gated names from mcp/catalog.blood")
    expected = Enum.filter(ToolCatalog.tools(), &ToolCatalog.owner_gated_call?(&1, %{}))
    compare!("owner-gated tools", Enum.sort(expected), Enum.sort(Jason.decode!(names)))
  end

  defp request(id, method, params \\ %{}), do: %{"jsonrpc" => "2.0", "id" => id, "method" => method, "params" => params}

  defp run!(binary, home, database, requests) do
    File.write!(Path.join(home, "requests"), Enum.map(requests, &[Jason.encode_to_iodata!(&1), "\n"]))

    # A file provides EOF to the stdio loop. Paths are separate arguments,
    # including when the checkout contains spaces.
    args = ["-i", "HOME=" <> home, "PATH=", "/bin/sh", "-c", ~S(exec "$1" sympp.mcp --database "$2" < requests), "check_catalog", binary, database]
    {wire, status} = System.cmd("/usr/bin/env", args, cd: home)
    if status != 0, do: Mix.raise("Native sympp.mcp exited with status #{status}")

    replies = wire |> String.split("\n", trim: true) |> Enum.map(&Jason.decode!/1)
    compare!("response count", length(requests), length(replies))

    Enum.zip_with(requests, replies, fn %{"id" => id, "method" => method}, reply ->
      case reply do
        %{"id" => ^id, "jsonrpc" => "2.0", "result" => result} when not is_map_key(reply, "error") -> result
        _ -> Mix.raise("Unexpected native reply to #{method}")
      end
    end)
  end

  defp compare!(field, expected, actual) when expected !== actual, do: Mix.raise("Native MCP catalog mismatch for #{field}")
  defp compare!(_, _, _), do: :ok
end

case System.argv() do
  [binary] -> BloodCatalog.check!(Path.expand(binary))
  _ -> Mix.raise("Usage: mix run --no-start ../blood/check_catalog.exs /path/to/sympp")
end
