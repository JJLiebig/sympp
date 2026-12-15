defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.BindSymppScopeAsks do
  use Ecto.Migration

  def change do
    alter table(:sympp_asks) do
      add(:scope_base, :binary)
    end
  end
end
