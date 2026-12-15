defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.StoreGithubFailure do
  use Ecto.Migration

  def change do
    alter table(:sympp_work_package_observations) do
      add(:github_failure, :map)
    end
  end
end
