defmodule SymphonyElixir.SymphonyPlusPlus.MCP.CostlyWait do
  @moduledoc false

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.{BranchPattern, OperationalLineage, Ownership}
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.ProductTree.DependencyEdge
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.{DeliveryResolution, OperatorReport, WorkRequest}

  @hour 3_600

  @spec note(module(), WorkRequest.t(), Terminal.t() | nil, [map()], map()) :: String.t() | nil
  def note(repo, request, terminal, rows, deliveries) do
    now = DateTime.utc_now()

    # Nothing can have waited an hour before its prerequisite was dispatched.
    if Enum.any?(rows, &old_enough?(&1, now)) and OperatorReport.blockers(request.report) == [] and recipient?(repo, request.id, terminal) do
      gates = %{
        now: now,
        deliveries: deliveries,
        successors: successors(repo, deliveries),
        edges: edges(repo, request.id),
        resumed: resumed(request)
      }

      sources = Map.new(rows, &{&1.id, &1})

      rows
      |> Enum.flat_map(&wait(&1, sources, gates))
      |> Enum.group_by(&elem(&1, 0), &elem(&1, 1))
      |> Enum.map(fn {id, waits} -> {Enum.sum(waits), Enum.max(waits), id, length(waits)} end)
      |> Enum.filter(fn {sum, longest, _, _} -> sum >= 2 * @hour and longest >= @hour end)
      |> Enum.max(fn -> nil end)
      |> message(sources)
    end
  end

  defp old_enough?(%{package: %{dispatched_at: %DateTime{} = at}}, now), do: DateTime.diff(now, at) >= @hour
  defp old_enough?(_row, _now), do: false

  defp recipient?(_repo, _id, %Terminal{role: "chief"}), do: true
  defp recipient?(repo, id, %Terminal{key: key}), do: match?(%{terminal_key: ^key}, Ownership.owner(repo, id))
  defp recipient?(_repo, _id, nil), do: false

  defp edges(repo, id) do
    repo.all(
      from(edge in DependencyEdge,
        where: edge.work_request_id == ^id and edge.kind in ["depends_on", "blocks"],
        select: {edge.kind, edge.source_id, edge.target_id, edge.updated_at}
      )
    )
    |> Enum.group_by(
      fn
        {"depends_on", from, to, _} -> {from, to}
        {"blocks", from, to, _} -> {to, from}
      end,
      &elem(&1, 3)
    )
  end

  defp resumed(request) do
    case request.report["parking"]["resumed_at"] do
      nil ->
        List.wrap(request.restored_at)

      at ->
        {:ok, resumed_at, _} = DateTime.from_iso8601(at)
        [resumed_at | List.wrap(request.restored_at)]
    end
  end

  defp wait(%{raw_status: "planned", work_package: %{dependency_signal: %{unmet_work_package_ids: [id]} = deps}} = row, sources, gates) do
    with %{raw_status: status} = source when status in ["dispatched", "ready"] <- sources[id],
         :ok <- BranchPattern.validate(row.work_package.branch_pattern),
         true <- available?(row) and available?(source),
         true <- get_in(source.work_package, [:dependency_signal, :unmet_work_package_ids]) in [nil, []],
         [edge | rest] <- gates.edges[{row.id, id}],
         inputs = deps.inputs ++ (get_in(source.work_package, [:dependency_signal, :inputs]) || []),
         starts = [edge, row.package.inserted_at, source.package.dispatched_at | rest],
         dates = starts ++ other_deliveries(inputs, gates) ++ cleared(row, source, gates),
         true <- Enum.all?(dates, &is_struct(&1, DateTime)),
         seconds when seconds > 0 <- DateTime.diff(gates.now, Enum.max(dates, DateTime)) do
      [{id, seconds}]
    else
      _unproven -> []
    end
  end

  defp wait(_row, _sources, _gates), do: []

  defp available?(row) do
    not row.work_package.blocker_state.active? and row.work_package.stacked_on == [] and
      "dependency_cycle" not in row.merge_eligibility.reason_codes
  end

  defp successors(repo, deliveries) do
    retired =
      for {id, delivery} <- deliveries, delivery.outcome in ["superseded", "skipped"] do
        %{id: id, work_request_id: delivery.work_request_id}
      end

    OperationalLineage.delivery_successors(repo, retired)
  end

  defp other_deliveries(inputs, gates) do
    for %{work_package_id: id, status: "satisfied"} <- inputs, date <- delivery_dates(id, gates), do: date
  end

  # Only walk inputs already resolved by the execution graph. All successors
  # must have delivered, and the latest record bounds the start of the wait.
  defp delivery_dates(id, gates) do
    case gates.deliveries[id] do
      %{outcome: outcome, recorded_at: at} when outcome in ["superseded", "skipped"] ->
        with {:ok, successors} <- gates.successors,
             [_ | _] = ids <- DeliveryResolution.successor_ids(id, gates.deliveries, successors) do
          [at | Enum.flat_map(ids, &delivery_dates(&1, gates))]
        else
          _unavailable -> [nil]
        end

      %{recorded_at: at} ->
        [at]

      _missing ->
        [nil]
    end
  end

  defp cleared(row, source, gates) do
    blockers = for item <- [row, source], at = item.work_package.blocker_state.latest_gate_at, do: at
    gates.resumed ++ blockers
  end

  defp message(nil, _sources), do: nil

  defp message({sum, _, id, count}, sources) do
    pr = get_in(sources, [id, :work_package, :pr_signal, :number])
    label = if pr, do: "#{id} (PR ##{pr})", else: id
    noun = if count == 1, do: "package", else: "packages"
    hours = div(sum, @hour)

    "#{label} alone blocks #{count} planned #{noun} (#{hours} estimated task-hours). Check the plan for work that could start independently."
  end
end
