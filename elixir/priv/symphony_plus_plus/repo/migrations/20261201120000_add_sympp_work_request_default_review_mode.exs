defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.AddSymppWorkRequestDefaultReviewMode do
  use Ecto.Migration

  def change do
    alter table(:sympp_work_requests) do
      add(:default_review_mode, :string)
    end
  end
end
