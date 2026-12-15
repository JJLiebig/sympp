defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.AddSymppApprovedScope do
  use Ecto.Migration

  def change do
    alter table(:sympp_work_requests) do
      add(:approved_scope, :text)
    end
  end
end
