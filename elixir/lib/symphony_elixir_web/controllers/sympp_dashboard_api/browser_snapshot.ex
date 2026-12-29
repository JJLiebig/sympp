defmodule SymphonyElixirWeb.SymppDashboardApi.BrowserSnapshot do
  @moduledoc false

  import Plug.Conn

  alias Plug.Conn
  alias Plug.Conn.Utils
  alias SymphonyElixir.SymphonyPlusPlus.DashboardCache

  @spec respond(Conn.t(), :ok | :stale, DashboardCache.browser_snapshot(), binary()) :: Conn.t()
  def respond(conn, status, snapshot, tag) do
    # The digest identifies the board, independent of generated_at and coding.
    # Bandit adds Vary: Accept-Encoding, including on 304. Prevent a second
    # negotiation (e.g. deflate) on identity responses with a weak validator.
    conn = put_resp_header(conn, "cache-control", "private, no-cache, no-transform")

    case encoding(conn) do
      :unacceptable ->
        send_resp(conn, 406, "")

      coding ->
        conn = conn |> put_resp_header("etag", "W/" <> tag) |> freshness(status)

        cond do
          unchanged?(conn, tag) -> send_resp(conn, 304, "")
          coding == :gzip -> send_json(put_resp_header(conn, "content-encoding", "gzip"), snapshot.gzip)
          true -> send_json(conn, snapshot.identity)
        end
    end
  end

  defp freshness(conn, :ok), do: conn
  defp freshness(conn, :stale), do: conn |> put_resp_header("x-sympp-board-refresh", "pending") |> put_resp_header("retry-after", "1")

  defp send_json(conn, body), do: conn |> put_resp_content_type("application/json") |> send_resp(200, body)

  defp unchanged?(conn, tag) do
    conn
    |> get_req_header("if-none-match")
    |> Enum.flat_map(&Utils.list/1)
    |> Enum.any?(&(&1 in ["*", tag, "W/" <> tag]))
  end

  defp encoding(conn) do
    weights =
      conn
      |> get_req_header("accept-encoding")
      |> Enum.flat_map(&Utils.list/1)
      |> Map.new(&weight/1)

    gzip = Map.get(weights, "gzip", Map.get(weights, "*", 0))
    identity = weights["identity"]

    cond do
      gzip > 0 and (is_nil(identity) or gzip >= identity) -> :gzip
      identity == 0 or (is_nil(identity) and weights["*"] == 0) -> :unacceptable
      true -> :identity
    end
  end

  defp weight(item) do
    case :binary.split(String.downcase(item, :ascii), ";") do
      [name] -> {name, 1}
      [name, params] -> {String.trim(name), quality(Utils.params(params)["q"])}
    end
  end

  defp quality(nil), do: 0

  defp quality(value) do
    case Float.parse(value) do
      {weight, rest} when rest in ["", "."] and weight >= 0 and weight <= 1 -> weight
      _invalid -> 0
    end
  end
end
