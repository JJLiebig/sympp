defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequests.Wakes do
  @moduledoc false

  import Ecto.Query, only: [from: 2, subquery: 1]

  alias SymphonyElixir.SymphonyPlusPlus.{DashboardPubSub, HerdrCore, Ownership}
  alias SymphonyElixir.SymphonyPlusPlus.Observer.Observation
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.{Terminal, WorkedOn}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.{BlockerObservations, DeliveryBoard, Phase, WorkRequest}

  @type vacancy :: {String.t(), String.t(), String.t()}
  @type mark :: nil | :unresolved | {:merge, String.t(), String.t()}
  @type notice :: {String.t(), String.t(), mark()}
  @type batch :: {:owners, [notice()]} | {:vacancies, [vacancy()]}

  @doc "Owner notices for already stored blocker transitions."
  @spec blocker_notices([BlockerObservations.transition()]) :: [notice()]
  def blocker_notices(changes) do
    include_cleared? = pr_wakes_enabled?()

    for {id, target, state} <- changes,
        include_cleared? or state != "cleared",
        do: {id, "#{target["id"]} #{state}. #{action(state)}", nil}
  end

  @doc """
  Notices for WorkRequests that entered `unresolved` and, when enabled,
  merge-eligible packages on a head not yet announced. Each is marked only when
  it is sent, so an owner who is missing or unreachable now hears once they can.
  """
  @spec owner_notices(module()) :: [notice()]
  def owner_notices(repo) do
    merges = if pr_wakes_enabled?(), do: merge_notices(repo), else: []
    merges ++ unresolved_notices(repo)
  end

  # Terminal input can interrupt agents during compaction.
  defp pr_wakes_enabled?, do: Application.get_env(:symphony_elixir, :sympp_pr_wakes_enabled, false) == true

  defp merge_notices(repo) do
    requests =
      repo.all(
        from(package in WorkPackage,
          join: request in WorkRequest,
          on: request.id == package.work_request_id,
          join: observation in Observation,
          on: observation.work_package_id == package.id,
          where: package.status == "ready" and is_nil(request.archived_at) and is_nil(request.operator_completed_at),
          where: fragment("json_extract(?, '$.head_sha') IS NOT ?", observation.pr, observation.woken_head),
          distinct: true,
          select: request.id
        )
      )

    for id <- requests,
        {:ok, board} <- [DeliveryBoard.project(repo, id)],
        not Enum.any?(board.blockers, &Map.has_key?(&1, :hold)),
        %{merge_eligibility: %{eligible: true}, operational_state: %{key: key, activity_signal: signal}} = row <-
          board.work_packages,
        key != "needs_closeout" and signal["next_action"] == "merge_pr" and signal["next_actor"] == "orchestrator",
        %{head_sha: "" <> head, repository: "" <> repo_name, number: number} <- [row.work_package[:pr_signal]],
        do: {id, "#{row.id} #{repo_name}##{number} ready at #{String.slice(head, 0, 7)}. Merge.", {:merge, row.id, head}}
  end

  # A request is told once per entry into `unresolved`. Leaving the phase, seen
  # by a later sweep, clears the mark.
  defp unresolved_notices(repo) do
    packages = from(package in WorkPackage, where: package.work_request_id == parent_as(:request).id, select: 1)
    live = from(package in packages, where: package.status != "ended")

    requests =
      repo.all(
        from(request in WorkRequest,
          as: :request,
          where:
            request.unresolved_woken or
              (is_nil(request.archived_at) and is_nil(request.operator_completed_at) and
                 exists(subquery(packages)) and not exists(subquery(live)))
        )
      )

    case Phase.load(repo, requests) do
      {:ok, phases} ->
        {entered, left} = Enum.split_with(requests, &(phases[&1.id].phase == "unresolved"))
        left = for request <- left, request.unresolved_woken, do: request.id
        repo.update_all(from(request in WorkRequest, where: request.id in ^left), set: [unresolved_woken: false])
        for request <- entered, not request.unresolved_woken, do: {request.id, "Unresolved. Complete or replan.", :unresolved}

      {:error, _reason} ->
        []
    end
  end

  @spec vacancies(module(), HerdrCore.snapshot(), DateTime.t()) :: [vacancy()]
  def vacancies(repo, %{core_id: core_id, terminals: terminals}, read_at) do
    {:ok, vacated} = repo.transaction(fn -> mark_vacancies(repo, core_id, terminals, read_at) end, mode: :immediate)
    if vacated != [], do: DashboardPubSub.broadcast_changed()

    chiefs =
      Enum.sort(
        for {address, %{"state" => "live", "labels" => %{"sympp.role" => "chief"} = labels}} <- terminals,
            do: {address, Terminal.key(core_id, address), labels["sympp.domain"]}
      )

    for {request, owner} <- vacated,
        key = chief(request, owner, terminals, chiefs),
        do: {request.id, request.vacated_owner_id, key}
  end

  # A detach can end authority without proving the terminal is gone. Confirm
  # the latest owner against its own fresh roster before marking a vacancy.
  defp mark_vacancies(repo, core_id, terminals, read_at) do
    vacancies =
      for {request, owner_id, key} <- ended_owners(repo, read_at),
          {^core_id, address} <- [Terminal.split_key(key)],
          terminals[address] == nil or match?(%{"state" => "finished"}, terminals[address]),
          do: {request, owner_id, address}

    {:ok, phases} = Phase.load(repo, Enum.map(vacancies, &elem(&1, 0)))

    for {request, owner_id, address} <- vacancies,
        phases[request.id].phase != "done",
        do: {repo.update!(Ecto.Changeset.change(request, vacated_owner_id: owner_id)), address}
  end

  defp ended_owners(repo, read_at) do
    newer =
      from(row in WorkedOn,
        where: row.subject_kind == "work_request" and row.subject_id == parent_as(:owner).subject_id,
        where:
          row.started_at > parent_as(:owner).started_at or row.state == "live" or
            (row.started_at == parent_as(:owner).started_at and row.id > parent_as(:owner).id),
        select: 1
      )

    repo.all(
      from(owner in WorkedOn,
        as: :owner,
        join: request in WorkRequest,
        on: request.id == owner.subject_id and is_nil(request.vacated_owner_id),
        where: [subject_kind: "work_request", role: "orchestrator", state: "finished", finish_reason: "terminal_finished"],
        where: owner.started_at < ^read_at and not exists(subquery(newer)),
        where: is_nil(request.archived_at) and is_nil(request.operator_completed_at),
        select: {request, owner.id, owner.terminal_key}
      )
    )
  end

  # Who hears about a vacancy: the live chief that started the ended owner, else
  # a chief of the domain the request was dispatched under (its creator first),
  # else the chief that created it, else the only chief. With several chiefs and
  # none of these, nobody is told; the board shows the request without an owner.
  defp chief(request, owner, terminals, chiefs) do
    starter(owner, terminals, chiefs, MapSet.new()) || linked(request, chiefs) || only(chiefs)
  end

  defp linked(request, chiefs) do
    domain = request.dispatched_by["domain"]
    creator = request.creator_terminal

    ranked =
      for {_address, key, candidate} <- chiefs,
          (domain != nil and candidate == domain) or key == creator,
          do: {candidate != domain, key != creator, key}

    if ranked != [], do: ranked |> Enum.min() |> elem(2)
  end

  defp only([{_address, key, _domain}]), do: key
  defp only(_chiefs), do: nil

  defp starter(address, terminals, chiefs, seen) do
    parent = get_in(terminals, [address, "parent"])

    cond do
      not is_binary(parent) or MapSet.member?(seen, parent) -> nil
      chief = List.keyfind(chiefs, parent, 0) -> elem(chief, 1)
      true -> starter(parent, terminals, chiefs, MapSet.put(seen, parent))
    end
  end

  @spec deliver(module(), batch()) :: :ok
  def deliver(_repo, {_kind, []}), do: :ok

  def deliver(repo, batch) do
    if match?({:ok, _fresh}, HerdrCore.refresh()), do: send_batch(repo, batch)
    :ok
  end

  # A notice is marked just before its line is sent. A failed send may still
  # have submitted text, so it is not retried.
  defp send_batch(repo, {:owners, notices}) do
    for {key, notices} <- Enum.group_by(notices, &owner_key(repo, elem(&1, 0))),
        key != nil,
        lines = for({id, text, mark} <- notices, open?(repo, repo.get(WorkRequest, id)), mark(repo, id, mark), do: "#{id} #{text}"),
        lines != [],
        do: HerdrCore.deliver(key, lines |> Enum.uniq() |> Enum.sort() |> Enum.join(" | ") |> envelope())
  end

  defp send_batch(repo, {:vacancies, vacancies}) do
    for {id, owner_id, key} <- vacancies,
        %WorkRequest{vacated_owner_id: ^owner_id} = request <- [repo.get(WorkRequest, id)],
        open?(repo, request),
        do: HerdrCore.deliver(key, envelope("#{id} No owner. Assign an orchestrator."))
  end

  defp mark(_repo, _id, nil), do: true

  defp mark(repo, id, :unresolved) do
    match?({:ok, %{phase: "unresolved"}}, Phase.load_one(repo, repo.get(WorkRequest, id))) and
      match?({1, _rows}, repo.update_all(unmarked(id), set: [unresolved_woken: true]))
  end

  defp mark(repo, _id, {:merge, package_id, head}) do
    query = from(observation in Observation, where: observation.work_package_id == ^package_id)
    query = from(observation in query, where: fragment("? IS NOT ?", observation.woken_head, ^head))
    match?({1, _rows}, repo.update_all(query, set: [woken_head: head]))
  end

  defp unmarked(id), do: from(request in WorkRequest, where: request.id == ^id and not request.unresolved_woken)

  defp owner_key(repo, id) do
    with %WorkedOn{terminal_key: key} <- Ownership.owner(repo, id), do: key
  end

  defp open?(repo, %WorkRequest{archived_at: nil, operator_completed_at: nil} = request) do
    match?({:ok, %{phase: phase}} when phase != "done", Phase.load_one(repo, request))
  end

  defp open?(_repo, _request), do: false

  defp action("cleared"), do: "Dispatch."
  defp action("impossible"), do: "Replan."

  defp envelope(line), do: "<sympp> #{line}</sympp>"
end
