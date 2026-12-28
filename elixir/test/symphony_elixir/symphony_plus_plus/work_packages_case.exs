defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackagesCase do
  use ExUnit.CaseTemplate

  using do
    quote do
      use ExUnit.Case, async: false
      @moduletag :ci_slow
      alias SymphonyElixir.SymphonyPlusPlus.Repo
      alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.Repository
      alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
      alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorktreeLifecycle
      alias SymphonyElixir.TestSupport
      alias SymphonyElixir.WorkPackageFactory

      defmodule UpdateFailsWorkPackageRepo do
        alias SymphonyElixir.SymphonyPlusPlus.Repo

        def get(schema, id), do: Repo.get(schema, id)
        defdelegate in_transaction?(), to: Repo
        defdelegate transact(fun, opts), to: Repo
        def update(_changeset), do: raise(%Exqlite.Error{message: "database is locked"})
      end

      setup_all do
        database_path = WorkPackageFactory.database_path()

        start_supervised!({Repo, database: database_path, pool_size: 1})
        assert :ok = Repository.migrate(Repo)

        on_exit(fn -> File.rm(database_path) end)

        {:ok, repo: Repo}
      end

      setup %{repo: repo} do
        repo.delete_all(WorkPackage)
        :ok
      end

      defp legacy_worktree_path(codex_home, repo_root, package_id, branch) do
        {:ok, worktree_root} = WorktreeLifecycle.worktree_root(codex_home: codex_home)
        {:ok, repo_root} = SymphonyElixir.PathSafety.canonicalize(repo_root)

        Path.join([
          worktree_root,
          legacy_unique_segment(Path.basename(repo_root), repo_root),
          "#{safe_segment(package_id)}-#{legacy_unique_segment(branch, branch)}"
        ])
      end

      defp legacy_unique_segment(display_value, fingerprint_value) do
        "#{safe_segment(display_value)}-#{test_short_hash(fingerprint_value)}"
      end

      defp safe_segment(value) do
        value
        |> String.trim()
        |> String.replace(~r/[^A-Za-z0-9._-]+/, "-")
        |> String.trim("-")
      end

      defp test_short_hash(value) do
        :sha256
        |> :crypto.hash(value)
        |> Base.url_encode64(padding: false)
        |> binary_part(0, 10)
      end
    end
  end
end
