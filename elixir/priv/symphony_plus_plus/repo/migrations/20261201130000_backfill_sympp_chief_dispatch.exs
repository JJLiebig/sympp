defmodule SymphonyElixir.SymphonyPlusPlus.Repo.Migrations.BackfillSymppChiefDispatch do
  use Ecto.Migration

  # Releasing chief ownership finished the rows that carried a chief's domain,
  # which left WorkRequests without a dispatched_by and without a topic. Each
  # one takes the domain of its most recent chief row. A WorkRequest no chief
  # worked on keeps an empty dispatched_by.
  def up do
    execute("""
    UPDATE sympp_work_requests
    SET dispatched_by = (
      SELECT json_object('kind', 'chief', 'domain', worked_on.domain)
      FROM sympp_worked_on AS worked_on
      WHERE worked_on.subject_kind = 'work_request'
        AND worked_on.subject_id = sympp_work_requests.id
        AND worked_on.role = 'chief'
        AND TRIM(COALESCE(worked_on.domain, '')) != ''
      ORDER BY worked_on.started_at DESC
      LIMIT 1
    )
    WHERE dispatched_by IS NULL
      AND EXISTS (
        SELECT 1
        FROM sympp_worked_on AS worked_on
        WHERE worked_on.subject_kind = 'work_request'
          AND worked_on.subject_id = sympp_work_requests.id
          AND worked_on.role = 'chief'
          AND TRIM(COALESCE(worked_on.domain, '')) != ''
      )
    """)
  end

  def down, do: :ok
end
