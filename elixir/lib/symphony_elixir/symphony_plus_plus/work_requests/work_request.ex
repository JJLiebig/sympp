defmodule SymphonyElixir.SymphonyPlusPlus.WorkRequests.WorkRequest do
  @moduledoc false

  use Ecto.Schema

  import Ecto.Changeset

  alias SymphonyElixir.SymphonyPlusPlus.{BaseBranch, Id}

  alias SymphonyElixir.SymphonyPlusPlus.Planning.Redactor
  alias SymphonyElixir.SymphonyPlusPlus.Title
  alias SymphonyElixir.SymphonyPlusPlus.WorkPackages.WorkPackage

  @primary_key {:id, :string, autogenerate: false}
  @foreign_key_type :string

  @work_types [
    "feature",
    "bugfix",
    "hotfix",
    "refactor",
    "investigation",
    "docs",
    "review"
  ]

  @dispatch_shapes [
    "single_package",
    "orchestrator_led_feature_branch",
    "direct_main_fix",
    "investigation_first"
  ]

  @default_dispatch_shape "orchestrator_led_feature_branch"

  @creator_kinds ["human", "agent", "operator", "system"]

  @type t :: %__MODULE__{
          id: String.t() | nil,
          title: String.t() | nil,
          repo: String.t() | nil,
          base_branch: String.t() | nil,
          work_type: String.t() | nil,
          human_description: String.t() | nil,
          approved_scope: String.t() | nil,
          constraints: map() | nil,
          desired_dispatch_shape: String.t() | nil,
          default_review_mode: String.t() | nil,
          creator_kind: String.t() | nil,
          creator_name: String.t() | nil,
          creator_terminal: String.t() | nil,
          created_via: String.t() | nil,
          operator_completed_at: DateTime.t() | nil,
          vacated_owner_id: String.t() | nil,
          report: map() | nil,
          archived_at: DateTime.t() | nil,
          archive_reason: String.t() | nil,
          restored_at: DateTime.t() | nil,
          inserted_at: DateTime.t() | nil,
          updated_at: DateTime.t() | nil
        }

  schema "sympp_work_requests" do
    field(:title, :string)
    field(:repo, :string)
    field(:base_branch, :string)
    field(:work_type, :string)
    field(:human_description, :string)
    field(:approved_scope, :string)
    field(:constraints, :map, default: %{})
    field(:desired_dispatch_shape, :string)
    # The review mode dispatch uses when a call names none.
    field(:default_review_mode, :string)
    field(:creator_kind, :string)
    field(:creator_name, :string)
    # The creating Herdr terminal's key (core id plus address), when an agent created it.
    field(:creator_terminal, :string)
    field(:created_via, :string)
    field(:dispatched_by, :map)
    field(:operator_completed_at, :utc_datetime_usec)
    field(:vacated_owner_id, :string)
    field(:unresolved_woken, :boolean, default: false)
    field(:report, :map)
    field(:archived_at, :utc_datetime_usec)
    field(:archive_reason, :string)
    field(:restored_at, :utc_datetime_usec)

    timestamps(type: :utc_datetime_usec)
  end

  @spec work_types() :: [String.t()]
  def work_types, do: @work_types

  @spec dispatch_shapes() :: [String.t()]
  def dispatch_shapes, do: @dispatch_shapes

  @doc "The requested dispatch shape, or the default when it is missing or no longer known."
  @spec dispatch_shape(term()) :: String.t()
  def dispatch_shape(shape) when shape in @dispatch_shapes, do: shape
  def dispatch_shape(_shape), do: @default_dispatch_shape

  @spec creator_kinds() :: [String.t()]
  def creator_kinds, do: @creator_kinds

  @spec owner_status(t(), String.t()) :: String.t() | nil
  def owner_status(%__MODULE__{vacated_owner_id: id}, phase) when is_binary(id) and phase not in ["done", "archived"], do: "No owner"
  def owner_status(%__MODULE__{}, _phase), do: nil

  @spec create_changeset(map()) :: Ecto.Changeset.t()
  def create_changeset(attrs) do
    attrs =
      attrs
      |> normalize_keys()
      |> put_new_value("id", stable_id())
      |> put_new_value("constraints", %{})
      |> Map.drop(["operator_completed_at", "archived_at", "archive_reason", "restored_at"])

    %__MODULE__{}
    |> changeset(attrs)
    |> capture_scope()
    |> unique_constraint(:id, name: :sympp_work_requests_id_unique_index)
  end

  # Only explicitly supplied intake text records sign-off. Never infer it from
  # a description, legacy constraints or a subsequent edit.
  defp capture_scope(changeset) do
    case get_change(changeset, :constraints) do
      %{"approved_scope" => text} -> approved_scope_changeset(without_scope(changeset), text)
      _ordinary -> changeset
    end
  end

  defp without_scope(changeset), do: update_change(changeset, :constraints, &Map.delete(&1, "approved_scope"))

  @doc "For creation or an authorized operator amendment. Ordinary edits never cast this field."
  @spec approved_scope_changeset(t() | Ecto.Changeset.t(), term()) :: Ecto.Changeset.t()
  def approved_scope_changeset(request, text) do
    request
    |> cast(%{"approved_scope" => Redactor.redact_text(text)}, [:approved_scope])
    |> validate_required([:approved_scope])
  end

  @spec update_changeset(t(), map()) :: Ecto.Changeset.t()
  def update_changeset(%__MODULE__{} = work_request, attrs) do
    attrs = normalize_keys(attrs)

    changeset(
      work_request,
      Map.drop(attrs, ["id", "creator_terminal", "dispatched_by", "report", "operator_completed_at", "archived_at", "archive_reason", "restored_at", "inserted_at", "updated_at", "created_at"])
    )
    |> without_scope()
  end

  @spec changeset(t(), map()) :: Ecto.Changeset.t()
  def changeset(%__MODULE__{} = work_request, attrs) do
    attrs =
      attrs
      |> normalize_keys()
      |> BaseBranch.canonicalize_attrs()
      |> normalize_constraints()
      |> normalize_provenance()

    work_request
    |> cast(attrs, [
      :id,
      :title,
      :repo,
      :base_branch,
      :work_type,
      :human_description,
      :constraints,
      :desired_dispatch_shape,
      :default_review_mode,
      :creator_kind,
      :creator_name,
      :creator_terminal,
      :created_via,
      :dispatched_by,
      :archived_at,
      :archive_reason
    ])
    |> Title.validate(:description)
    |> validate_required([
      :id,
      :title,
      :repo,
      :base_branch,
      :work_type,
      :human_description,
      :constraints,
      :desired_dispatch_shape
    ])
    |> validate_inclusion(:work_type, @work_types)
    |> validate_inclusion(:desired_dispatch_shape, @dispatch_shapes)
    |> validate_optional_inclusion(:creator_kind, @creator_kinds)
    |> validate_optional_inclusion(:default_review_mode, WorkPackage.review_modes())
    |> validate_json_safe_constraints()
  end

  defp normalize_constraints(attrs) do
    case Map.fetch(attrs, "constraints") do
      {:ok, constraints} -> Map.put(attrs, "constraints", normalize_constraint_value(constraints))
      :error -> attrs
    end
  end

  defp normalize_provenance(attrs) do
    Enum.reduce(["creator_kind", "creator_name", "created_via"], attrs, fn key, attrs ->
      normalize_provenance_value(attrs, key, Map.get(attrs, key))
    end)
  end

  defp normalize_provenance_value(attrs, key, value) when is_binary(value) do
    case String.trim(value) do
      "" -> Map.put(attrs, key, nil)
      value -> Map.put(attrs, key, value)
    end
  end

  defp normalize_provenance_value(attrs, _key, _value), do: attrs

  defp validate_optional_inclusion(changeset, field, values) do
    validate_change(changeset, field, fn ^field, value ->
      if is_nil(value) or value in values, do: [], else: [{field, "is invalid"}]
    end)
  end

  defp normalize_constraint_value(%{__struct__: _} = value), do: value

  defp normalize_constraint_value(value) when is_map(value) do
    Map.new(value, fn {key, nested_value} ->
      {normalize_constraint_key(key), normalize_constraint_value(nested_value)}
    end)
  end

  defp normalize_constraint_value(value) when is_list(value), do: Enum.map(value, &normalize_constraint_value/1)
  defp normalize_constraint_value(value), do: value

  defp normalize_constraint_key(key) when is_atom(key), do: Atom.to_string(key)
  defp normalize_constraint_key(key) when is_binary(key), do: key
  defp normalize_constraint_key(key), do: key

  defp validate_json_safe_constraints(changeset) do
    validate_change(changeset, :constraints, fn :constraints, value ->
      if json_safe_map?(value) do
        []
      else
        [constraints: "must be a JSON-safe map"]
      end
    end)
  end

  defp json_safe_map?(%{__struct__: _}), do: false

  defp json_safe_map?(value) when is_map(value) do
    Enum.all?(value, fn {key, nested_value} ->
      is_binary(key) and json_safe_value?(nested_value)
    end)
  end

  defp json_safe_map?(_value), do: false

  defp json_safe_value?(%{__struct__: _}), do: false
  defp json_safe_value?(value) when is_binary(value), do: true
  defp json_safe_value?(value) when is_number(value), do: true
  defp json_safe_value?(value) when is_boolean(value), do: true
  defp json_safe_value?(nil), do: true
  defp json_safe_value?(value) when is_list(value), do: Enum.all?(value, &json_safe_value?/1)
  defp json_safe_value?(value) when is_map(value), do: json_safe_map?(value)
  defp json_safe_value?(_value), do: false

  defp normalize_keys(attrs) when is_map(attrs) do
    Map.new(attrs, fn {key, value} -> {normalize_key(key), value} end)
  end

  defp normalize_key(key) when is_atom(key), do: Atom.to_string(key)
  defp normalize_key(key), do: to_string(key)

  defp put_new_value(attrs, key, value) do
    if Map.get(attrs, key) in [nil, ""] do
      Map.put(attrs, key, value)
    else
      attrs
    end
  end

  defp stable_id do
    Id.random("wr")
  end
end
