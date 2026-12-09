defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequestVacanciesTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.SymphonyPlusPlus.Ownership.WorkedOn
  alias SymphonyElixir.SymphonyPlusPlus.Repo
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.{Repository, Wakes, WorkRequest}

  setup_all do
    database_path =
      Path.join(System.tmp_dir!(), "sympp-vacancies-#{System.os_time(:nanosecond)}-#{System.unique_integer([:positive])}.sqlite3")

    start_supervised!({Repo, database: database_path, pool_size: 1})
    assert :ok = Repository.migrate(Repo)
    on_exit(fn -> File.rm(database_path) end)
    {:ok, repo: Repo}
  end

  setup %{repo: repo} do
    repo.delete_all(WorkedOn)
    repo.delete_all(WorkRequest)
    :ok
  end

  test "the chief that started an ended owner hears it has no owner; with no link among several chiefs, none does", %{repo: repo} do
    chiefs = %{"t18" => chief("Herdr"), "t81" => chief("Nextide")}

    for {owner_parent, expected} <- [{"t20", "core/t81"}, {nil, nil}] do
      repo.delete_all(WorkedOn)
      repo.delete_all(WorkRequest)
      request = create_work_request!(repo)
      vacate!(repo, request, "core/t50")

      terminals =
        Map.merge(chiefs, %{
          "t20" => %{"state" => "live", "parent" => "t81"},
          "t50" => %{"state" => "finished", "parent" => owner_parent}
        })

      vacancies = Wakes.vacancies(repo, %{core_id: "core", terminals: terminals}, DateTime.utc_now(:microsecond))
      assert Enum.map(vacancies, &elem(&1, 2)) == List.wrap(expected)
    end
  end

  defp chief(domain), do: %{"state" => "live", "labels" => %{"sympp.role" => "chief", "sympp.domain" => domain}}

  defp vacate!(repo, request, key) do
    started = DateTime.add(DateTime.utc_now(:microsecond), -60, :second)

    repo.insert!(%WorkedOn{
      id: "wo_#{System.unique_integer([:positive])}",
      subject_kind: "work_request",
      subject_id: request.id,
      terminal_key: key,
      display_address: key,
      role: "orchestrator",
      state: "finished",
      finish_reason: "terminal_finished",
      started_at: started,
      finished_at: started
    })
  end

  defp create_work_request!(repo) do
    assert {:ok, request} =
             Repository.create(repo, %{
               id: "WR-#{System.unique_integer([:positive])}",
               title: "Ship the feature",
               repo: "acme/example",
               base_branch: "main",
               work_type: "feature",
               human_description: "Ship it.",
               constraints: %{"allowed_paths" => [], "forbidden_paths" => [], "requires_secret" => false},
               desired_dispatch_shape: "single_package"
             })

    request
  end
end
