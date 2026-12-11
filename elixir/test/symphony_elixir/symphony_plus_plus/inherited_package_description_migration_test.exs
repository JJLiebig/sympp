defmodule SymphonyElixir.SymphonyPlusPlus.InheritedPackageDescriptionMigrationTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.Repo.Migrations

  @previous_version 20_261_201_150_000
  @migration_version 20_261_211_120_000

  test "marks only identifiable inherited copies on open packages when upgrading a ledger" do
    path = Path.join(System.tmp_dir!(), "sympp-inherited-description-#{System.unique_integer([:positive])}.sqlite3")
    {:ok, pid} = Repo.start_link(database: path, name: nil, pool_size: 1, log: false)
    original_repo = Repo.put_dynamic_repo(pid)

    try do
      assert @previous_version in Ecto.Migrator.run(Repo, Migrations.all(), :up, to: @previous_version, log: false)
      now = DateTime.utc_now(:microsecond)

      Repo.query!(
        "INSERT INTO sympp_work_requests (id, title, repo, base_branch, work_type, human_description, constraints, desired_dispatch_shape, inserted_at, updated_at) VALUES ('wr', 'Request', 'example/service', 'main', 'feature', 'Parent scope', '{}', 'single_package', ?1, ?1)",
        [now]
      )

      for {id, sequence, description, status} <- [
            {"inherited", 1, "Parent scope", "planned"},
            {"distinct", 2, "Package scope", "dispatched"},
            {"ended", 3, "Parent scope", "ended"}
          ] do
        Repo.query!(
          "INSERT INTO sympp_work_packages (id, work_request_id, sequence, kind, title, goal, repo, base_branch, acceptance_criteria, product_description, status, inserted_at, updated_at) VALUES (?1, 'wr', ?2, 'standard_pr', ?1, 'Goal', 'example/service', 'main', '[\"done\"]', ?3, ?4, ?5, ?5)",
          [id, sequence, description, status, now]
        )
      end

      assert @migration_version in Ecto.Migrator.run(Repo, Migrations.all(), :up, to: @migration_version, log: false)

      assert Repo.query!("SELECT id, product_description, product_description_inherited FROM sympp_work_packages ORDER BY sequence").rows ==
               [["inherited", "Parent scope", 1], ["distinct", "Package scope", 0], ["ended", "Parent scope", 0]]
    after
      Repo.put_dynamic_repo(original_repo)
      GenServer.stop(pid)
      File.rm(path)
    end
  end
end
