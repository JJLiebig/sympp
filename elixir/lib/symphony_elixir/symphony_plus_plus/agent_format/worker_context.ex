defmodule SymphonyElixir.SymphonyPlusPlus.AgentFormat.WorkerContext do
  @moduledoc false

  alias SymphonyElixir.SymphonyPlusPlus.AgentFormat.Toon
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Artifact
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor

  @redacted "[REDACTED]"
  @payload_key_limit 20
  @sensitive_agent_suffixes [
    "_access_key",
    "_api_key",
    "_apikey",
    "_authorization",
    "_credential",
    "_handoff",
    "_password",
    "_secret",
    "_token",
    "_verifier"
  ]
  @sensitive_agent_keys MapSet.new([
                          "access_key",
                          "api_key",
                          "apikey",
                          "authorization",
                          "aws_access_key_id",
                          "bearer",
                          "claim_lease_id",
                          "claim_secret",
                          "client_secret",
                          "credential",
                          "grant_verifier",
                          "handoff",
                          "password",
                          "private_key",
                          "private_payload",
                          "proof_hash",
                          "raw_secret",
                          "refresh_token",
                          "secret",
                          "secret_hash",
                          "secret_key",
                          "security_token",
                          "session_token",
                          "token",
                          "verifier",
                          "work_key",
                          "work_key_secret"
                        ])

  @type json_like :: Toon.json_like()

  @spec encode_tool_payload(map()) :: String.t()
  def encode_tool_payload(payload) when is_map(payload) do
    payload
    |> tool_agent_payload()
    |> agent_safe()
    |> encode_agent_payload()
  end

  @spec artifact_payload(Artifact.t()) :: map()
  def artifact_payload(%Artifact{} = artifact) do
    %{
      "id" => artifact.id,
      "sequence" => artifact.sequence,
      "path" => Redactor.redact_text(artifact.path),
      "title" => Redactor.redact_text(artifact.title),
      "kind" => Redactor.redact_text(artifact.kind),
      "uri" => Redactor.redact_text(artifact.uri),
      "metadata" => payload_overview(artifact.metadata || %{})
    }
  end

  defp tool_agent_payload(%{"progress_event" => %{} = event} = payload) do
    Map.put(payload, "progress_event", Map.update(event, "payload", payload_overview(%{}), &payload_overview/1))
  end

  defp tool_agent_payload(payload), do: payload

  defp payload_overview(%{} = payload) do
    key_count = map_size(payload)
    sensitive_key_count = payload |> Map.keys() |> Enum.count(&sensitive_agent_key?(to_string(&1)))

    %{
      "type" => "object",
      "key_count" => key_count,
      "sensitive_key_count" => sensitive_key_count,
      "omitted_keys" => max(key_count - @payload_key_limit, 0)
    }
  end

  defp payload_overview(values) when is_list(values) do
    %{"type" => "list", "item_count" => length(values)}
  end

  defp payload_overview(nil), do: %{"type" => "null"}
  defp payload_overview(value) when is_boolean(value), do: %{"type" => "boolean"}
  defp payload_overview(value) when is_number(value), do: %{"type" => "number"}
  defp payload_overview(value) when is_binary(value), do: %{"type" => "string"}
  defp payload_overview(_value), do: %{"type" => "other"}

  @doc """
  Redacts a value for any agent that can read it: secret-shaped keys and text
  under the ledger's rules, plus keys such as `credential`, `access_key` and
  `*_verifier` that agent payloads also hide.
  """
  @spec agent_safe(term()) :: term()
  def agent_safe(value) do
    value
    |> Redactor.redact_output()
    |> redact_agent_sensitive_values()
  end

  defp redact_agent_sensitive_values(%{} = map) do
    Map.new(map, fn {key, value} ->
      key = to_string(key)
      value = if sensitive_agent_key?(key), do: @redacted, else: redact_agent_sensitive_values(value)
      {key, value}
    end)
  end

  defp redact_agent_sensitive_values(values) when is_list(values), do: Enum.map(values, &redact_agent_sensitive_values/1)
  defp redact_agent_sensitive_values(value), do: value

  defp sensitive_agent_key?(key) do
    normalized =
      key
      |> camel_to_snake()
      |> String.downcase()
      |> String.replace(~r/[^a-z0-9]+/, "_")
      |> String.trim("_")

    MapSet.member?(@sensitive_agent_keys, normalized) or
      Enum.any?(@sensitive_agent_suffixes, &String.ends_with?(normalized, &1))
  end

  defp encode_agent_payload(payload) do
    Toon.encode(payload)
  rescue
    ArgumentError ->
      Toon.encode(%{"format" => "compact_json_fallback", "json" => Jason.encode!(payload)})
  end

  defp camel_to_snake(key) do
    key
    |> String.replace(~r/([A-Z]+)([A-Z][a-z])/, "\\1_\\2")
    |> String.replace(~r/([a-z0-9])([A-Z])/, "\\1_\\2")
  end
end
