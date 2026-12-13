defmodule SymphonyElixir.SymphonyPlusPlus.WorkPackageLaunchTest do
  use ExUnit.Case, async: true

  alias SymphonyElixir.SymphonyPlusPlus.MCP.WorkPackageLaunch
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage

  test "the worker assignment starts once and replies directly to numbered findings" do
    review_id = "rvw_test1234"
    package = %WorkPackage{id: "wp_test", title: "Review instructions", review_id: review_id, review_mode: "fast"}
    worktree = %{worktree_path: "/tmp/review", branch: "worker", base_branch: "integration"}
    contract = %{"parent_work_request" => %{}, "work_package" => %{"goal" => "Keep review concise"}}

    assignment = WorkPackageLaunch.render_assignment(package, worktree, contract, "/tmp/sympp-assignment.md")

    assert assignment =~ "review.py --id #{review_id} --mode fast --cd /tmp/review --review-brief="
    assert assignment =~ "Keep review concise"
    assert assignment =~ "done: accepted <short-sha>"
    assert assignment =~ "seven-character head SHA"

    assert assignment =~
             ~s(review.py reply --id #{review_id} '[[[1,3],"fixed","abc1234","how"],[2,"rejected","why"]]')

    refute assignment =~ "findings list"
    refute assignment =~ "findings reply"
  end
end
