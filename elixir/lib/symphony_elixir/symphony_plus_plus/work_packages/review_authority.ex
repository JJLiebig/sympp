defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewAuthority do
  @moduledoc """
  Bind Review Suite's cumulative decisions to approvals recorded on this package.
  A review can also run standalone, so the provider's decision alone grants nothing.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.Ownership
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.{Actor, ProgressEvent, Redactor, Repository}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.{Lifecycle, Qualification, WorkPackage}

  @status "review_approved"

  @spec approve(module(), Terminal.t(), map()) :: {:ok, map()} | {:error, term()}
  def approve(repo, terminal, %{"work_package_id" => id, "decision" => decision, "reason" => reason}) do
    with %WorkPackage{} = package <- repo.get(WorkPackage, id),
         :ok <- authorize(repo, package, terminal, decision),
         {:ok, %{"status" => "convergence_pause", "evidence_id" => review, "convergence" => pause}} <- Qualification.read_review(repo, package),
         %{"recommendations" => [^decision], "paused_head" => head, "decisions" => used} when is_binary(head) and head != "" <- pause,
         true <- next?(used, decision) do
      receipt = receipt(decision, review, head, String.trim(reason))

      persist(repo, package, terminal, used, receipt, String.trim(reason))
    else
      {:error, reason} -> {:error, reason}
      _unavailable -> {:error, :review_changed}
    end
  end

  defp persist(repo, package, terminal, used, receipt, reason) do
    repo.transaction(
      fn ->
        with ^package <- repo.get(WorkPackage, package.id),
             true <- Lifecycle.in_flight?(package),
             :ok <- authorize(repo, package, terminal, receipt["decision"]),
             :ok <- record(repo, package.id, terminal, used, receipt, reason) do
          Map.take(receipt, ~w(review head decision))
        else
          {:error, error} -> repo.rollback(error)
          _changed -> repo.rollback(:review_changed)
        end
      end,
      mode: :immediate
    )
  end

  defp authorize(repo, package, %Terminal{role: "orchestrator"} = terminal, "CONTINUE") do
    case Ownership.require_owner(repo, package.work_request_id, terminal) do
      :ok -> :ok
      _refused -> {:error, :review_owner_required}
    end
  end

  defp authorize(_repo, _package, %Terminal{role: "chief"}, "EXCEPTION"), do: :ok
  defp authorize(_repo, _package, _terminal, "EXCEPTION"), do: {:error, :chief_only}
  defp authorize(_repo, _package, _terminal, _decision), do: {:error, :review_owner_required}

  defp next?([], "CONTINUE"), do: true
  defp next?([%{"decision" => "CONTINUE"}], "EXCEPTION"), do: true
  defp next?(_used, _decision), do: false

  defp record(repo, id, terminal, used, receipt, reason) do
    approved = approvals(repo, id)

    cond do
      approved == used ++ [receipt] ->
        :ok

      approved == used ->
        attrs = %{
          "status" => @status,
          "summary" => "Approved review " <> receipt["decision"],
          "payload" => %{"receipt" => receipt, "reason" => Redactor.redact_text(reason)},
          "idempotency_key" => "review_approved:" <> receipt["decision"]
        }

        actor = Actor.from_terminal(terminal)
        with {:ok, _event} <- Repository.append_audit_progress_event_for_work_package(repo, actor, id, attrs), do: :ok

      true ->
        {:error, :review_changed}
    end
  end

  defp approvals(repo, id) do
    from(event in ProgressEvent, where: event.work_package_id == ^id and event.status == @status, order_by: event.sequence, select: event.payload)
    |> repo.all()
    |> Enum.map(& &1["receipt"])
  end

  @doc "Keep only public decision identity. Never store a provider-supplied reason."
  @spec convergence(term()) :: map() | nil
  def convergence(%{} = data) do
    decisions =
      case Map.get(data, "decisions", []) do
        values when is_list(values) and length(values) <= 2 -> Enum.map(values, &normalize/1)
        _invalid -> :invalid
      end

    flags = {data["continue_used"], data["exception_used"]}
    used = if consistent?(flags, decisions), do: decisions, else: :invalid
    data |> Map.take(~w(accepted_findings_heads recommendations paused_head)) |> Map.put("decisions", used)
  end

  def convergence(_absent), do: nil

  # Older cycles do not report either flag.
  defp consistent?({nil, nil}, []), do: true
  defp consistent?({false, false}, []), do: true
  defp consistent?({true, false}, [%{"decision" => "CONTINUE"}]), do: true
  defp consistent?({true, true}, [%{"decision" => "CONTINUE"}, %{"decision" => "EXCEPTION"}]), do: true
  defp consistent?(_flags, _decisions), do: false

  defp normalize(%{"decision" => decision, "review" => review, "head" => head} = item), do: receipt(decision, review, head, item["reason"])
  defp normalize(_invalid), do: nil

  defp receipt(decision, review, head, reason) do
    fields = %{"decision" => decision, "review" => review, "head" => head}

    if decision == "EXCEPTION" and is_binary(reason),
      do: Map.put(fields, "reason_hash", Base.encode16(:crypto.hash(:sha256, reason))),
      else: fields
  end

  @doc "A different mode or review host must not start a fresh allowance."
  @spec replay(module(), WorkPackage.t(), String.t(), String.t() | nil) :: :ok | {:error, :review_in_progress}
  def replay(_repo, %WorkPackage{status: "ended"}, _mode, _machine), do: :ok
  def replay(_repo, %WorkPackage{review_id: nil}, _mode, _machine), do: :ok
  def replay(_repo, %WorkPackage{review_mode: mode, launch_machine: machine}, mode, machine), do: :ok

  def replay(repo, package, _mode, _machine) do
    if unused?(Qualification.read_review(repo, package)) do
      :ok
    else
      {:error, :review_in_progress}
    end
  end

  @doc "Check the reviewed dispatch again inside the ledger write."
  @spec require_current(module(), WorkPackage.t(), WorkPackage.t(), keyword()) :: :ok | {:error, :review_in_progress}
  def require_current(repo, package, checked, opts) do
    replacing = package.review_mode != opts[:review_mode] or package.launch_machine != opts[:launch_machine]
    same = package.review_id == checked.review_id and package.launch_machine == checked.launch_machine

    if replacing and (not same or approvals(repo, package.id) != []) do
      {:error, :review_in_progress}
    else
      :ok
    end
  end

  defp unused?(:not_started), do: true
  defp unused?({:ok, %{"status" => "convergence_pause"}}), do: false
  defp unused?({:ok, %{"convergence" => %{"accepted_findings_heads" => 0, "decisions" => []}}}), do: true
  defp unused?({:ok, review}), do: is_nil(review["convergence"])
  defp unused?(_unavailable), do: false

  @spec verify(module(), String.t(), term()) :: term()
  def verify(repo, id, {:ok, review} = result) do
    used = get_in(review, ["convergence", "decisions"]) || []
    approved = approvals(repo, id)

    if is_list(used) and Enum.take(approved, length(used)) == used and (review["done"] != true or used == approved) do
      result
    else
      {:ok, Map.merge(review, %{"status" => "unauthorized_review_decision", "next_action" => "split_or_redesign", "done" => false})}
    end
  end

  def verify(_repo, _id, result), do: result
end
