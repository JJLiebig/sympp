defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.TrackInheritedPackageDescription do
  use Ecto.Migration

  def up do
    alter table(:sympp_work_packages) do
      add(:product_description_inherited, :boolean, default: false, null: false)
    end

    flush()

    # Before this migration a copied description had no provenance. An exact
    # match to the current parent is the only identifiable inherited copy.
    execute("""
    UPDATE sympp_work_packages
    SET product_description_inherited = 1
    WHERE status IN ('planned', 'dispatched', 'ready')
      AND product_description = (
        SELECT human_description FROM sympp_work_requests
        WHERE id = sympp_work_packages.work_request_id
      )
    """)
  end

  def down do
    alter table(:sympp_work_packages) do
      remove(:product_description_inherited)
    end
  end
end
