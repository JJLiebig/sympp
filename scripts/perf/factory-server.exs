Code.eval_file(Path.join(__DIR__, "factory-seed.exs"))

:telemetry.attach(
  "perf-query",
  [:symphony_elixir, :symphony_plus_plus, :repo, :query],
  fn _, _, _, _ ->
    if Process.get(:perf_active), do: Process.put(:perf_queries, Process.get(:perf_queries, 0) + 1)
  end,
  nil
)

defmodule FactoryPerfPlug do
  def init(opts), do: opts

  def call(conn, _) do
    Process.put(:perf_active, true)
    Process.put(:perf_queries, 0)

    conn =
      Plug.Conn.register_before_send(conn, fn conn ->
        Plug.Conn.put_resp_header(conn, "x-perf-queries", Integer.to_string(Process.get(:perf_queries, 0)))
      end)

    SymphonyElixirWeb.Endpoint.call(conn, SymphonyElixirWeb.Endpoint.init([]))
  end
end

{:ok, _} = Bandit.start_link(plug: FactoryPerfPlug, ip: {127, 0, 0, 1}, port: String.to_integer(System.fetch_env!("PERF_PORT")))
IO.puts("PERF_READY")
Process.sleep(:infinity)
