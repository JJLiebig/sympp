defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequests.PlanEdit do
  @moduledoc """
  Applies an ordered list of plan operations to one WorkRequest in one
  transaction. Any failing operation rolls back the whole edit and is reported
  with its index.

  Operations, each a map with an `"op"` key:

    * `update_request` - changes the WorkRequest title, description or constraints;
    * `add_package` - a new planned package: its contract, an optional `group`
      path and an optional `key` that later operations in the same edit can reference;
    * `update_package` - `work_package_id`, `expected_revision` and a contract
      `patch` (which may set or clear `group`);
    * `set_dependency` - `from` depends on `to`; creates the dependency or
      updates its justification (`reason` and `blocked_step`);
    * `remove_dependency` - removes the dependency of `from` on `to`.

  A package reference is a WorkPackage id in this WorkRequest or the `key` of
  an earlier `add_package`.
  """

  import Ecto.Query, only: [from: 2]

  alias SymphonyElixir.SymphonyPlusPlus.ProductTree.{DependencyEdge, ExecutionGraph}
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Lifecycle
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.ReviewContinuity
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.{BlockerObservations, BlockerTarget}
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Phase
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Repository
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest

  @ops ["update_request", "add_package", "update_package", "set_dependency", "remove_dependency"]
  @required_contract_strings ["title", "goal"]
  @required_contract_lists ["acceptance_criteria", "validation_steps", "stop_conditions"]
  @hard_edge_kinds ["depends_on", "blocks"]

  @type applied :: map()
  @type op_error :: {:op_failed, non_neg_integer(), String.t(), term()}
  @type blocker_result :: {:ok, map(), :changed | :unchanged} | {:error, term()}

  @spec ops() :: [String.t()]
  def ops, do: @ops

  @doc """
  Applies `ops` in order. Returns what each operation did, in order, or the
  first failure: `{:op_failed, index, op, reason}`, or a WorkRequest-level
  reason such as `:work_request_archived`.
  """
  @spec run(module(), String.t(), [map()], String.t() | nil, map()) ::
          {:ok, [applied()]} | {:error, op_error() | term()}
  def run(repo, work_request_id, ops, created_by, repo_keys) when is_atom(repo) and is_binary(work_request_id) and is_list(ops) do
    repo.transaction(fn ->
      with :ok <- require_authoring(repo, work_request_id),
           {:ok, applied} <- apply_ops(repo, work_request_id, ops, created_by, repo_keys) do
        applied
      else
        {:error, reason} -> repo.rollback(reason)
      end
    end)
  end

  @doc "Records a package blocker as a plan edge in the caller's transaction."
  @spec set_blocker(module(), WorkPackage.t(), map(), String.t() | nil) :: blocker_result()
  def set_blocker(repo, package, %{target: %{"id" => to}, active: active, summary: summary} = blocker, created_by) do
    from = package.id
    context = %{repo: repo, work_request_id: package.work_request_id, created_by: created_by, keys: %{}}

    with :ok <- require_distinct(from, to),
         {:ok, ^to} <- resolve(to, context),
         edges = dependency_edges(context, from, to),
         {:ok, changed} <- change_blocker_edge(edges, from, to, active, summary, context),
         {:ok, graph} <- ExecutionGraph.evaluate(repo, package.work_request_id),
         edge = Enum.find(graph.effective_edges, &(&1.dependent_work_package_id == from and &1.prerequisite_work_package_id == to)),
         :ok <- require_acyclic_blocker(repo, package.id, blocker, graph, edge) do
      blocker_receipt(blocker, BlockerTarget.dependency_state(if(edge, do: edge.waiting_for, else: [])), changed)
    else
      {:error, {:self_dependency, _id}} -> {:error, :blocker_cycle}
      error -> error
    end
  end

  defp require_acyclic_blocker(_repo, _package_id, %{active: false}, _graph, _edge), do: :ok

  defp require_acyclic_blocker(repo, package_id, blocker, graph, edge) do
    if ExecutionGraph.blocker_cycle?(graph, edge),
      do: {:error, :blocker_cycle},
      else: BlockerObservations.require_acyclic(repo, {"work_package", package_id}, [blocker.target])
  end

  defp change_blocker_edge([], _from, _to, false, _summary, _context), do: {:ok, :unchanged}
  defp change_blocker_edge([%{reason: summary}], _from, _to, true, summary, _context), do: {:ok, :unchanged}

  defp change_blocker_edge(edges, from, to, true, summary, context) do
    with :ok <- write_dependency(edges, from, to, summary, context), do: {:ok, :changed}
  end

  defp change_blocker_edge(_edges, from, to, false, _summary, context) do
    with :ok <- remove_dependency(from, to, context), do: {:ok, :changed}
  end

  defp blocker_receipt(blocker, state, changed) do
    {:ok, Map.merge(%{blocker | active: state != "cleared"}, BlockerTarget.present(blocker.target, state, blocker.summary)), changed}
  end

  defp require_authoring(repo, work_request_id) do
    case repo.get(WorkRequest, work_request_id) do
      nil -> {:error, :not_found}
      %WorkRequest{operator_completed_at: %DateTime{}, archived_at: nil} -> {:error, {:work_request_terminal, "done"}}
      %WorkRequest{} = work_request -> Phase.require_writable(work_request)
    end
  end

  defp apply_ops(repo, work_request_id, ops, created_by, repo_keys) do
    context = %{
      repo: repo,
      work_request_id: work_request_id,
      created_by: created_by,
      keys: %{},
      originals: %{},
      updates: %{}
    }

    ops
    |> Enum.with_index()
    |> Enum.reduce_while({:ok, context, []}, fn {op, index}, {:ok, context, applied} ->
      case apply_op(op, context) do
        {:ok, context, result} -> {:cont, {:ok, context, [result | applied]}}
        {:error, reason} -> {:halt, {:error, {:op_failed, index, op_name(op), reason}}}
      end
    end)
    |> case do
      {:ok, context, applied} -> check_updates(context, repo_keys, Enum.reverse(applied))
      {:error, _reason} = error -> error
    end
  end

  defp check_updates(context, _keys, applied) when map_size(context.updates) == 0, do: {:ok, applied}

  defp check_updates(context, keys, applied) do
    with {:ok, snapshot} <- ReviewContinuity.snapshot(context.repo, context.work_request_id, keys, context.originals) do
      # Keep operation receipts in order, but check only the final revision.
      final =
        for {receipt, index} <- Enum.with_index(applied),
            id = receipt["work_package_id"],
            updated = context.updates[id],
            receipt["revision"] == updated.contract_revision,
            do: {index, context.originals[id], updated}

      check_final(context.repo, final, keys, snapshot, applied)
    end
  end

  defp check_final(repo, final, keys, snapshot, applied) do
    Enum.reduce_while(final, {:ok, applied}, fn {index, old, updated}, result ->
      case ReviewContinuity.edit(repo, old, updated, keys, snapshot) do
        :ok -> {:cont, result}
        {:error, reason} -> {:halt, {:error, {:op_failed, index, "update_package", reason}}}
      end
    end)
  end

  defp op_name(%{"op" => op}) when op in @ops, do: op
  defp op_name(_op), do: nil

  defp apply_op(%{"op" => "update_request"} = op, context) do
    attrs =
      op
      |> Map.take(["title", "description", "constraints"])
      |> Map.new(fn
        {"description", value} -> {"human_description", value}
        entry -> entry
      end)

    with {:ok, request} <- Repository.update(context.repo, context.work_request_id, attrs) do
      {:ok, context, %{"op" => "update_request", "work_request_id" => request.id}}
    end
  end

  defp apply_op(%{"op" => "add_package", "depends_on" => refs}, _context) when refs not in [nil, []],
    do: {:error, {:invalid_field, "depends_on"}}

  defp apply_op(%{"op" => "add_package"} = op, context) do
    contract = Map.drop(op, ["op", "key", "depends_on"])

    with {:ok, key} <- optional_key(op, context),
         :ok <- require_complete_contract(contract),
         {:ok, work_package} <- Repository.add_work_package(context.repo, context.work_request_id, contract) do
      context = if key, do: put_in(context, [:keys, key], work_package.id), else: context

      receipt =
        %{"op" => "add_package", "work_package_id" => work_package.id, "revision" => work_package.contract_revision}
        |> put_present("key", key)

      {:ok, context, receipt}
    end
  end

  defp apply_op(%{"op" => "update_package"} = op, context) do
    with {:ok, ref} <- required_string(op, "work_package_id"),
         {:ok, expected_revision} <- expected_revision(op),
         {:ok, patch} <- patch(op),
         {:ok, work_package_id} <- resolve(ref, context),
         {:ok, work_package} <- Repository.get_work_package(context.repo, context.work_request_id, work_package_id),
         :ok <- require_revision(work_package, expected_revision),
         :ok <- require_mutable(work_package),
         :ok <- require_complete_contract(effective_contract(work_package, patch)),
         {:ok, updated} <- update_work_package(context, work_package, expected_revision, patch) do
      context =
        if Lifecycle.in_flight?(work_package) do
          %{context | originals: Map.put_new(context.originals, work_package_id, work_package), updates: Map.put(context.updates, work_package_id, updated)}
        else
          context
        end

      {:ok, context, %{"op" => "update_package", "work_package_id" => updated.id, "revision" => updated.contract_revision}}
    end
  end

  defp apply_op(%{"op" => "set_dependency"} = op, context) do
    with {:ok, from_ref} <- required_string(op, "from"),
         {:ok, to_ref} <- required_string(op, "to"),
         {:ok, reason} <- required_string(op, "reason"),
         {:ok, step} <- required_string(op, "blocked_step"),
         {:ok, from} <- resolve(from_ref, context),
         {:ok, to} <- resolve(to_ref, context),
         :ok <- require_distinct(from, to),
         :ok <- set_dependency(from, to, BlockerTarget.justification(reason, step), context) do
      {:ok, context, %{"op" => "set_dependency", "from" => from, "to" => to}}
    end
  end

  defp apply_op(%{"op" => "remove_dependency"} = op, context) do
    with {:ok, from_ref} <- required_string(op, "from"),
         {:ok, to_ref} <- required_string(op, "to"),
         {:ok, from} <- resolve(from_ref, context),
         {:ok, to} <- resolve(to_ref, context),
         :ok <- remove_dependency(from, to, context) do
      {:ok, context, %{"op" => "remove_dependency", "from" => from, "to" => to}}
    end
  end

  defp apply_op(_op, _context), do: {:error, {:invalid_op, @ops}}

  defp update_work_package(context, %WorkPackage{} = work_package, expected_revision, patch) do
    case Repository.update_work_package(context.repo, context.work_request_id, work_package.id, expected_revision, patch) do
      {:error, :stale_status} -> {:error, {:revision_conflict, work_package.status, work_package.contract_revision}}
      result -> result
    end
  end

  defp set_dependency(from, to, reason, context) do
    edges = dependency_edges(context, from, to)

    with :ok <- require_acyclic_edit(edges, from, to, context.repo) do
      write_dependency(edges, from, to, reason, context)
    end
  end

  # The execution graph already reports cycles made solely of plan edges.
  defp require_acyclic_edit([], from, to, repo) do
    BlockerObservations.require_acyclic(repo, {"work_package", from}, [%{"kind" => "work_package", "id" => to}], :declared)
  end

  defp require_acyclic_edit(_edges, _from, _to, _repo), do: :ok

  defp write_dependency([], from, to, reason, context) do
    state = BlockerTarget.state(context.repo, %{"kind" => "work_package", "id" => to}, %{})

    %{
      "work_request_id" => context.work_request_id,
      "source_kind" => "work_package",
      "source_id" => from,
      "target_kind" => "work_package",
      "target_id" => to,
      "kind" => "depends_on",
      "created_by" => context.created_by,
      "reason" => reason
    }
    |> DependencyEdge.create_changeset()
    |> Ecto.Changeset.put_change(:blocker_state, state)
    |> context.repo.insert()
    |> ok_or_error()
  end

  defp write_dependency(edges, _from, _to, reason, context) do
    attrs = %{"reason" => reason}
    Enum.reduce_while(edges, :ok, &update_edge(&1, &2, attrs, context))
  end

  defp update_edge(edge, :ok, attrs, context) do
    # Revising the explanation does not change when this edge began blocking.
    changeset =
      edge
      |> DependencyEdge.update_changeset(attrs)
      |> Ecto.Changeset.force_change(:updated_at, edge.updated_at)

    case changeset |> context.repo.update() |> ok_or_error() do
      :ok -> {:cont, :ok}
      error -> {:halt, error}
    end
  end

  defp remove_dependency(from, to, context) do
    case dependency_edges(context, from, to) do
      [] ->
        {:error, {:dependency_not_found, from, to}}

      edges ->
        Enum.each(edges, fn edge -> context.repo.delete!(edge) end)
        record_release(context, from, to)
    end
  end

  # Once an edge disappears, the remaining edges still need to reflect
  # when this prerequisite stopped blocking dispatch. A delivered package
  # stopped blocking at delivery, not when someone tidied up the plan.
  defp record_release(%{repo: repo, work_request_id: id}, dependent, removed) do
    released =
      case Phase.delivery_records(repo, [removed])[removed] do
        %{outcome: outcome, recorded_at: at} when outcome in ["pr_merged", "completed_no_pr"] -> at
        _unmet_or_unknown -> DateTime.utc_now(:microsecond)
      end

    remaining =
      from(edge in DependencyEdge,
        where: edge.work_request_id == ^id and edge.updated_at < ^released,
        where: (edge.kind == "depends_on" and edge.source_id == ^dependent) or (edge.kind == "blocks" and edge.target_id == ^dependent)
      )

    repo.update_all(remaining, set: [updated_at: released])
    :ok
  end

  # A dependency of `from` on `to` is stored as `from depends_on to`, or in
  # older ledgers as `to blocks from`.
  defp dependency_edges(context, from, to) do
    context.repo.all(
      from(edge in DependencyEdge,
        where:
          edge.work_request_id == ^context.work_request_id and edge.kind in @hard_edge_kinds and
            ((edge.kind == "depends_on" and edge.source_id == ^from and edge.target_id == ^to) or
               (edge.kind == "blocks" and edge.source_id == ^to and edge.target_id == ^from)),
        order_by: [asc: edge.created_at, asc: edge.id]
      )
    )
  end

  defp ok_or_error({:ok, _record}), do: :ok
  defp ok_or_error({:error, _reason} = error), do: error

  defp put_present(map, _key, nil), do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  defp resolve(ref, context) do
    case Map.fetch(context.keys, ref) do
      {:ok, id} ->
        {:ok, id}

      :error ->
        if context.repo.exists?(from(package in WorkPackage, where: package.id == ^ref and package.work_request_id == ^context.work_request_id)),
          do: {:ok, ref},
          else: {:error, {:unknown_work_package, ref}}
    end
  end

  defp optional_key(op, context) do
    case optional_string(op, "key") do
      {:ok, nil} -> {:ok, nil}
      {:ok, key} -> if Map.has_key?(context.keys, key), do: {:error, {:duplicate_key, key}}, else: {:ok, key}
      error -> error
    end
  end

  defp require_distinct(id, id), do: {:error, {:self_dependency, id}}
  defp require_distinct(_from, _to), do: :ok

  defp require_revision(%WorkPackage{contract_revision: revision}, revision), do: :ok

  defp require_revision(%WorkPackage{} = work_package, _expected),
    do: {:error, {:revision_conflict, work_package.status, work_package.contract_revision}}

  defp require_mutable(%WorkPackage{} = work_package) do
    cond do
      Lifecycle.ended?(work_package) -> {:error, {:work_package_ended, work_package.contract_revision}}
      Lifecycle.ready?(work_package) -> {:error, {:contract_frozen, work_package.contract_revision}}
      true -> :ok
    end
  end

  defp require_complete_contract(contract) do
    missing =
      Enum.reject(@required_contract_strings, &filled_string?(Map.get(contract, &1))) ++
        Enum.reject(@required_contract_lists, &string_list?(Map.get(contract, &1)))

    if missing == [], do: :ok, else: {:error, {:incomplete_contract, missing}}
  end

  defp effective_contract(%WorkPackage{} = work_package, patch) do
    Map.merge(
      %{
        "title" => work_package.title,
        "goal" => work_package.goal,
        "acceptance_criteria" => work_package.acceptance_criteria,
        "validation_steps" => work_package.validation_steps,
        "stop_conditions" => work_package.stop_conditions
      },
      patch
    )
  end

  defp expected_revision(op) do
    case Map.get(op, "expected_revision") do
      revision when is_integer(revision) and revision > 0 -> {:ok, revision}
      _revision -> {:error, {:invalid_field, "expected_revision"}}
    end
  end

  defp patch(op) do
    case Map.get(op, "patch") do
      %{} = patch when map_size(patch) > 0 -> {:ok, patch}
      _patch -> {:error, {:invalid_field, "patch"}}
    end
  end

  defp required_string(op, field) do
    case optional_string(op, field) do
      {:ok, nil} -> {:error, {:invalid_field, field}}
      result -> result
    end
  end

  defp optional_string(op, field) do
    case Map.get(op, field) do
      nil -> {:ok, nil}
      value when is_binary(value) -> if filled_string?(value), do: {:ok, String.trim(value)}, else: {:error, {:invalid_field, field}}
      _value -> {:error, {:invalid_field, field}}
    end
  end

  defp filled_string?(value), do: is_binary(value) and String.trim(value) != ""
  defp string_list?(values) when is_list(values), do: Enum.all?(values, &filled_string?/1)
  defp string_list?(_values), do: false
end
