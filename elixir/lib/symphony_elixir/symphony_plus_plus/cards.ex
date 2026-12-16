defmodule SymphonyElixir.SymphonyPlusPlus.Cards do
  @moduledoc """
  Cards: the work of the terminals the operator talks to, observed by the
  factory with no setup by the agent.

  The factory keeps one card per terminal for observations and asks. Its id is
  derived from the terminal key, and the terminal works on it through a
  `sympp_worked_on` row (subject `card`, role `card`). The boards show one row
  per repository and branch, and dismiss that branch's cards together.

  **Eligible terminals** are live, are not dispatched workers
  (`sympp.role=worker`), and either carry the label `sympp.card=1` or are
  children of a chief or orchestrator terminal: one labelled `sympp.role=chief`,
  or one that has worked on a WorkRequest as chief or orchestrator.

  | From | Observed | To |
  |---|---|---|
  | (hidden) | eligible live terminal on a branch other than its base, no PR | `working` |
  | (hidden) | eligible live terminal whose branch has an open PR | `review_ci` |
  | `working` | the branch's PR is open | `review_ci` |
  | `working`, `review_ci` | the PR merged | `merged` |
  | `working`, `review_ci` | the PR closed without merging | `done` |
  | `working` | the terminal finished and GitHub reports no PR for the branch | `done` |
  | `merged`, `done`, `dismissed` | the live terminal is on another branch, not its base | `working` or `review_ci` |
  | any but `dismissed` | the operator dismisses it | `dismissed` |

  Unknown inputs never end a card: an unreadable GitHub or Review Suite host
  only flags it `stale`, and a terminal counts as finished only once the
  factory's core has reported it finished. Ending a card withdraws its open
  asks and ends its worked-on row. `merged`, `done` and `dismissed` cards drop
  off after the `card_retention_days` operator setting.

  The `Observer` runs `watch/2` and `apply/4` on every sweep, so card PRs are
  read in the same batched GitHub snapshot as package PRs.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.{Asks, BaseBranch, DashboardPubSub, HerdrCore, Id, Ownership, ReviewStatus}
  alias SymphonyElixir.SymphonyPlusPlus.Cards.{Card, Git}
  alias SymphonyElixir.SymphonyPlusPlus.DashboardCache
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.{Terminal, WorkedOn}

  @active ["working", "review_ci"]
  @ended ["merged", "done", "dismissed"]
  @review_concurrency 4
  @review_timeout_ms ReviewStatus.timeout_ms() + 1_000

  @type repo :: module()
  @type entry :: SymphonyElixir.SymphonyPlusPlus.GitHub.Snapshot.entry()
  @type item :: %{required(atom()) => term()}

  @doc "A terminal's card id."
  @spec card_id(String.t()) :: String.t()
  def card_id(terminal_key) when is_binary(terminal_key),
    do: "card_" <> (:crypto.hash(:sha256, terminal_key) |> Base.encode16(case: :lower) |> binary_part(0, 16))

  @doc """
  What one sweep observes: each eligible live terminal and each open card,
  with the GitHub entry it needs (`:skip` when it needs none). Options (tests):
  `:core` replaces `HerdrCore.current/0`, `:git` replaces `Cards.Git.read/1`.
  """
  @spec watch(repo(), keyword()) :: [item()]
  def watch(repo, opts \\ []) do
    cards = repo.all(Card)
    by_key = Map.new(cards, &{&1.terminal_key, &1})
    finished = finished_keys(repo, cards)

    live =
      case Keyword.get_lazy(opts, :core, &HerdrCore.current/0) do
        {:ok, %{core_id: _id, terminals: _terminals} = core} -> live_items(repo, core, by_key, opts)
        _unavailable -> []
      end

    seen = MapSet.new(live, & &1.key)

    open =
      for %Card{state: state} = card <- cards, state in @active, not MapSet.member?(seen, card.terminal_key) do
        terminal = if MapSet.member?(finished, card.terminal_key), do: :finished, else: :unknown
        %{key: card.terminal_key, card: card, terminal: terminal, git: nil, title: nil, cwd: nil, review_id: nil}
      end

    Enum.map(live ++ open, &Map.put(&1, :entry, entry(&1)))
  end

  # Open cards whose terminal the factory's core reported finished.
  defp finished_keys(repo, cards) do
    ids = for %Card{state: state, id: id} <- cards, state in @active, do: id
    rows = repo.all(from(row in WorkedOn, where: row.subject_kind == "card" and row.subject_id in ^ids, select: {row.subject_id, row.state, row.finish_reason}))
    live = for {id, "live", _reason} <- rows, into: MapSet.new(), do: id
    finished = for {id, "finished", "terminal_finished"} <- rows, not MapSet.member?(live, id), into: MapSet.new(), do: id

    for %Card{id: id, terminal_key: key} <- cards, MapSet.member?(finished, id), into: MapSet.new(), do: key
  end

  # Eligible live terminals whose directory is a GitHub checkout. `git` runs
  # once per directory.
  defp live_items(repo, %{core_id: core_id, terminals: terminals} = core, by_key, opts) do
    git = Keyword.get(opts, :git, &Git.read/1)
    parent? = parent_predicate(repo, core_id, terminals)

    candidates = Enum.filter(terminals, fn {_address, record} -> candidate?(record, parent?) end)
    reads = candidates |> Enum.map(fn {_address, record} -> record["cwd"] end) |> Enum.uniq() |> Map.new(&{&1, git.(&1)})

    for {address, record} <- candidates, {:ok, git_info} <- [Map.get(reads, record["cwd"])] do
      key = Terminal.key(core_id, address)

      %{
        key: key,
        card: Map.get(by_key, key),
        terminal: :live,
        git: git_info,
        cwd: record["cwd"],
        title: title(record),
        review_id: get_in(record, ["labels", "sympp.review_id"]),
        address: display_address(core[:core_name], address)
      }
    end
  end

  defp display_address(name, address) when is_binary(name) and name != "", do: name <> "/" <> address
  defp display_address(_name, address), do: address

  defp candidate?(%{"state" => "live", "cwd" => cwd} = record, parent?) when is_binary(cwd) and cwd != "",
    do: not worker?(record) and (get_in(record, ["labels", "sympp.card"]) == "1" or parent?.(record["parent"]))

  defp candidate?(_record, _parent?), do: false

  defp worker?(record), do: get_in(record, ["labels", "sympp.role"]) == "worker"

  defp title(record) do
    Enum.find_value([record["title"], record["name"]], fn
      value when is_binary(value) -> if String.trim(value) != "", do: String.trim(value)
      _missing -> nil
    end)
  end

  # A parent is an address on this core (`t81`) or `machine/address` on
  # another one. The roster identifies chiefs by label. WorkRequest history
  # also identifies parents that have owned a request.
  defp parent_predicate(repo, core_id, terminals) do
    owners = repo.all(from(row in WorkedOn, where: row.role in ["chief", "orchestrator"], distinct: true, select: {row.terminal_key, row.display_address}))
    keys = MapSet.new(owners, &elem(&1, 0))
    addresses = MapSet.new(owners, &elem(&1, 1))

    fn
      parent when is_binary(parent) ->
        cond do
          get_in(terminals, [parent, "labels", "sympp.role"]) == "chief" -> true
          String.contains?(parent, "/") -> MapSet.member?(addresses, parent)
          true -> MapSet.member?(keys, Terminal.key(core_id, parent))
        end

      _none ->
        false
    end
  end

  # The PR an open card watches, or the branch whose PR it looks for.
  defp entry(%{card: %Card{state: "review_ci", pr: %{"number" => number} = pr}}) when is_integer(number), do: pr_entry(pr["repository"], number)

  defp entry(%{card: %Card{state: state} = card} = item) when state in @active do
    branch = if working_branch?(item.git), do: item.git.branch, else: card.branch
    head_entry((item.git && item.git.repository) || card.repository, branch)
  end

  defp entry(%{terminal: :live, git: git} = item) do
    if new_work?(item), do: head_entry(git.repository, git.branch), else: :skip
  end

  defp entry(_item), do: :skip

  # A live terminal may show new work on any branch other than the one its
  # ended card ended on. Its PR is looked up; without one only a branch off a
  # known base shows work (`opening/2`).
  defp new_work?(%{git: %{branch: branch}} = item) when is_binary(branch) do
    case item.card do
      nil -> true
      %Card{branch: ended_branch} -> branch != ended_branch
    end
  end

  defp new_work?(_item), do: false

  defp working_branch?(%{branch: branch, base_branch: base}) when is_binary(branch) and is_binary(base), do: not BaseBranch.equivalent?(branch, base)
  defp working_branch?(_git), do: false

  defp pr_entry(repository, number) do
    case String.split(repository || "", "/") do
      [owner, name] when owner != "" and name != "" -> {:pr, owner, name, number}
      _unknown -> :skip
    end
  end

  defp head_entry(repository, branch) when is_binary(branch) do
    case String.split(repository || "", "/") do
      [owner, name] when owner != "" and name != "" -> {:head, owner, name, branch}
      _unknown -> :skip
    end
  end

  defp head_entry(_repository, _branch), do: :skip

  @doc """
  The transition one observation causes. `github` is the snapshot result for
  the item's entry: `{:ok, pr}`, `{:ok, nil}` (no PR), `{:error, _}`
  (unknown) or `:skip` (not read).
  """
  @spec decide(item(), {:ok, map() | nil} | {:error, term()} | :skip) ::
          {:open, String.t()} | {:move, String.t()} | :stay | :none
  def decide(%{card: nil} = item, github) do
    if item.terminal == :live and new_work?(item), do: opening(item, github), else: :none
  end

  def decide(%{card: %Card{state: state}} = item, github) when state in @ended do
    if item.terminal == :live and new_work?(item), do: opening(item, github), else: :none
  end

  def decide(%{card: %Card{state: state}} = item, github) when state in @active do
    case github do
      {:ok, %{"state" => "merged"}} -> {:move, "merged"}
      {:ok, %{"state" => "closed"}} -> {:move, "done"}
      {:ok, %{"state" => "open"}} -> if state == "review_ci", do: :stay, else: {:move, "review_ci"}
      {:ok, nil} when state == "working" and item.terminal == :finished -> {:move, "done"}
      _unknown_or_no_pr -> :stay
    end
  end

  # A merged or closed PR on the branch is old work: the card stays hidden.
  defp opening(_item, {:ok, %{"state" => "open"}}), do: {:open, "review_ci"}
  defp opening(_item, {:ok, %{"state" => _merged_or_closed}}), do: :none
  defp opening(%{git: git}, _no_pr_or_unknown), do: if(working_branch?(git), do: {:open, "working"}, else: :none)

  @doc """
  Applies one sweep's GitHub results (by entry) to the watched items: opens,
  moves and refreshes cards. Options (tests): `:review` replaces
  `ReviewStatus.read/2`.
  """
  @spec apply(repo(), [item()], %{entry() => term()}, keyword()) :: :ok
  def apply(repo, items, results, opts \\ []) do
    decided =
      Enum.map(items, fn item ->
        github = if item.entry == :skip, do: :skip, else: Map.get(results, item.entry, {:error, :request_failed})
        {item, github, decide(item, github)}
      end)

    reviews = reviews(decided, opts)

    changed? =
      Enum.reduce(decided, false, fn {item, github, decision}, changed? ->
        persist(repo, item, github, decision, Map.get(reviews, item.key, :none)) or changed?
      end)

    if changed?, do: DashboardPubSub.broadcast_changed()
    :ok
  end

  # Review Suite is read for cards that watch an open PR and whose terminal
  # labels `sympp.review_id`.
  defp reviews(decided, opts) do
    read = Keyword.get(opts, :review, &ReviewStatus.read/2)

    decided
    |> Enum.flat_map(fn {item, github, decision} ->
      review_id = item.review_id || (item.card && item.card.review_id)
      watching? = match?({:ok, %{"state" => "open"}}, github) and decision != :none
      if is_binary(review_id) and watching?, do: [{item.key, review_id}], else: []
    end)
    |> Task.async_stream(fn {key, review_id} -> {key, read.(review_id, nil)} end,
      max_concurrency: @review_concurrency,
      ordered: false,
      timeout: @review_timeout_ms,
      on_timeout: :kill_task
    )
    |> Enum.flat_map(fn
      {:ok, result} -> [result]
      {:exit, _reason} -> []
    end)
    |> Map.new()
  end

  defp persist(_repo, _item, _github, :none, _review), do: false

  # An operator action between `watch/2` and now (a dismissal) wins: the
  # observation is dropped when the card no longer is what the sweep read.
  defp persist(repo, item, github, decision, review) do
    {:ok, changed?} =
      repo.transaction(
        fn ->
          case {unchanged?(repo, item), decision} do
            {false, _decision} -> false
            {true, {:open, state}} -> open(repo, item, github, state, review)
            {true, {:move, state}} -> update(repo, item, item.card, state, github, review)
            {true, :stay} -> update(repo, item, item.card, item.card.state, github, review)
          end
        end,
        mode: :immediate
      )

    changed?
  end

  defp unchanged?(repo, %{card: nil, key: key}), do: is_nil(repo.get(Card, card_id(key)))
  defp unchanged?(repo, %{card: %Card{id: id, state: state}}), do: match?(%Card{state: ^state}, repo.get(Card, id))

  defp open(repo, item, github, state, review) do
    now = DateTime.utc_now(:microsecond)
    id = card_id(item.key)
    base = item.card || %Card{id: id, terminal_key: item.key, inserted_at: now}

    attrs =
      observed(item, github, review, nil, state)
      |> Map.merge(%{
        state: state,
        repository: item.git.repository,
        base_branch: item.git.base_branch,
        branch: item.git.branch,
        pr: pr(github),
        ended_at: nil,
        observed_at: now
      })

    if item.card,
      do: repo.update!(Ecto.Changeset.change(base, attrs)),
      else: repo.insert!(Ecto.Changeset.change(base, attrs))

    work_on(repo, id, item)
    true
  end

  defp update(repo, item, %Card{} = card, state, github, review) do
    attrs =
      observed(item, github, review, card, state)
      |> Map.put(:state, state)
      |> then(&if(state == "working" and working_branch?(item.git), do: Map.put(&1, :branch, item.git.branch), else: &1))
      |> then(&if(pr(github), do: Map.merge(&1, %{pr: pr(github), branch: pr(github)["branch"] || card.branch}), else: &1))

    case Ecto.Changeset.change(card, attrs) do
      %Ecto.Changeset{changes: changes} when changes == %{} ->
        false

      changeset ->
        now = DateTime.utc_now(:microsecond)
        ended? = state in @ended
        repo.update!(Ecto.Changeset.change(changeset, observed_at: now, ended_at: if(ended?, do: now, else: card.ended_at)))
        if ended?, do: end_card(repo, card.id)
        true
    end
  end

  # What an observation refreshes on a card. A live terminal refreshes its
  # title, cwd and review id, and while the card is `working` its repository
  # and base (a PR keeps its own); an unknown input is only flagged.
  defp observed(item, github, review, card, state) do
    live =
      case {item.terminal, state} do
        {:live, "working"} -> %{title: item.title, cwd: item.cwd, review_id: item.review_id, repository: item.git.repository, base_branch: item.git.base_branch}
        {:live, _state} -> %{title: item.title, cwd: item.cwd, review_id: item.review_id}
        _unknown -> %{}
      end

    github_stale = if match?({:error, _reason}, github), do: ["github"], else: []
    stale = if ReviewStatus.unknown?(review), do: github_stale ++ ["review"], else: github_stale
    Map.merge(live, %{stale: stale, review: review_payload(review, previous_review(card, Map.get(live, :review_id, card && card.review_id)))})
  end

  # Review evidence belongs to one cycle: a new review id starts with none.
  defp previous_review(%Card{review_id: id, review: review}, id), do: review
  defp previous_review(_card, _review_id), do: nil

  defp pr({:ok, %{} = pr}), do: Map.take(pr, ~w(repository number url state draft merged merged_at head_sha branch base_branch ci github_review))
  defp pr(_none_or_unknown), do: nil

  defp review_payload({:ok, review}, previous), do: ReviewStatus.snapshot(review, previous)
  defp review_payload(:not_started, _previous), do: %{"status" => "not_started"}
  # An unreachable host keeps the last status it reported.
  defp review_payload(_none_or_unknown, previous), do: previous

  defp work_on(repo, card_id, item) do
    if is_nil(repo.one(from(row in WorkedOn, where: row.subject_kind == "card" and row.subject_id == ^card_id and row.state == "live", select: row.id))) do
      now = DateTime.utc_now(:microsecond)

      repo.insert!(%WorkedOn{
        id: Id.random("wo"),
        subject_kind: "card",
        subject_id: card_id,
        terminal_key: item.key,
        display_address: item.address,
        role: "card",
        state: "live",
        started_at: now
      })
    end

    :ok
  end

  # An ended card's asks are withdrawn and its terminal stops working on it.
  defp end_card(repo, card_id) do
    Asks.withdraw_for_cards(repo, [card_id])
    Ownership.end_subject(repo, "card", card_id)
  end

  @doc "The operator dismisses the cards for the row shown on the board."
  @spec dismiss(repo(), String.t()) :: {:ok, %{id: String.t(), state: String.t()}} | {:error, :not_found}
  def dismiss(repo, card_id) when is_binary(card_id) do
    repo.transaction(
      fn ->
        case dismissal_members(repo, card_id) do
          [] ->
            repo.rollback(:not_found)

          members ->
            now = DateTime.utc_now(:microsecond)
            Enum.each(members, &dismiss_member(repo, &1, now))
            %{id: card_id, state: "dismissed"}
        end
      end,
      mode: :immediate
    )
    |> DashboardPubSub.broadcast_changed_on_success()
  end

  defp dismiss_member(_repo, %Card{state: "dismissed"}, _now), do: :ok

  defp dismiss_member(repo, card, now) do
    repo.update!(Ecto.Changeset.change(card, state: "dismissed", ended_at: card.ended_at || now, observed_at: now))
    end_card(repo, card.id)
  end

  defp dismissal_members(repo, "branch_" <> encoded) do
    with {:ok, json} <- Base.url_decode64(encoded, padding: false),
         {:ok, [repository, branch]} when is_binary(repository) and is_binary(branch) <- Jason.decode(json) do
      repo.all(from(member in Card, where: fragment("lower(?)", member.repository) == ^repository and member.branch == ^branch))
    else
      _invalid -> []
    end
  end

  defp dismissal_members(repo, id), do: List.wrap(repo.get(Card, id))

  # The board ID stays with the branch when a terminal switches checkouts.
  defp board_id({repository, branch}), do: "branch_" <> Base.url_encode64(Jason.encode!([repository, branch]), padding: false)
  defp board_id(id), do: id

  defp branch_key(%Card{repository: repository, branch: branch}) when is_binary(repository) and repository != "" and is_binary(branch) and branch != "",
    do: {String.downcase(repository), branch}

  defp branch_key(%Card{id: id}), do: id

  @doc """
  A terminal's card for `sympp.health`: its state and branch, and its open and
  answered asks, so the agent can read an answer that couldn't be typed in.
  """
  @spec for_terminal(repo(), String.t()) :: map() | nil
  def for_terminal(repo, terminal_key) when is_binary(terminal_key) do
    case repo.get_by(Card, terminal_key: terminal_key) do
      nil -> nil
      %Card{} = card -> %{"id" => card.id, "state" => card.state, "branch" => card.branch, "asks" => Enum.map(Asks.recent_by_card(repo, card.id), &Asks.public/1)}
    end
  end

  @doc "The open card of a terminal, if it has one."
  @spec open_card(repo(), String.t()) :: Card.t() | nil
  def open_card(repo, terminal_key) when is_binary(terminal_key),
    do: repo.one(from(card in Card, where: card.terminal_key == ^terminal_key and card.state in ^@active))

  @doc """
  One card per repository and branch for the boards. Open cards come first,
  then the most recently changed. Ended cards drop off after `retention_days`.
  """
  @spec list(repo(), pos_integer(), DateTime.t()) :: [map()]
  def list(repo, retention_days, now \\ DateTime.utc_now(:microsecond)) when is_integer(retention_days) do
    cutoff = DateTime.add(now, -retention_days * 86_400, :second)
    cards = repo.all(from(card in Card, where: card.state in ^@active or card.ended_at > ^cutoff, order_by: [desc: card.updated_at, asc: card.id]))
    ids = Enum.map(cards, & &1.id)
    rows = live_workers(repo, ids)
    asks = Asks.open_by_card(repo, ids)

    cards
    |> Enum.group_by(&branch_key/1)
    |> Map.values()
    |> Enum.map(&{board_card(&1), &1})
    |> Enum.sort_by(fn {card, _members} -> {card.state not in @active, -DateTime.to_unix(card.updated_at, :microsecond), card.id} end)
    |> Enum.map(fn {card, members} ->
      if card.state not in @active and card.ended_at do
        DashboardCache.expire_at(DateTime.add(card.ended_at, retention_days * 86_400, :second))
      end

      worker = members |> Enum.flat_map(&List.wrap(Map.get(rows, &1.id))) |> Enum.max_by(&{DateTime.to_unix(&1.started_at, :microsecond), &1.id}, fn -> nil end)
      open_asks = members |> Enum.flat_map(&Map.get(asks, &1.id, [])) |> Enum.sort_by(&{DateTime.to_unix(&1.inserted_at, :microsecond), &1.id}, :desc)
      public(card, worker, open_asks)
    end)
  end

  defp board_card(members) do
    card = Enum.min_by(members, &{&1.state not in @active, &1.state == "dismissed", &1.state == "working"})
    pr = pr_identity(card.pr)

    # A helper may have the same PR observation without the review cycle.
    review =
      Enum.find(members, card, fn member ->
        pr != nil and member.state == card.state and is_binary(member.review_id) and pr_identity(member.pr) == pr
      end)

    stale = Enum.reject(card.stale, &(&1 == "review")) ++ Enum.filter(review.stale, &(&1 == "review"))
    %{card | review_id: review.review_id, review: review.review, stale: stale}
  end

  defp pr_identity(%{"repository" => repository, "number" => number, "head_sha" => head}) when is_binary(repository) and is_integer(number) and is_binary(head),
    do: {String.downcase(repository), number, head}

  defp pr_identity(_pr), do: nil

  defp live_workers(_repo, []), do: %{}

  defp live_workers(repo, ids) do
    repo.all(from(row in WorkedOn, where: row.subject_kind == "card" and row.subject_id in ^ids and row.state == "live"))
    |> Enum.filter(&(Ownership.liveness(&1) == "live"))
    |> Map.new(&{&1.subject_id, &1})
  end

  @doc "A card as the boards show it."
  @spec public(Card.t(), WorkedOn.t() | nil, [map()]) :: map()
  def public(%Card{} = card, row, asks) do
    id = board_id(branch_key(card))

    %{
      "id" => id,
      "state" => card.state,
      "title" => card.title,
      "worked_on" => row && Ownership.public(row),
      "repository" => card.repository,
      "base_branch" => card.base_branch,
      "branch" => card.branch,
      "pr" => public_pr(card.pr),
      "review" => public_review(card),
      "stale" => card.stale,
      "asks" => Enum.map(asks, &Map.put(Asks.public(&1), "card_id", id)),
      "since" => iso(card.inserted_at),
      "ended_at" => iso(card.ended_at),
      "updated_at" => iso(card.updated_at)
    }
    |> Map.reject(fn {_key, value} -> is_nil(value) end)
  end

  defp public_pr(%{} = pr), do: Map.take(pr, ~w(repository number url state draft head_sha ci github_review))
  defp public_pr(_pr), do: nil

  defp public_review(%Card{review_id: id} = card) when is_binary(id) do
    %{"id" => id, "state" => Atom.to_string(review_state(card)), "status" => card.review && card.review["status"]}
    |> Map.reject(fn {_key, value} -> is_nil(value) end)
  end

  defp public_review(_card), do: nil

  # Not read yet is pending; never read because the host is unreachable is unknown.
  defp review_state(%Card{review: nil, stale: stale}), do: if("review" in stale, do: :unknown, else: :pending)
  defp review_state(%Card{review: %{"status" => "not_started"}}), do: :pending
  defp review_state(%Card{review: review, pr: pr}), do: ReviewStatus.state({:ok, review}, pr && pr["head_sha"])

  @doc """
  Deletes cards that ended more than `retention_days` ago, with their asks and
  worked-on rows. A card is deleted only once the factory's core reports its
  terminal finished (or no longer knows its core); while the terminal is live
  or its liveness is unknown the card is kept, so its ended branch isn't taken
  for new work. It has already left the board (`list/3`).
  """
  @spec delete_expired(repo(), pos_integer(), DateTime.t()) :: {:ok, non_neg_integer()} | {:error, term()}
  def delete_expired(repo, retention_days, now \\ DateTime.utc_now(:microsecond)) when is_integer(retention_days) do
    cutoff = DateTime.add(now, -retention_days * 86_400, :second)

    repo.transaction(fn ->
      ids =
        repo.all(from(card in Card, where: card.state in ^@ended and card.ended_at <= ^cutoff, select: {card.id, card.terminal_key}))
        |> Enum.filter(fn {_id, key} -> terminal_gone?(key) end)
        |> Enum.map(&elem(&1, 0))

      Asks.delete_for_cards(repo, ids)
      Ownership.delete_subjects(repo, "card", ids)
      {count, _rows} = repo.delete_all(from(card in Card, where: card.id in ^ids))
      count
    end)
    |> case do
      {:ok, 0} -> {:ok, 0}
      {:ok, count} -> DashboardPubSub.broadcast_changed_on_success({:ok, count})
      {:error, reason} -> {:error, reason}
    end
  end

  defp terminal_gone?(key) do
    case Terminal.split_key(key) do
      {core_id, address} -> HerdrCore.view(core_id, address, confirm: true) in [:finished, :unseen]
      :error -> true
    end
  end

  defp iso(nil), do: nil
  defp iso(%DateTime{} = at), do: DateTime.to_iso8601(at)
end
