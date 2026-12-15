defmodule SymphonyElixir.SymphonyPlusPlus.Asks.ScopeChange do
  @moduledoc false

  alias SymphonyElixir.SymphonyPlusPlus.Asks.Ask
  alias SymphonyElixir.SymphonyPlusPlus.Dashboard.Sanitizer
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @details ~w(example evidence consequence unaffected recommendation)
  @approve "approve_change"

  @spec prepare(Ask.t(), WorkRequest.t(), term()) :: {:ok, Ask.t()} | {:error, atom()}
  def prepare(ask, _request, nil), do: {:ok, ask}

  def prepare(%Ask{decision_prompt: nil} = ask, request, proposal) when is_map(proposal) do
    if Enum.all?(["change" | @details], &nonblank?(proposal[&1])) do
      prompt = prompt(ask.question, proposal)

      # Never attach approval to material the boards would hide.
      if Sanitizer.redacted_json(prompt) == prompt and Redactor.redact_output(prompt) == prompt do
        {:ok, %{ask | decision_prompt: prompt, scope_base: base(request)}}
      else
        {:error, :invalid_scope_change}
      end
    else
      {:error, :invalid_scope_change}
    end
  end

  def prepare(_ask, _request, _proposal), do: {:error, :invalid_scope_change}

  defp nonblank?(value), do: is_binary(value) and String.trim(value) != ""

  # Herdr preselects recommended options. Keep the recommendation in the
  # details so neither client submits an approval by default.
  defp prompt(question, proposal) do
    change = proposal["change"] |> String.split() |> Enum.join(" ")

    %{
      "tl_dr" => question,
      "details" => Enum.map_join(@details, "\n", &String.trim(proposal[&1])),
      "options" => [
        %{"id" => "keep", "label" => "Keep the agreed plan", "answer" => "Keep the agreed plan"},
        %{"id" => @approve, "label" => "Approve only this change", "description" => change, "answer" => change}
      ],
      "custom_redirect_label" => "Give a different direction"
    }
  end

  defp base(request), do: :crypto.hash(:sha256, request.approved_scope || "")

  # Only the operator answer transaction calls this, after choice validation.
  @spec apply_choice(module(), Ask.t(), String.t() | nil) :: {:ok, boolean()} | {:error, term()}
  def apply_choice(repo, %Ask{scope_base: expected} = ask, @approve) when is_binary(expected) do
    request = repo.get!(WorkRequest, ask.work_request_id)

    if base(request) == expected do
      option = Enum.find(ask.decision_prompt["options"], &(&1["id"] == @approve))
      scope = Enum.join(List.wrap(request.approved_scope) ++ [option["description"]], "\n")

      with {:ok, _request} <- repo.update(WorkRequest.approved_scope_changeset(request, scope)) do
        {:ok, true}
      end
    else
      {:error, :stale_scope}
    end
  end

  def apply_choice(_repo, _ask, _choice), do: {:ok, false}
end
