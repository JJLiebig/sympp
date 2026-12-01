defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.StoreSymppOwnerWakeState do
  use Ecto.Migration

  def change do
    alter table(:sympp_work_requests) do
      add(:unresolved_woken, :boolean, null: false, default: false)
    end

    alter table(:sympp_work_package_observations) do
      add(:woken_head, :string)
    end
  end
end
