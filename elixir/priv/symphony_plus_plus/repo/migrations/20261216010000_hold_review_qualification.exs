defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.HoldReviewQualification do
  use Ecto.Migration

  def up do
    alter table(:sympp_work_package_observations) do
      add(:review_generation, :integer, null: false, default: 0)
      add(:review_held, :boolean, null: false, default: false)
    end

    # Eligibility can change even when the provider reports the same evidence.
    execute("""
    CREATE TRIGGER sympp_dashboard_review_hold AFTER UPDATE OF review_held ON sympp_work_package_observations
    WHEN NEW.review_held IS NOT OLD.review_held
    BEGIN
      UPDATE sympp_dashboard_revisions SET live = live + 1, deferred = deferred + 1, native = native + 1;
    END
    """)
  end
end
