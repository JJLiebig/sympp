defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.RenameSymppArchitectRoleToOrchestrator do
  use Ecto.Migration

  # The role that owns a WorkRequest's delivery is now called orchestrator.
  # Rewrites every stored copy of the old role name.
  @renames [
    {"sympp_worked_on", "role", "architect", "orchestrator"},
    {"sympp_progress_events", "actor_type", "architect", "orchestrator"},
    {"sympp_progress_events", "summary", "Architect accepted provider PR evidence", "Orchestrator accepted provider PR evidence"},
    {"sympp_work_request_decision_logs", "source_type", "architect", "orchestrator"},
    {"sympp_work_requests", "desired_dispatch_shape", "architect_led_feature_branch", "orchestrator_led_feature_branch"},
    {"sympp_operator_audit_events", "actor_role", "architect", "orchestrator"}
  ]

  @old_sync_prefix "architect_pr_sync:"
  @new_sync_prefix "orchestrator_pr_sync:"

  def up do
    for {table, column, old, new} <- @renames, do: rename(table, column, old, new)
    rename_sync_keys(@old_sync_prefix, @new_sync_prefix)
  end

  def down do
    for {table, column, old, new} <- @renames, do: rename(table, column, new, old)
    rename_sync_keys(@new_sync_prefix, @old_sync_prefix)
  end

  defp rename(table, column, from, to) do
    execute("UPDATE #{table} SET #{column} = '#{to}' WHERE #{column} = '#{from}'")
  end

  # PR sync events are deduplicated by idempotency key, so the prefix moves with the role.
  defp rename_sync_keys(from, to) do
    execute("""
    UPDATE sympp_progress_events
    SET idempotency_key = '#{to}' || substr(idempotency_key, #{String.length(from) + 1})
    WHERE substr(idempotency_key, 1, #{String.length(from)}) = '#{from}'
    """)
  end
end
