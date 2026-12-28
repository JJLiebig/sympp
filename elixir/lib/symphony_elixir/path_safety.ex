defmodule SymphonyElixir.PathSafety do
  @moduledoc false

  # Linux allows the same number of links in one lookup.
  @max_links 40

  @spec canonicalize(Path.t()) :: {:ok, Path.t()} | {:error, term()}
  def canonicalize(path) when is_binary(path) do
    expanded_path = Path.expand(path)
    {root, segments} = split_absolute_path(expanded_path)

    case resolve_segments(root, [], segments, @max_links) do
      {:ok, canonical_path} ->
        {:ok, canonical_path}

      {:error, reason} ->
        {:error, {:path_canonicalize_failed, expanded_path, reason}}
    end
  end

  defp split_absolute_path(path) when is_binary(path) do
    [root | segments] = Path.split(path)
    {root, segments}
  end

  # Follows links in the order the system does: ".." in a link target leaves the directory that the
  # segments before it resolve to.
  defp resolve_segments(root, resolved_segments, [], _links_left), do: {:ok, join_path(root, resolved_segments)}

  defp resolve_segments(root, resolved_segments, ["." | rest], links_left),
    do: resolve_segments(root, resolved_segments, rest, links_left)

  defp resolve_segments(root, resolved_segments, [".." | rest], links_left),
    do: resolve_segments(root, Enum.drop(resolved_segments, -1), rest, links_left)

  defp resolve_segments(root, resolved_segments, [segment | rest], links_left) do
    case segment_status(segment) do
      :too_long -> {:error, :enametoolong}
      :ok -> resolve_segment(root, resolved_segments, segment, rest, links_left)
    end
  end

  defp resolve_segment(root, resolved_segments, segment, rest, links_left) do
    candidate_path = join_path(root, resolved_segments ++ [segment])

    case File.lstat(candidate_path) do
      {:ok, %File.Stat{type: :symlink}} ->
        resolve_symlink(root, resolved_segments, candidate_path, rest, links_left)

      {:ok, %File.Stat{type: type}} when type != :directory and rest != [] ->
        {:error, :enotdir}

      {:ok, _stat} ->
        resolve_segments(root, resolved_segments ++ [segment], rest, links_left)

      {:error, :enoent} ->
        if ".." in rest,
          do: {:error, :enoent},
          else: resolve_segments(root, resolved_segments ++ [segment], rest, links_left)

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp resolve_symlink(_root, _resolved_segments, _candidate_path, _rest, 0), do: {:error, :eloop}

  defp resolve_symlink(root, resolved_segments, candidate_path, rest, links_left) do
    with {:ok, target} <- :file.read_link_all(String.to_charlist(candidate_path)) do
      target = IO.chardata_to_string(target)

      case Path.type(target) do
        :relative ->
          resolve_segments(root, resolved_segments, Path.split(target) ++ rest, links_left - 1)

        :absolute ->
          {target_root, target_segments} = split_absolute_path(target)
          resolve_segments(target_root, [], target_segments ++ rest, links_left - 1)

        :volumerelative ->
          {target_root, target_segments} = target |> Path.expand(root) |> split_absolute_path()
          resolve_segments(target_root, [], target_segments ++ rest, links_left - 1)
      end
    end
  end

  defp segment_status(segment) do
    if segment_length(segment) > 255, do: :too_long, else: :ok
  end

  defp segment_length(segment) do
    case :os.type() do
      {:win32, _name} -> utf16_code_units(segment)
      _type -> byte_size(segment)
    end
  end

  defp utf16_code_units(segment) do
    segment
    |> :unicode.characters_to_binary(:utf8, {:utf16, :little})
    |> byte_size()
    |> div(2)
  end

  defp join_path(root, segments) when is_list(segments) do
    Enum.reduce(segments, root, fn segment, acc -> Path.join(acc, segment) end)
  end
end
