defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.TrackSymppFailedWorkerStop do
  use Ecto.Migration

  def change do
    alter table(:sympp_worktree_cleanup_queue) do
      add(:first_stop_failed_at, :utc_datetime_usec)
    end
  end
end
