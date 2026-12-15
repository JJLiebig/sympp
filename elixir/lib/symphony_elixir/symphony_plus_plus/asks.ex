defmodule SymphonyElixir.SymphonyPlusPlus.Asks do
  @moduledoc """
  Asks: the only source of "Needs you".

  | From | Event | To | Actor |
  |---|---|---|---|
  | — | `open` | open | a chief Herdr terminal, attributed to it |
  | open | `answer` | answered | the operator over HTTP (the answer is delivered to the asking terminal), or the asker or WorkRequest owner recording a conversational answer |
  | open | `withdraw` | withdrawn | the asker or WorkRequest owner; also automatic when the package it names ends, the WorkRequest is archived or the card ends |
  | answered | `resolve_ask(to: "answered")` | answered | the asker or WorkRequest owner; returns the stored answer |

  An ask's subject is a WorkRequest (optionally naming one of its packages)
  or, without a WorkRequest, the asking terminal's open card. An answer or
  withdrawal on a WorkRequest may record one decision in the same transaction.
  Asks never block planning, slicing or dispatch, and never change a phase.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.{
    Cards,
    DashboardPubSub,
    HumanDecisionPrompt,
    Id,
    OperatorDelivery,
    Ownership
  }

  alias SymphonyElixir.SymphonyPlusPlus.Asks.{Ask, ScopeChange}
  alias SymphonyElixir.SymphonyPlusPlus.Cards.Card
  alias SymphonyElixir.SymphonyPlusPlus.MCP.WorkPackageLaunch
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.{Terminal, WorkedOn}
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.{Phase, WorkRequest}
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository, as: WorkRequestRepository

  @type repo :: module()
  @type delivery :: %{required(String.t()) => String.t()}

  @doc """
  Opens an ask on a WorkRequest, optionally naming one of its packages, or,
  without a `work_request_id`, on the asking terminal's open card.
  """
  @spec open(repo(), Terminal.t(), map()) :: {:ok, Ask.t()} | {:error, term()}
  def open(repo, %Terminal{role: "chief"} = terminal, attrs) when is_map(attrs) do
    with {:ok, question} <- text(attrs["question"], :invalid_question),
         {:ok, prompt} <- decision_prompt(attrs["decision_prompt"]) do
      repo
      |> transact(fn -> insert(repo, new_ask(terminal, question, prompt), attrs["work_request_id"], attrs["work_package_id"], attrs["scope_change"]) end)
      |> DashboardPubSub.broadcast_changed_on_success()
    end
  end

  def open(_repo, %Terminal{}, _attrs), do: {:error, :chief_only}

  defp insert(repo, ask, nil, nil, nil) do
    case Cards.open_card(repo, ask.asked_by_terminal) do
      %Card{id: card_id} -> {:ok, repo.insert!(%{ask | card_id: card_id})}
      nil -> {:error, :no_open_card}
    end
  end

  defp insert(_repo, _ask, nil, _work_package_id, _proposal), do: {:error, :missing_work_request_id}

  defp insert(repo, ask, work_request_id, work_package_id, proposal) do
    with {:ok, %WorkRequest{} = work_request} <- fetch(repo, WorkRequest, work_request_id),
         :ok <- Phase.require_writable(work_request),
         :ok <- require_not_completed(work_request),
         :ok <- require_open_package(repo, work_request.id, work_package_id),
         {:ok, ask} <- ScopeChange.prepare(ask, work_request, proposal) do
      {:ok, repo.insert!(%{ask | work_request_id: work_request.id, work_package_id: work_package_id})}
    end
  end

  defp new_ask(%Terminal{} = terminal, question, prompt) do
    now = DateTime.utc_now(:microsecond)

    %Ask{
      id: Id.random("ask"),
      question: question,
      decision_prompt: prompt,
      state: "open",
      asked_by_terminal: terminal.key,
      asked_by_address: terminal.display_address,
      inserted_at: now,
      updated_at: now
    }
  end

  # Operator completion withdrew the WorkRequest's asks; it takes no new ones.
  defp require_not_completed(%WorkRequest{operator_completed_at: %DateTime{}}), do: {:error, :work_request_completed}
  defp require_not_completed(%WorkRequest{}), do: :ok

  defp require_open_package(_repo, _work_request_id, nil), do: :ok

  defp require_open_package(repo, work_request_id, work_package_id) do
    case repo.get(WorkPackage, work_package_id) do
      %WorkPackage{work_request_id: ^work_request_id, status: "ended"} -> {:error, :work_package_ended}
      %WorkPackage{work_request_id: ^work_request_id} -> :ok
      _other -> {:error, :not_found}
    end
  end

  @doc """
  The asker, a WorkRequest's owner or a chief resolving a WorkRequest ask records a conversational answer
  (`to: "answered"`) or withdraws the ask (`to: "withdrawn"`), optionally with
  one decision recorded in the same transaction. Repeating an answer returns
  the original answer without changing the ask or recording another decision.
  """
  @spec resolve(repo(), Terminal.t(), String.t(), String.t(), String.t() | nil, map() | nil) ::
          {:ok, Ask.t(), map() | nil} | {:error, term()}
  def resolve(repo, %Terminal{} = terminal, ask_id, to, answer, decision) when to in ["answered", "withdrawn"] do
    case transact(repo, fn -> resolve_in_transaction(repo, terminal, ask_id, to, answer, decision) end) do
      {:ok, {:resolved, ask, decision}} ->
        DashboardPubSub.broadcast_changed()
        {:ok, ask, decision}

      {:ok, {:already_answered, ask}} ->
        {:ok, ask, nil}

      error ->
        error
    end
  end

  def resolve(_repo, %Terminal{}, _ask_id, _to, _answer, _decision), do: {:error, :invalid_to}

  defp resolve_in_transaction(repo, terminal, ask_id, to, answer, decision) do
    with {:ok, %Ask{} = ask} <- fetch(repo, Ask, ask_id),
         :ok <- authorize_resolution(repo, ask, terminal) do
      resolve_authorized(repo, ask, to, answer, decision, terminal)
    end
  end

  defp resolve_authorized(_repo, %Ask{state: "answered"} = ask, "answered", _answer, _decision, _terminal),
    do: {:ok, {:already_answered, ask}}

  defp resolve_authorized(repo, %Ask{} = ask, to, answer, decision, %Terminal{} = terminal) do
    with :ok <- require_writable_subject(repo, ask),
         :ok <- require_open(ask),
         {:ok, answer} <- resolution_answer(to, answer),
         {:ok, ask} <- close(repo, ask, to, answer, terminal.display_address),
         {:ok, decision} <- record_decision(repo, ask, decision, terminal) do
      {:ok, {:resolved, ask, decision}}
    end
  end

  defp resolution_answer("answered", answer), do: text(answer, :missing_answer)
  defp resolution_answer("withdrawn", nil), do: {:ok, nil}
  defp resolution_answer("withdrawn", answer), do: text(answer, :invalid_answer)

  defp authorize_resolution(_repo, %Ask{asked_by_terminal: key}, %Terminal{key: key}), do: :ok
  defp authorize_resolution(_repo, %Ask{work_request_id: id}, %Terminal{role: "chief"}) when is_binary(id), do: :ok

  defp authorize_resolution(repo, %Ask{work_request_id: id} = ask, %Terminal{key: key}) when is_binary(id) do
    if match?(%WorkedOn{terminal_key: ^key}, Ownership.owner(repo, id)), do: :ok, else: {:error, {:not_asker_or_owner, ask}}
  end

  defp authorize_resolution(_repo, ask, _terminal), do: {:error, {:not_asker_or_owner, ask}}

  @doc """
  The operator answers an open ask. With a decision prompt the answer is the
  chosen option and any note. Otherwise it is free text. The factory submits the
  question and answer to the asking terminal.
  """
  @spec answer_by_operator(repo(), String.t(), map(), keyword()) :: {:ok, Ask.t(), delivery()} | {:error, term()}
  def answer_by_operator(repo, ask_id, params, opts \\ []) when is_map(params) do
    repo
    |> transact(fn ->
      with {:ok, ask} <- fetch_open(repo, ask_id),
           {:ok, answer} <- HumanDecisionPrompt.answer_text_result(ask.decision_prompt, params),
           {:ok, answer} <- text(answer, :missing_answer),
           {:ok, changed?} <- ScopeChange.apply_choice(repo, ask, HumanDecisionPrompt.choice(params)),
           {:ok, ask} <- close(repo, ask, "answered", answer, "operator", undelivered_reason: "delivering") do
        {:ok, {ask, changed?}}
      end
    end)
    |> DashboardPubSub.broadcast_changed_on_success()
    |> case do
      {:ok, {ask, changed?}} ->
        ask = if changed?, do: refresh_assignments(repo, ask), else: ask
        maybe_deliver(repo, ask, opts)

      error ->
        error
    end
  end

  defp refresh_assignments(repo, ask) do
    case WorkPackageLaunch.refresh_assignments(repo, ask.work_request_id, [%{"op" => "update_request"}]) do
      %{"assignment_refresh_failed" => ids} -> %{ask | assignment_refresh_failed: ids}
      _success -> ask
    end
  end

  defp maybe_deliver(repo, ask, opts) do
    if Keyword.get(opts, :async, false) and is_binary(ask.asked_by_terminal) do
      OperatorDelivery.start(repo, fn delivery_repo ->
        deliver(delivery_repo, ask)
        DashboardPubSub.broadcast_delivery_completed()
      end)

      {:ok, ask, %{"state" => "pending"}}
    else
      deliver(repo, ask)
    end
  end

  # The answer stays on the ask if delivery fails.
  defp deliver(repo, %Ask{asked_by_terminal: nil} = ask), do: not_delivered(repo, ask, "no_asking_terminal")

  defp deliver(repo, %Ask{} = ask) do
    case OperatorDelivery.deliver(repo, ask) do
      :ok ->
        now = DateTime.utc_now(:microsecond)
        repo.update_all(from(row in Ask, where: row.id == ^ask.id), set: [delivered_at: now, undelivered_reason: nil, updated_at: now, assignment_refresh_failed: ask.assignment_refresh_failed])
        {:ok, %{ask | delivered_at: now, undelivered_reason: nil}, %{"state" => "delivered", "to" => ask.asked_by_address}}

      {:error, reason} ->
        not_delivered(repo, ask, reason)
    end
  end

  defp not_delivered(repo, ask, reason) do
    ask =
      ask
      |> Ecto.Changeset.change(undelivered_reason: reason, updated_at: DateTime.utc_now(:microsecond))
      |> Ecto.Changeset.force_change(:assignment_refresh_failed, ask.assignment_refresh_failed)
      |> repo.update!()

    {:ok, ask, %{"state" => "not_delivered", "reason" => reason}}
  end

  @doc "Withdraws the open asks that name these packages, which have just ended. Joins the caller's transaction."
  @spec withdraw_for_packages(repo(), [String.t()]) :: :ok
  def withdraw_for_packages(_repo, []), do: :ok

  def withdraw_for_packages(repo, work_package_ids) do
    withdraw_all(repo, from(ask in Ask, where: ask.work_package_id in ^work_package_ids))
  end

  @doc "Withdraws every open ask on WorkRequests that were archived or operator-completed. Joins the caller's transaction."
  @spec withdraw_for_work_requests(repo(), [String.t()]) :: :ok
  def withdraw_for_work_requests(_repo, []), do: :ok

  def withdraw_for_work_requests(repo, work_request_ids) do
    withdraw_all(repo, from(ask in Ask, where: ask.work_request_id in ^work_request_ids))
  end

  @doc "Withdraws every open ask on cards that ended. Joins the caller's transaction."
  @spec withdraw_for_cards(repo(), [String.t()]) :: :ok
  def withdraw_for_cards(_repo, []), do: :ok
  def withdraw_for_cards(repo, card_ids), do: withdraw_all(repo, from(ask in Ask, where: ask.card_id in ^card_ids))

  @doc "Deletes the asks of cards being deleted. Joins the caller's transaction."
  @spec delete_for_cards(repo(), [String.t()]) :: :ok
  def delete_for_cards(_repo, []), do: :ok

  def delete_for_cards(repo, card_ids) do
    card_ids |> Enum.chunk_every(500) |> Enum.each(&repo.delete_all(from(ask in Ask, where: ask.card_id in ^&1)))
  end

  @doc "A card's ten newest open or answered asks."
  @spec recent_by_card(repo(), String.t()) :: [Ask.t()]
  def recent_by_card(repo, card_id) do
    repo.all(
      from(ask in Ask,
        where: ask.card_id == ^card_id and ask.state in ["open", "answered"],
        order_by: [desc: ask.inserted_at, desc: ask.id],
        limit: 10
      )
    )
  end

  @doc "Open asks on these cards, newest first, keyed by card id."
  @spec open_by_card(repo(), [String.t()]) :: %{String.t() => [Ask.t()]}
  def open_by_card(_repo, []), do: %{}

  def open_by_card(repo, card_ids) do
    card_ids
    |> Enum.chunk_every(500)
    |> Enum.flat_map(&repo.all(from(ask in Ask, where: ask.card_id in ^&1 and ask.state == "open", order_by: [desc: ask.inserted_at, desc: ask.id])))
    |> Enum.group_by(& &1.card_id)
  end

  defp withdraw_all(repo, query) do
    now = DateTime.utc_now(:microsecond)
    repo.update_all(from(ask in query, where: ask.state == "open"), set: [state: "withdrawn", answered_by: "subject_ended", resolved_at: now, updated_at: now])
    :ok
  end

  @doc "Asks on these WorkRequests, open first, then newest first, keyed by WorkRequest id."
  @spec by_work_request(repo(), [String.t()]) :: %{String.t() => [Ask.t()]}
  def by_work_request(_repo, []), do: %{}

  def by_work_request(repo, work_request_ids) do
    work_request_ids
    |> Enum.uniq()
    |> Enum.chunk_every(500)
    |> Enum.flat_map(&repo.all(from(ask in Ask, where: ask.work_request_id in ^&1, order_by: [desc: ask.inserted_at, desc: ask.id])))
    |> Enum.sort_by(&(&1.state != "open"))
    |> Enum.group_by(& &1.work_request_id)
  end

  @doc "How many open asks each WorkRequest has; WorkRequests with none are left out."
  @spec open_counts(repo(), [String.t()]) :: %{String.t() => pos_integer()}
  def open_counts(_repo, []), do: %{}

  def open_counts(repo, work_request_ids) do
    work_request_ids
    |> Enum.uniq()
    |> Enum.chunk_every(500)
    |> Enum.flat_map(fn ids ->
      repo.all(
        from(ask in Ask,
          where: ask.work_request_id in ^ids and ask.state == "open",
          group_by: ask.work_request_id,
          select: {ask.work_request_id, count(ask.id)}
        )
      )
    end)
    |> Map.new()
  end

  @doc "An ask as MCP and the boards show it."
  @spec public(Ask.t()) :: map()
  def public(%Ask{} = ask) do
    %{
      "id" => ask.id,
      "work_request_id" => ask.work_request_id,
      "work_package_id" => ask.work_package_id,
      "card_id" => ask.card_id,
      "question" => Redactor.redact_text(ask.question),
      "decision_prompt" => Redactor.redact_output(ask.decision_prompt),
      "state" => ask.state,
      "asked_by" => ask.asked_by_address,
      "asked_at" => iso(ask.inserted_at),
      "answer" => Redactor.redact_text(ask.answer),
      "assignment_refresh_failed" => ask.assignment_refresh_failed,
      "answered_by" => ask.answered_by,
      "resolved_at" => iso(ask.resolved_at),
      "delivered_at" => iso(ask.delivered_at),
      "delivery" => delivery_status(ask)
    }
    |> Map.reject(fn {_key, value} -> is_nil(value) end)
  end

  @doc "Stored terminal delivery outcome, including interrupted sends."
  @spec delivery_status(Ask.t()) :: map() | nil
  def delivery_status(%Ask{delivered_at: %DateTime{}, asked_by_address: to}), do: %{"state" => "delivered", "to" => to}

  def delivery_status(%Ask{undelivered_reason: "delivering", resolved_at: %DateTime{} = at}) do
    if OperatorDelivery.interrupted?(at),
      do: %{"state" => "not_delivered", "reason" => "delivery_interrupted"},
      else: %{"state" => "pending"}
  end

  def delivery_status(%Ask{undelivered_reason: reason}) when is_binary(reason),
    do: %{"state" => "not_delivered", "reason" => reason}

  def delivery_status(%Ask{}), do: nil

  defp close(repo, %Ask{} = ask, to, answer, by, delivery_changes \\ []) do
    now = DateTime.utc_now(:microsecond)
    changes = Keyword.merge(delivery_changes, state: to, answer: answer, answered_by: by, resolved_at: now, updated_at: now)
    {:ok, repo.update!(Ecto.Changeset.change(ask, changes))}
  end

  defp record_decision(_repo, _ask, nil, _terminal), do: {:ok, nil}
  # Decisions belong to WorkRequests; a card has none.
  defp record_decision(_repo, %Ask{work_request_id: nil}, _decision, _terminal), do: {:error, :decision_needs_work_request}

  defp record_decision(repo, %Ask{} = ask, decision, %Terminal{} = terminal) when is_map(decision) do
    attrs =
      decision
      |> Map.take(["decision", "rationale", "scope_impact"])
      |> Map.merge(%{"source_type" => terminal.role, "source_id" => ask.id, "created_by" => terminal.display_address})

    WorkRequestRepository.record_decision(repo, ask.work_request_id, attrs)
  end

  defp record_decision(_repo, _ask, _decision, _terminal), do: {:error, :invalid_decision}

  defp fetch_open(repo, ask_id) do
    with {:ok, %Ask{} = ask} <- fetch(repo, Ask, ask_id),
         :ok <- require_writable_subject(repo, ask),
         :ok <- require_open(ask) do
      {:ok, ask}
    end
  end

  defp require_open(%Ask{state: "open"}), do: :ok
  defp require_open(%Ask{state: state}), do: {:error, {:ask_not_open, state}}

  # A card's asks are withdrawn when it ends, so an open one is writable.
  defp require_writable_subject(_repo, %Ask{work_request_id: nil}), do: :ok

  defp require_writable_subject(repo, %Ask{work_request_id: work_request_id}) do
    case repo.get(WorkRequest, work_request_id) do
      %WorkRequest{} = work_request -> Phase.require_writable(work_request)
      nil -> {:error, :not_found}
    end
  end

  defp fetch(repo, schema, id) when is_binary(id) do
    case repo.get(schema, id) do
      nil -> {:error, :not_found}
      record -> {:ok, record}
    end
  end

  defp fetch(_repo, _schema, _id), do: {:error, :not_found}

  defp text(value, reason) when is_binary(value) do
    case value |> String.trim() |> Redactor.redact_text() do
      "" -> {:error, reason}
      text -> {:ok, text}
    end
  end

  defp text(_value, reason), do: {:error, reason}

  defp decision_prompt(nil), do: {:ok, nil}

  defp decision_prompt(prompt) do
    case HumanDecisionPrompt.normalize(prompt) do
      {:ok, normalized} -> {:ok, normalized}
      {:error, reason} -> {:error, {:invalid_decision_prompt, HumanDecisionPrompt.error_message(reason)}}
    end
  end

  # `fun` returns `{:ok, value}` or `{:error, reason}`; an error rolls back
  # everything the transaction wrote.
  defp transact(repo, fun) do
    repo.transaction(
      fn ->
        case fun.() do
          {:ok, value} -> value
          {:error, reason} -> repo.rollback(reason)
        end
      end,
      mode: :immediate
    )
  end

  defp iso(nil), do: nil
  defp iso(%DateTime{} = at), do: DateTime.to_iso8601(at)
end
