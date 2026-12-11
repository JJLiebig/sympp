defmodule SymphonyElixir.SymphonyPlusPlus.RepoIdentityTest do
  use ExUnit.Case, async: true

  alias SymphonyElixir.SymphonyPlusPlus.RepoIdentity
  alias SymphonyElixir.TestSupport

  test "scope match rejects owner and repo-name conflicts" do
    refute RepoIdentity.scope_match?("JJLiebig/sympp", "https://github.com/elsewhere/sympp.git")
    refute RepoIdentity.scope_match?("sympp", "https://github.com/JJLiebig/sympp.git")
    refute RepoIdentity.scope_match?("frontend", "https://github.com/other/frontend.git")

    refute RepoIdentity.scope_match?("frontend", "https://github.com/other/frontend.git", trusted_remotes: ["https://github.com/JJLiebig/frontend.git"])

    refute RepoIdentity.scope_match?("sympp", "https://github.com/JJLiebig/other-repo.git")
  end

  test "scope match rejects bare repos when trusted remotes make the bare name ambiguous" do
    refute RepoIdentity.scope_match?("shared", "https://github.com/alpha/shared.git",
             trusted_remotes: [
               "https://github.com/alpha/shared.git",
               "https://github.com/beta/shared.git"
             ]
           )
  end

  test "does not promote path origin trust without matching explicit remote" do
    origin = "https://github.com/JJLiebig/nextide-saas-vod-intelligence.git"
    repo_path = TestSupport.git_repo_with_origin_fixture!(origin, prefix: "sympp-repo-identity-path-only")

    catalog =
      RepoIdentity.catalog(
        ["nextide-saas-vod-intelligence", repo_path],
        local_path_remotes?: true
      )

    assert %{repo_remote: nil} = RepoIdentity.fields(catalog, "nextide-saas-vod-intelligence")
    assert %{repo_remote: "JJLiebig/nextide-saas-vod-intelligence"} = RepoIdentity.fields(catalog, repo_path)
  end

  test "keeps path-derived origin trust scoped to the path entry" do
    origin = "https://github.com/JJLiebig/nextide-saas-live-chat.git"
    repo_path = TestSupport.git_repo_with_origin_fixture!(origin, prefix: "sympp-repo-identity-scoped")

    catalog =
      RepoIdentity.catalog(
        [repo_path, "nextide-saas-live-chat", "Elsewhere/nextide-saas-live-chat"],
        local_path_remotes?: true
      )

    assert %{repo_key: "jjliebig/nextide-saas-live-chat"} = RepoIdentity.fields(catalog, repo_path)
    assert %{repo_remote: nil} = RepoIdentity.fields(catalog, "nextide-saas-live-chat")
    assert %{repo_key: "elsewhere/nextide-saas-live-chat"} = RepoIdentity.fields(catalog, "Elsewhere/nextide-saas-live-chat")
  end

  test "a linked checkout inherits its origin, but a separate Git directory does not inherit the parent's origin" do
    fixture = TestSupport.git_repo_fixture!("main")
    origin = "https://github.com/parent/project.git"
    TestSupport.git_output!(fixture.repo_root, ["remote", "set-url", "origin", origin])

    linked = Path.join(fixture.root, "linked")
    TestSupport.git_output!(fixture.repo_root, ["worktree", "add", "--detach", linked, "main"])
    assert RepoIdentity.local_git_origin_remote(linked) == origin

    separate = Path.join(fixture.root, "separate")
    gitdir = Path.join([fixture.repo_root, ".git", "modules", "separate"])
    File.mkdir_p!(Path.dirname(gitdir))
    TestSupport.git_output!(fixture.root, ["init", "--separate-git-dir", gitdir, separate])
    assert RepoIdentity.local_git_origin_remote(separate) == nil
  end

  test "does not trust truncated Git origin output" do
    origin = "https://github.com/owner/" <> String.duplicate("x", 8_193) <> ".git"
    repo_path = TestSupport.git_repo_with_origin_fixture!(origin)

    assert RepoIdentity.local_git_origin_remote(repo_path) == nil
  end

  test "rejects extended UNC repo paths" do
    assert RepoIdentity.local_git_origin_remote("\\\\?\\UNC\\server\\share\\repo") == nil
  end
end
