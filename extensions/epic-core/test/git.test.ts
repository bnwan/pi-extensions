import { describe, expect, it } from "vitest";

import {
  buildIssueBranch,
  buildIssueWorktreePath,
  issueFromBranch,
  issueFromTerminalCwd,
  mainRepoRootFromCommonDir,
  issueFromWorktreePath,
  parseGitWorktreeList,
  parseOwnerRepo,
} from "../src/git";

describe("parseOwnerRepo", () => {
  it("parses ssh remotes", () => {
    expect(parseOwnerRepo("git@github.com:bnwan/markky.git")).toBe("bnwan/markky");
    expect(parseOwnerRepo("git@github.com:Nwaneampeh/markky.git")).toBe("Nwaneampeh/markky");
  });

  it("parses https remotes", () => {
    expect(parseOwnerRepo("https://github.com/bnwan/pi-extensions.git")).toBe("bnwan/pi-extensions");
    expect(parseOwnerRepo("https://github.com/bnwan/markky")).toBe("bnwan/markky");
  });

  it("parses ssh:// remotes", () => {
    expect(parseOwnerRepo("ssh://git@github.com/bnwan/markky.git")).toBe("bnwan/markky");
  });

  it("tolerates trailing slashes and rejects malformed urls", () => {
    expect(parseOwnerRepo("https://github.com/bnwan/markky/")).toBe("bnwan/markky");
    expect(parseOwnerRepo("git@github.com:markky")).toBeNull();
    expect(parseOwnerRepo("ssh://git@github.com/markky")).toBeNull();
    expect(parseOwnerRepo("")).toBeNull();
  });
});

describe("issueFromBranch / issueFromWorktreePath", () => {
  it("extracts issue numbers from epic-next branches", () => {
    expect(issueFromBranch("markky/issue-866")).toBe(866);
    expect(issueFromBranch("issue-866")).toBe(866);
  });

  it("extracts issue numbers from implement-issue branches with slugs", () => {
    expect(issueFromBranch("markky/issue-866-fix-search-worker")).toBe(866);
    expect(issueFromBranch("repo/issue-123-some-slug")).toBe(123);
    expect(issueFromBranch("hotfix/issue-866-x")).toBe(866);
  });

  it("does not match issue-N inside a larger segment", () => {
    expect(issueFromBranch("feature/anti-issue-42")).toBeNull();
    expect(issueFromBranch("no-issue-123")).toBeNull();
    expect(issueFromBranch("pre-issue-8-labels")).toBeNull();
  });

  it("returns null for non-issue branches", () => {
    expect(issueFromBranch("main")).toBeNull();
    expect(issueFromBranch("feature/foo")).toBeNull();
  });

  it("extracts issue numbers from worktree paths (leading - allowed)", () => {
    expect(issueFromWorktreePath("/Users/x/projects/markky-issue-866")).toBe(866);
    expect(issueFromWorktreePath("/Users/x/projects/markky-issue-866-fix-search")).toBe(866);
    expect(issueFromWorktreePath("/Users/x/projects/markky")).toBeNull();
  });
});

describe("issue branch and worktree naming", () => {
  it("builds the epic-next skill's names (worktree path RESOLVED for herdr/git comparison)", () => {
    expect(buildIssueBranch("markky", 866)).toBe("markky/issue-866");
    expect(buildIssueWorktreePath("/Users/x/projects/markky", "markky", 866)).toBe(
      "/Users/x/projects/markky-issue-866",
    );
  });
});

describe("parseGitWorktreeList", () => {
  it("parses git worktree porcelain output", () => {
    const output = [
      "worktree /repo",
      "HEAD abcdef1234567890",
      "branch refs/heads/main",
      "",
      "worktree /repo-issue-866",
      "HEAD 1234567890abcdef",
      "branch refs/heads/markky/issue-866",
    ].join("\n");

    expect(parseGitWorktreeList(output)).toEqual([
      { path: "/repo", head: "abcdef1234567890", branch: "main", bare: false, detached: false },
      {
        path: "/repo-issue-866",
        head: "1234567890abcdef",
        branch: "markky/issue-866",
        bare: false,
        detached: false,
      },
    ]);
  });

  it("parses detached and bare worktrees", () => {
    const output = ["worktree /repo-bare", "HEAD deadbeef12345678", "bare"].join("\n");
    expect(parseGitWorktreeList(output)).toEqual([
      { path: "/repo-bare", head: "deadbeef12345678", branch: null, bare: true, detached: false },
    ]);
  });
});

// issueFromTerminalCwd (round 3): the repo-scoped terminal→issue gate. The
// orchestrator may sit in the MAIN repo or in an issue worktree of it — the
// main repo's name derives from the git common dir either way.
describe("issueFromTerminalCwd", () => {
  const MAIN_ROOT = "/Users/ben/projects/markky";

  it("attributes a terminal when its cwd IS the issue worktree of the main repo", () => {
    expect(issueFromTerminalCwd("/Users/ben/projects/markky-issue-866", MAIN_ROOT, "markky")).toBe(866);
  });

  it("attributes a terminal cd-ed into a subdirectory of the worktree", () => {
    expect(issueFromTerminalCwd("/Users/ben/projects/markky-issue-866/src", MAIN_ROOT, "markky")).toBe(866);
  });

  it("tolerates a trailing slash on the reported cwd", () => {
    expect(issueFromTerminalCwd("/Users/ben/projects/markky-issue-866/", MAIN_ROOT, "markky")).toBe(866);
  });

  it("never attributes a worktree in a different parent directory (sibling repo, same name)", () => {
    expect(issueFromTerminalCwd("/other/markky-issue-866", MAIN_ROOT, "markky")).toBe(null);
  });

  it("rejects path-prefix collisions with a different issue number", () => {
    // ...-8667 is a DIFFERENT issue number than -866; the -866 worktree must
    // not absorb it (issueFromWorktreePath extracts the full number).
    expect(issueFromTerminalCwd("/Users/ben/projects/markky-issue-8667", MAIN_ROOT, "markky")).toBe(8667);
  });

  it("rejects the implement-issue suffix-worktree convention (tracked via worktree/branch signals instead)", () => {
    expect(issueFromTerminalCwd("/Users/ben/projects/markky-issue-866-fix", MAIN_ROOT, "markky")).toBe(null);
  });

  it("never attributes the main repo root or an unreportable cwd", () => {
    expect(issueFromTerminalCwd(MAIN_ROOT, MAIN_ROOT, "markky")).toBe(null);
    expect(issueFromTerminalCwd("", MAIN_ROOT, "markky")).toBe(null);
  });

  it("returns null for a cwd that is not an issue worktree path at all", () => {
    expect(issueFromTerminalCwd("/tmp/somewhere-else", MAIN_ROOT, "markky")).toBe(null);
  });
});

describe("mainRepoRootFromCommonDir", () => {
  it("derives the main root from a linked worktree's common git dir", () => {
    expect(mainRepoRootFromCommonDir("/Users/ben/projects/markky/.git", "/Users/ben/projects/markky-issue-866")).toBe(
      "/Users/ben/projects/markky",
    );
  });

  it("resolves a relative common dir against the cwd (a plain repo in its root)", () => {
    expect(mainRepoRootFromCommonDir(".git", "/Users/ben/projects/markky")).toBe("/Users/ben/projects/markky");
  });
});
