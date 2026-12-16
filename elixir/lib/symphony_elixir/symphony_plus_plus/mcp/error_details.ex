defmodule SymphonyElixir.SymphonyPlusPlus.MCP.ErrorDetails do
  @moduledoc false

  alias SymphonyElixir.SymphonyPlusPlus.BranchPattern

  @lifecycle_detail_fields ["state", "allowed_authoring_states", "current_contract_revision"]

  @spec review_conflict(String.t(), tuple()) :: {:error, integer(), String.t(), map()}
  def review_conflict(tool, {:review_in_progress, id}),
    do: {:error, -32_009, "Keep the current review", %{"tool" => tool, "reason" => "review_in_progress", "work_package_id" => id, "next_action" => review_action(id)}}

  @spec review_action(String.t()) :: String.t()
  def review_action(id), do: "Continue on #{id} with its original branch and review. Use sync_pr there for a replacement PR, or define an independent deliverable."

  @spec ledger_busy(String.t()) :: {:error, integer(), String.t(), map()}
  def ledger_busy(tool),
    do: {:error, -32_000, "Ledger busy", %{"tool" => tool, "reason" => "database_busy", "remediation" => "Another ledger writer held the lock. Retry the call."}}

  @spec lifecycle_error(String.t(), atom(), map()) :: {:error, integer(), String.t(), map()}
  def lifecycle_error(tool, reason, details \\ %{}) do
    data =
      details
      |> Map.take(@lifecycle_detail_fields)
      |> Map.merge(%{
        "tool" => tool,
        "reason" => Atom.to_string(reason),
        "next_action" => lifecycle_next_action(reason)
      })

    {:error, -32_009, "Precondition Failed", data}
  end

  @spec invalid_params_error(String.t(), term()) :: {:error, integer(), String.t(), map()}
  def invalid_params_error(tool, {:branch_pattern, value, reason}) do
    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => Atom.to_string(reason),
       "validation_errors" => [
         %{
           "field" => "branch_pattern",
           "value" => value,
           "reason" => Atom.to_string(reason),
           "message" => BranchPattern.error_message(reason)
         }
       ]
     }}
  end

  def invalid_params_error(tool, {:invalid_enum, field, allowed_values}) do
    field = to_string(field)

    {:error, -32_602, "Invalid params",
     %{
       "tool" => tool,
       "reason" => "invalid_#{field}",
       "validation_errors" => [
         %{
           "field" => field,
           "reason" => "invalid_value",
           "allowed_values" => Enum.map(allowed_values, &reason_text/1)
         }
       ]
     }}
  end

  def invalid_params_error(tool, reason) do
    {:error, -32_602, "Invalid params", %{"tool" => tool, "reason" => reason_text(reason)}}
  end

  @spec changeset_invalid_params_error(String.t(), term(), Ecto.Changeset.t()) :: {:error, integer(), String.t(), map()}
  def changeset_invalid_params_error(tool, reason, %Ecto.Changeset{} = changeset) do
    data =
      case changeset_validation_errors(changeset) do
        [] -> %{"tool" => tool, "reason" => reason_text(reason)}
        errors -> %{"tool" => tool, "reason" => reason_text(reason), "validation_errors" => errors}
      end

    {:error, -32_602, "Invalid params", data}
  end

  defp changeset_validation_errors(%Ecto.Changeset{errors: errors}) do
    Enum.map(errors, fn {field, error} -> changeset_validation_error(field, error) end)
  end

  defp changeset_validation_error(field, {message, opts}) do
    field = Atom.to_string(field)

    %{
      "field" => field,
      "message" => changeset_validation_message(field, message, opts),
      "reason" => changeset_validation_reason(field, opts)
    }
    |> maybe_put_allowed_values(field, opts)
  end

  defp changeset_validation_message(_field, message, opts) do
    Regex.replace(~r/%{(count|number)}/, message, fn _match, key ->
      opts
      |> Keyword.get(changeset_message_key(key))
      |> to_string()
    end)
  end

  defp changeset_message_key("count"), do: :count
  defp changeset_message_key("number"), do: :number

  defp changeset_validation_reason(_field, opts) do
    case Keyword.get(opts, :validation) do
      :required -> "required"
      :inclusion -> "invalid_value"
      :number -> "invalid_number"
      validation when is_atom(validation) -> Atom.to_string(validation)
      _validation -> "invalid"
    end
  end

  defp maybe_put_allowed_values(detail, _field, opts) do
    case Keyword.get(opts, :enum) do
      values when is_list(values) -> Map.put(detail, "allowed_values", Enum.map(values, &reason_text/1))
      _values -> detail
    end
  end

  defp reason_text(reason) when is_binary(reason), do: reason
  defp reason_text(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp reason_text(reason), do: inspect(reason)

  defp lifecycle_next_action(:contract_revision_conflict), do: "read_work_request"
  defp lifecycle_next_action(:work_package_terminal), do: "create_successor"
  defp lifecycle_next_action(:contract_frozen), do: "supersede_with_successor"
  defp lifecycle_next_action(:work_request_terminal), do: "no_change"
  defp lifecycle_next_action(:work_request_archived), do: "restore"
end
