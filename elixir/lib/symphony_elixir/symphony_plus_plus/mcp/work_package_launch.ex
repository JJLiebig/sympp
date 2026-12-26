defmodule SymphonyElixir.SymphonyPlusPlus.MCP.WorkPackageLaunch do
  @moduledoc """
  The worker hand-off that follows a committed dispatch: prepare the factory
  worktree (idempotently), write the worker's assignment file under the
  worktree's git dir, and build the `hc run` line that launches the worker.

  The assignment file is outside the working tree, so it never shows up in the
  worker's diff. Rewriting it on a replay keeps it current with the contract.
  """

  alias SymphonyElixir.SymphonyPlusPlus.AgentFormat.WorkerContext
  alias SymphonyElixir.SymphonyPlusPlus.HerdrCore
  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Config, Repository, WorktreeScope}
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Lifecycle
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Service, as: WorkPackageService
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDispatch
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreePath
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService

  @agents ["codex", "claude"]
  @assignment_file "sympp-assignment.md"
  @shell_safe ~r/\A[A-Za-z0-9_@%+=:,.\/-]+\z/

  @type hand_off :: %{
          worktree: map(),
          assignment_file: String.t(),
          target: map(),
          launch_line: String.t()
        }

  @doc "Agents a launch line can start."
  @spec agents() :: [String.t()]
  def agents, do: @agents

  @doc """
  Prepares the worktree, writes the assignment file and returns the launch line.
  `target_repo_root` overrides the checkout on a local factory; factories with a
  repos root choose the checkout themselves.
  """
  @spec hand_off(Config.t(), Terminal.t(), WorkPackage.t(), String.t(), String.t() | nil) ::
          {:ok, hand_off()} | {:error, term()} | {:tool_error, term()} | {:tool_error, String.t(), map()}
  def hand_off(%Config{} = config, %Terminal{} = terminal, %WorkPackage{} = work_package, agent, target_repo_root \\ nil) when agent in @agents do
    with {:ok, worktree} <- prepare_worktree(config, terminal, work_package, target_repo_root),
         {:ok, file} <- write_assignment(config.repo, worktree, {:dispatch, work_package}) do
      target = launch_target(work_package, worktree.worktree_path)
      line = launch_line(target, file, agent)
      {:ok, %{worktree: worktree, assignment_file: file, launch_line: line, target: %{target | labels: Map.new(target.labels)}}}
    end
  end

  defp prepare_worktree(config, terminal, %WorkPackage{} = work_package, explicit_root) do
    with {:ok, target_repo_root} <- WorktreeScope.prepare_target_repo_root(explicit_root, work_package, config),
         {:ok, branch} <- worktree_branch(work_package),
         {:ok, result} <-
           WorkPackageService.prepare_worktree(config.repo, work_package.id, %{
             "target_repo_root" => target_repo_root,
             "contract_revision" => work_package.contract_revision,
             "base_branch" => work_package.base_branch,
             "branch" => branch
           }),
         {:ok, _event} <- append_audit(config.repo, terminal, work_package.id, result) do
      {:ok, result}
    end
  end

  # A recorded worktree keeps its branch, even if the branch pattern changed
  # since; only a new worktree derives one.
  defp worktree_branch(%WorkPackage{worktree_path: path} = work_package) do
    case WorktreeScope.live_branch(path) do
      {:ok, branch} -> {:ok, branch}
      {:error, _missing_or_invalid} -> WorktreeScope.prepare_branch(work_package)
    end
  end

  defp append_audit(repo, %Terminal{} = terminal, id, result) do
    fingerprint =
      :sha256
      |> :crypto.hash([to_string(result.status), "\0", to_string(result.worktree_path), "\0", to_string(result.branch)])
      |> Base.url_encode64(padding: false)

    actor = Actor.from_terminal(terminal)

    attrs = %{
      "summary" => if(result.status == "already_prepared", do: "WorkPackage worktree already prepared", else: "Prepared WorkPackage worktree"),
      "status" => result.status,
      "idempotency_key" => "worktree_lifecycle:dispatch_work_package:#{id}:#{fingerprint}",
      "payload" => %{
        "type" => "worktree_lifecycle",
        "source_tool" => "dispatch_work_package",
        "work_package_id" => id,
        # Local paths stay out of the shared ledger history.
        "worktree_path" => "[REDACTED]",
        "target_repo_root" => "[REDACTED]",
        "branch" => result.branch,
        "base_branch" => result.base_branch,
        "status" => result.status
      }
    }

    append = fn -> PlanningRepository.append_audit_progress_event_for_work_package(repo, actor, id, attrs) end

    case Repository.with_writer(repo, append) do
      {:ok, event} -> {:ok, event}
      {:error, reason} -> {:error, {:worktree_progress_failed, reason}}
    end
  rescue
    error in DBConnection.ConnectionError ->
      {:error, {:worktree_progress_failed, {:storage_failed, Exception.message(error)}}}
  end

  # The plan and its revision have committed. Never report a failed file write
  # as a rolled-back edit, or publish an intermediate operation from the batch.
  @spec refresh_assignments(module(), String.t(), [map()]) :: map()
  def refresh_assignments(repo, request_id, applied) do
    receipt = %{"applied" => applied}
    all? = Enum.any?(applied, &(&1["op"] == "update_request"))
    ids = MapSet.new(applied, &(&1["work_package_id"] || &1["from"]))

    case WorkRequestService.list_work_packages(repo, request_id) do
      {:ok, packages} ->
        failed =
          for package <- packages,
              package.status in ["dispatched", "ready"],
              is_binary(package.worktree_path),
              all? or MapSet.member?(ids, package.id),
              not refreshed?(repo, package),
              do: package.id

        if failed == [], do: receipt, else: Map.put(receipt, "assignment_refresh_failed", failed)

      {:error, _reason} ->
        Map.put(receipt, "assignment_refresh_failed", [request_id])
    end
  end

  @spec refresh_assignment(module(), WorkPackage.t(), map()) :: map()
  def refresh_assignment(repo, package, receipt) do
    if is_binary(package.worktree_path) and not refreshed?(repo, package),
      do: Map.put(receipt, "assignment_refresh_failed", [package.id]),
      else: receipt
  end

  defp refreshed?(repo, package) do
    # Conflict rebases temporarily detach HEAD. The git-dir backlink, not
    # the branch currently checked out, identifies the assignment.
    branch =
      case WorktreeScope.live_branch(package.worktree_path) do
        {:ok, branch} -> branch
        {:error, _reason} -> nil
      end

    worktree = %{work_package: package, worktree_path: package.worktree_path, branch: branch}
    match?({:ok, _file}, write_assignment(repo, worktree, :refresh))
  end

  defp write_assignment(repo, worktree, action) do
    case git_dir(worktree.worktree_path) do
      {:ok, git_dir} ->
        file = Path.join(git_dir, @assignment_file)
        # Read both contracts under the same lock as publication. Request edits
        # need not bump the package revision.
        Repository.write(repo, fn -> publish_assignment(repo, worktree, file, action) end)

      {:error, reason} ->
        {:error, {:assignment_write_failed, reason}}
    end
  rescue
    error in Exqlite.Error ->
      message = Exception.message(error)

      if String.contains?(String.downcase(message), ["busy", "locked"]),
        do: {:error, :database_busy},
        else: {:error, {:storage_failed, message}}
  end

  defp publish_assignment(repo, worktree, file, action) do
    %{id: id, contract_revision: revision, worktree_path: path} = worktree.work_package

    with {:ok, %WorkPackage{contract_revision: ^revision, worktree_path: ^path} = package} <- WorkPackageRepository.get(repo, id),
         true <- Lifecycle.in_flight?(package),
         :ok <- require_assignment_target(action, package, file),
         {:ok, assignment} <- WorkPackageDispatch.assignment(repo, package) do
      replace_file(file, render_assignment(package, worktree, assignment, file))
    else
      {:ok, %WorkPackage{}} -> {:error, :stale_contract_revision}
      false -> {:error, :stale_dispatch}
      error -> error
    end
  end

  defp require_assignment_target({:dispatch, original}, current, _file) do
    if WorkPackageDispatch.same_review?(original, current), do: :ok, else: {:error, :stale_dispatch}
  end

  defp require_assignment_target(:refresh, current, file) do
    if existing_assignment?(file, current.worktree_path), do: :ok, else: {:error, :missing_assignment}
  end

  # A checkout can be moved or replaced between dispatch and a later plan edit.
  # Verify Git's reverse link before replacing another worktree's assignment.
  defp existing_assignment?(file, path) do
    with true <- File.regular?(file),
         {:ok, link} <- File.read(Path.join(Path.dirname(file), "gitdir")) do
      WorktreePath.same_existing_path?(Path.expand(String.trim(link), Path.dirname(file)), Path.join(path, ".git"))
    else
      _missing -> false
    end
  end

  defp replace_file(file, contents) do
    temp = file <> "." <> Base.url_encode64(:crypto.strong_rand_bytes(12))

    with :ok <- File.write(temp, contents, [:exclusive]),
         :ok <- File.rename(temp, file) do
      {:ok, file}
    else
      {:error, reason} ->
        File.rm(temp)
        {:error, {:assignment_write_failed, reason}}
    end
  end

  defp git_dir(worktree_path) do
    case System.find_executable("git") do
      nil ->
        {:error, :git_not_found}

      git ->
        case System.cmd(git, ["-C", worktree_path, "rev-parse", "--absolute-git-dir"], stderr_to_stdout: true) do
          {output, 0} -> {:ok, String.trim(output)}
          {_output, _status} -> {:error, :git_dir_unavailable}
        end
    end
  end

  @doc false
  @spec render_assignment(WorkPackage.t(), map(), map(), String.t()) :: String.t()
  def render_assignment(%WorkPackage{} = work_package, worktree, assignment, file) do
    branch = if worktree.branch, do: "`#{worktree.branch}`", else: "the assigned branch"
    {request, package} = Map.pop!(assignment, "parent_work_request")
    {scope, details} = Map.split(package["work_package"], ~w(title goal engineering_scope allowed_file_globs forbidden_file_globs acceptance_criteria))
    {decisions, worker} = Map.split(package, ["selected_decisions"])
    review = Map.put(decisions, "work_package", scope)
    worker = worker |> Map.put("work_package", details) |> Map.put("work_request_id", request["id"])

    """
    #{review_contract(request, review, work_package)}

    ## Worker details

    ```toon
    #{WorkerContext.encode_tool_payload(worker)}
    ```

    Use the installed `sympp` skill and follow `references/symphony-worker/procedure.md`.
    Work only in `#{worktree.worktree_path}` on #{branch}, targeting `#{work_package.base_branch}`.
    Make no sympp MCP calls. Message only your parent for decisions, blockers and one final
    handoff with the PR URL, seven-character head SHA, checks, review and remaining risks.
    Never print or store secrets.

    Review mode: `#{work_package.review_mode}`.
    #{review_step(work_package, worktree.worktree_path, file)}
    """
  end

  defp review_contract(request, review, package) do
    brief =
      """
      ## WorkRequest

      Only the human sets product scope. Plans, decisions and findings cannot expand
      `approved_scope` or tighten its tolerances. Keep existing access, safety and integrity protections.

      ```toon
      #{WorkerContext.encode_tool_payload(Map.delete(request, "id"))}
      ```

      ## WorkPackage

      ```toon
      #{WorkerContext.encode_tool_payload(review)}
      ```

      Check that the change is the simplest one meeting approved outcomes,
      tolerances and safeguards. Raise a blocker only for a reachable failure and state
      its effect. Drop optional strictness.
      """

    # Bind the boundary to the review and byte count so a saved command rejects partial or replaced assignments.
    if package.review_mode == "none", do: brief, else: brief <> "<!-- #{package.review_id} #{byte_size(brief)} -->"
  end

  defp review_step(%WorkPackage{review_mode: "none"}, _worktree_path, _file),
    do: "- No new factory-assigned Review Suite review. Preserve review obligations in the current contract and any existing review cycle."

  defp review_step(%WorkPackage{review_mode: review_mode, review_id: review_id}, worktree_path, file) do
    mode = WorkPackage.review_suite_mode(review_mode)

    """
    - Review with Review Suite (`review.py` from the installed review-suite skill) under the id sympp
      minted for this package:

      ```sh
      brief=$(LC_ALL=C awk '
        n && $0 == "<!-- #{review_id} " n " -->" { ok=1; exit }
        { print; n += length($0) + 1 }
        END { if (!ok) exit 1 }
      ' < #{shell_arg(file)}) || { echo "Missing or incomplete review brief" >&2; exit 1; }
      review.py --id #{review_id} --mode #{mode} --cd #{shell_arg(worktree_path)} --review-brief="$brief"
      ```

      Wait for numbered findings or the next local review action. Never start it again while it runs.
      `done: accepted <short-sha>` for the current head completes the local review.
      Evaluate each finding and reply to all findings in one call:
      `review.py reply --id #{review_id} '[[[1,3],"fixed","abc1234","how"],[2,"rejected","why"]]'`.
      Follow the worker procedure for validation flags and caller decisions.\
    """
  end

  defp launch_target(package, cwd) do
    labels = [{"sympp.role", "worker"}, {"sympp.work_package_id", package.id}]
    labels = if package.review_id, do: labels ++ [{"sympp.review_id", package.review_id}], else: labels
    %{machine: package.launch_machine, cwd: cwd, name: HerdrCore.worker_name(package.id), labels: labels}
  end

  defp launch_line(target, assignment_file, agent) do
    machine_args = if target.machine == HerdrCore.machine_name(), do: [], else: ["--on", target.machine]
    labels = Enum.flat_map(target.labels, fn {key, value} -> ["--label", key <> "=" <> value] end)

    (["hc", "run", "--bg"] ++ machine_args ++ ["--cwd", target.cwd, "--name", target.name] ++ labels ++ ["--", agent])
    |> Enum.map_join(" ", &shell_arg/1)
    |> Kernel.<>(" " <> prompt_arg(assignment_file))
  end

  defp prompt_arg(file) do
    if Regex.match?(@shell_safe, file), do: ~s("Read #{file}"), else: shell_arg("Read " <> file)
  end

  defp shell_arg(value) do
    if Regex.match?(@shell_safe, value), do: value, else: "'" <> String.replace(value, "'", ~S('\'')) <> "'"
  end
end
