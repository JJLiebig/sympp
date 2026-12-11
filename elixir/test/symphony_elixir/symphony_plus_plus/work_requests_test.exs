defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequestsTest do
  use ExUnit.Case, async: true

  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage
  alias SymphonyElixir.SymphonyPlusPlus.WorkRequests.DeliveryResolution

  test "historical cyclic, missing and foreign lineage cannot resolve delivery" do
    packages =
      Map.new(["original", "pointer", "recut", "leaf", "foreign"], fn id ->
        {id, %WorkPackage{id: id, work_request_id: if(id == "foreign", do: "other", else: "wr"), status: "ended"}}
      end)

    deliveries = %{
      "original" => %{outcome: "superseded", successor_work_package_id: "pointer"},
      "pointer" => %{outcome: "pr_merged"},
      "recut" => %{outcome: "superseded", successor_work_package_id: "leaf"}
    }

    successors = %{"original" => ["recut", "pointer"]}
    refute DeliveryResolution.resolves_work_request?("original", packages, deliveries, successors)
    deliveries = Map.put(deliveries, "leaf", %{outcome: "completed_no_pr"})
    assert DeliveryResolution.resolves_work_request?("original", packages, deliveries, successors)
    refute DeliveryResolution.resolves_work_request?("original", packages, deliveries, Map.put(successors, "recut", ["original"]))
    refute DeliveryResolution.resolves_work_request?("original", packages, deliveries, Map.put(successors, "recut", ["missing"]))
    refute DeliveryResolution.resolves_work_request?("original", packages, Map.put(deliveries, "foreign", %{outcome: "pr_merged"}), %{"original" => ["foreign"]})

    # Historical actual delivery remains factual even after contradictory retirement annotations.
    delivered = Map.put(deliveries, "original", %{outcome: "pr_merged"})
    assert DeliveryResolution.resolves_work_request?("original", packages, delivered, %{"original" => ["missing", "original"]})
  end
end
