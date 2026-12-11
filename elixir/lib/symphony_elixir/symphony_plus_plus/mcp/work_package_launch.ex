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
  alias SymphonyElixir.SymphonyPlusPlus.MCP.{Config, WorktreeScope}
  alias SymphonyElixir.SymphonyPlusPlus.Ownership.Terminal
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Actor
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.Planning.Repository, as: PlanningRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository, as: WorkPackageRepository
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Service, as: WorkPackageService
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackageDispatch
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DecisionLogEntry
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.Service, as: WorkRequestService

  @agents ["codex", "claude"]
  @assignment_file "sympp-assignment.md"
  @opening_words 80
  @decisions_shown 5
  @decision_chars 200
  @shell_safe ~r/\A[A-Za-z0-9_@%+=:,.\/-]+\z/

  @type hand_off :: %{
          worktree: map(),
          assignment_file: String.t(),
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
         {:ok, assignment} <- WorkPackageDispatch.assignment(config.repo, worktree.work_package),
         {:ok, decisions} <- WorkRequestService.list_decisions(config.repo, work_package.work_request_id),
         {:ok, file} <- write_assignment(config.repo, worktree, assignment, decisions) do
      line = launch_line(work_package, worktree.worktree_path, file, agent)
      {:ok, %{worktree: worktree, assignment_file: file, launch_line: line}}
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

  defp append_audit(repo, %Terminal{} = terminal, work_package_id, result) do
    fingerprint =
      :sha256
      |> :crypto.hash([to_string(result.status), "\0", to_string(result.worktree_path), "\0", to_string(result.branch)])
      |> Base.url_encode64(padding: false)

    actor = Actor.from_terminal(terminal)

    attrs = %{
      "summary" => if(result.status == "already_prepared", do: "WorkPackage worktree already prepared", else: "Prepared WorkPackage worktree"),
      "status" => result.status,
      "idempotency_key" => "worktree_lifecycle:dispatch_work_package:#{work_package_id}:#{fingerprint}",
      "payload" => %{
        "type" => "worktree_lifecycle",
        "source_tool" => "dispatch_work_package",
        "work_package_id" => work_package_id,
        # Local paths stay out of the shared ledger history.
        "worktree_path" => "[REDACTED]",
        "target_repo_root" => "[REDACTED]",
        "branch" => result.branch,
        "base_branch" => result.base_branch,
        "status" => result.status
      }
    }

    case PlanningRepository.append_audit_progress_event_for_work_package(repo, actor, work_package_id, attrs) do
      {:ok, event} -> {:ok, event}
      {:error, reason} -> {:error, {:worktree_progress_failed, reason}}
    end
  rescue
    error in DBConnection.ConnectionError ->
      {:error, {:worktree_progress_failed, {:storage_failed, Exception.message(error)}}}
  end

  defp write_assignment(repo, worktree, assignment, decisions) do
    case git_dir(worktree.worktree_path) do
      {:ok, git_dir} ->
        file = Path.join(git_dir, @assignment_file)
        package = worktree.work_package
        contents = render_assignment(package, worktree, assignment, decisions)

        # A move can commit while an existing worktree is being checked.
        # Publish only while the revision used for the assignment is current.
        repo.transact(fn -> publish_assignment(repo, package, file, contents) end, mode: :immediate)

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

  defp publish_assignment(repo, %WorkPackage{id: id, contract_revision: revision}, file, contents) do
    case WorkPackageRepository.get(repo, id) do
      {:ok, %WorkPackage{contract_revision: ^revision}} ->
        case File.write(file, contents) do
          :ok -> {:ok, file}
          {:error, reason} -> {:error, {:assignment_write_failed, reason}}
        end

      {:ok, %WorkPackage{}} ->
        {:error, :stale_contract_revision}

      error ->
        error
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
  @spec render_assignment(WorkPackage.t(), map(), map(), [DecisionLogEntry.t()]) :: String.t()
  def render_assignment(%WorkPackage{} = work_package, worktree, assignment, decisions) do
    """
    # WorkPackage #{work_package.id}: #{Redactor.redact_text(work_package.title)}

    #{building(assignment)}

    You are the worker for this sympp WorkPackage. Use the installed `sympp` skill and follow
    `references/symphony-worker/procedure.md` in it.

    - Work only in `#{worktree.worktree_path}`, on branch `#{worktree.branch}`, targeting `#{worktree.base_branch}`.
    - Keep the PR small and within the contract. Branch from `#{worktree.base_branch}`; never merge or cherry-pick
      another unmerged branch. Once handed off, leave the branch alone unless your parent asks.
    - `main` moving never blocks work. Leave a ready branch alone until merge; merge `main` in or rebase only to
      fix a conflict. If the PR's own diff is unchanged after that, its review still counts. If it changed, review
      only what changed. Never restart a whole review because `main` moved.
    #{review_step(work_package, worktree.worktree_path, assignment)}
    - Make no sympp MCP calls. Message only your parent terminal: one final handoff with the PR URL, the
      exact head, check and review results, and remaining risks, plus questions or blockers. Never message
      any other chief or orchestrator, and never send status or acknowledgements. Keep messages short.
    - Follow the worker procedure's decision and escalation rules. Never print or store secrets.

    #{delivery_decisions(work_package, decisions)}

    ## Assignment

    ```toon
    #{WorkerContext.encode_tool_payload(assignment)}
    ```
    """
  end

  # What the WorkRequest is building, in its title and the opening paragraph of
  # its description, and where the package sits in its plan. Both come from the
  # redacted assignment.
  defp building(assignment) do
    parent = assignment["parent_work_request"] || %{}
    group = get_in(assignment, ["work_package", "group"])
    summary = [heading(parent["title"]), opening(parent["goal"])] |> Enum.reject(&(&1 == "")) |> Enum.join(" ")
    placement = if is_binary(group), do: "This package is in #{group}.", else: ""

    ["## What we're building", summary, placement]
    |> Enum.reject(&(&1 == ""))
    |> Enum.join("\n\n")
  end

  defp heading(title) when is_binary(title), do: if(String.trim(title) == "", do: "", else: "**#{String.trim(title)}.**")
  defp heading(_title), do: ""

  defp opening(text) when is_binary(text) do
    paragraph = text |> String.trim() |> String.split(~r/\n\s*\n/, parts: 2) |> hd()
    words = String.split(paragraph)
    if length(words) > @opening_words, do: Enum.join(Enum.take(words, @opening_words), " ") <> "…", else: Enum.join(words, " ")
  end

  defp opening(_text), do: ""

  # The review mode and the newest WorkRequest decisions, each cut short.
  defp delivery_decisions(%WorkPackage{review_mode: mode}, decisions) do
    shown = decisions |> Enum.take(-@decisions_shown) |> Enum.reverse()
    older = length(decisions) - length(shown)

    lines =
      ["- Review mode: `#{mode}`."] ++
        Enum.map(shown, &"- `#{&1.id}`: #{clip(&1.decision)}") ++
        if(older > 0, do: ["- #{older} older #{if older == 1, do: "decision is", else: "decisions are"} not shown."], else: [])

    pointer = if decisions == [], do: [], else: ["Your parent can read any decision in full with `read_work_request` (`view: \"decision\"`, `decision_id`)."]

    Enum.join(["## Delivery decisions", Enum.join(lines, "\n")] ++ pointer, "\n\n")
  end

  defp clip(text) do
    text = text |> Redactor.redact_text() |> String.split() |> Enum.join(" ")
    if String.length(text) > @decision_chars, do: String.slice(text, 0, @decision_chars) <> "…", else: text
  end

  defp review_step(%WorkPackage{review_mode: "none"}, _worktree_path, _assignment),
    do: "- No new factory-assigned Review Suite review. Preserve review obligations in the current contract and any existing review cycle."

  defp review_step(%WorkPackage{review_mode: review_mode, review_id: review_id}, worktree_path, assignment) do
    mode = WorkPackage.review_suite_mode(review_mode)

    """
    - Review with Review Suite (`review.py` from the installed review-suite skill) under the id sympp
      minted for this package. For initial creation, pass the current contract as the frozen review brief:

      ```sh
      review.py --id #{review_id} --mode #{mode} --cd #{shell_arg(worktree_path)} --review-brief=#{shell_arg(WorkerContext.encode_tool_payload(assignment))}
      ```

      Wait for both reviewers when there are two; never start it again while it runs.
      Follow the emitted Action and worker procedure. List findings with
      `review.py findings list --id #{review_id}` and reply in one call with
      `review.py findings reply --id #{review_id}` and the reply array.
      Escalate deadlock and convergence pauses to your parent. Resume as directed with
      `review.py --id #{review_id} --cd #{shell_arg(worktree_path)}` without creation flags.
      A refreshed assignment does not replace an existing frozen brief; follow the installed review
      procedure for contract changes.\
    """
  end

  @doc false
  @spec launch_line(WorkPackage.t(), String.t(), String.t(), String.t()) :: String.t()
  def launch_line(%WorkPackage{} = work_package, worktree_path, assignment_file, agent) do
    review_label = if work_package.review_id, do: ["--label", "sympp.review_id=" <> work_package.review_id], else: []

    machine = work_package.launch_machine
    machine_args = if machine == HerdrCore.machine_name(), do: [], else: ["--on", machine]

    (["hc", "run", "--bg"] ++
       machine_args ++
       ["--cwd", worktree_path, "--name", HerdrCore.worker_name(work_package.id)] ++
       ["--label", "sympp.role=worker", "--label", "sympp.work_package_id=" <> work_package.id] ++ review_label ++ ["--", agent])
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
