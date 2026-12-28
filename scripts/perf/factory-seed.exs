root = System.fetch_env!("PERF_SOURCE")
home = System.fetch_env!("SYMPP_HOME")
File.mkdir_p!(home)
{:ok, _} = Application.ensure_all_started(:ecto_sqlite3)
Code.require_file(root <> "/elixir/test/support/canonical_work_package_fixtures.ex")
Code.require_file(root <> "/elixir/test/support/symphony_plus_plus/dashboard_fixture_database_test.exs")
SymphonyElixir.SymphonyPlusPlus.DashboardFixtureDatabase.export!(home <> "/ledger.sqlite3")
# Seeding dispatches a package, which starts this store unsupervised and blocks application startup.
if store = Process.whereis(SymphonyElixir.SymphonyPlusPlus.MCP.HTTPStateStore), do: GenServer.stop(store)
Logger.configure(level: :warning)
{:ok, _} = Application.ensure_all_started(:symphony_elixir)

alias SymphonyElixir.SymphonyPlusPlus.Repo

for n <- 1..60 do
  {:ok, _} =
    CanonicalWorkPackageFixtures.add_work_package(Repo, "WR-FIXTURE-FANOUT", %{
      id: "WP-PERF-#{n}",
      title: "Perf #{n}",
      goal: "Scratch dispatch",
      kind: "standard_pr",
      repo: "example/symphony-graph-fixtures",
      base_branch: "main",
      sequence: 100 + n,
      branch_pattern: "feat/perf-#{n}",
      allowed_file_globs: ["fixture/**"],
      forbidden_file_globs: [],
      acceptance_criteria: ["Scratch"],
      validation_steps: ["Scratch"],
      stop_conditions: [],
      status: "planned"
    })
end
