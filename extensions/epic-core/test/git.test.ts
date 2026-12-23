import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildIssueBranch,
  buildIssueWorktreePath,
  issueFromBranch,
  cwdIsWorktree,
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

  it("extracts the full issue number from a longer worktree name", () => {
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

describe("issueFromTerminalCwd — extraction", () => {
  it("extracts from the basename so a parent dir named issue-<n> cannot hijack (round 6)", () => {
    // Main root lives INSIDE a directory named issue-12: the worktree sibling
    // of the main root is still attributable; the parent's "-12" must not win.
    const mainRoot = "/Users/x/issue-12/markky";
    expect(issueFromTerminalCwd("/Users/x/issue-12/markky-issue-4", mainRoot, "markky")).toBe(4);
  });

  it("attributes across physical-vs-logical forms of the main root (round 8 dual-form)", () => {
    // git resolves symlinks when resolving the repo; hc reports the launch
    // cwd as given. With a symlink, the main root is PHYSICAL and the hc cwd
    // LOGICAL (and the reverse) — both attribute; a foreign layout stays
    // unattributed. Fully deterministic: the alias is created in the test.
    const base = mkdtempSync(join(tmpdir(), "dual-"));
    try {
      const mainRoot = join(base, "xrepro", "main");
      mkdirSync(join(mainRoot, "src"), { recursive: true });
      // The spawned issue worktree exists (a real agent runs in it) and is
      // reached through the alias — both path forms resolve.
      symlinkSync(join(base, "xrepro"), join(base, "link"));
      mkdirSync(join(base, "link", "main-issue-4", "src"), { recursive: true });
      const physicalMain = realpathSync(mainRoot);
      const logicalCwd = join(base, "link", "main-issue-4");
      const physicalCwd = join(physicalMain, "..", "main-issue-4");
      expect(issueFromTerminalCwd(logicalCwd, physicalMain, "main")).toBe(4);
      expect(issueFromTerminalCwd(join(physicalCwd, "src"), join(base, "xrepro", "main"), "main")).toBe(4);
      // Foreign layout: still fail closed.
      expect(issueFromTerminalCwd(join(base, "elsewhere", "xdir-issue-4"), physicalMain, "main")).toBe(null);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("never mines a redirected final component's parent for worktree slots (round 9)", () => {
    // The main root's FINAL component is a symlink into another tree:
    // `base/logical/repo` → `base/otherTree/repo`. realpathSync(root) points
    // at base/otherTree/repo — a DIFFERENT parent. Widening into it would
    // attribute base/otherTree/repo-issue-4, a directory spawn NEVER created
    // (spawn writes beside the logical root). The physical widen may only
    // follow an ALIASED PARENT (like /var → /private/var), never the final
    // component.
    const base = mkdtempSync(join(tmpdir(), "fin-"));
    try {
      mkdirSync(join(base, "otherTree", "repo"), { recursive: true });
      mkdirSync(join(base, "otherTree", "repo-issue-4"), { recursive: true });
      mkdirSync(join(base, "logical"), { recursive: true });
      symlinkSync(join(base, "otherTree", "repo"), join(base, "logical", "repo"));
      const mainRoot = join(base, "logical", "repo");
      // The foreign slot beside the symlink target: spawn never created it.
      expect(issueFromTerminalCwd(join(base, "otherTree", "repo-issue-4"), mainRoot, "repo")).toBe(null);
      // A genuinely aliased-PARENT worktree still attributes (round-4 rule):
      // the logical root's parent aliases base/otherTree…
      expect(issueFromTerminalCwd(join(base, "otherTree", "repo-x", "..", "repo-issue-4"), mainRoot, "repo")).toBe(null);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps attributing worktree SUB-directories when an ancestor is named issue-<n> (round 7)", () => {
    // The round-7 extraction reads the FIRST segment under the main root's
    // parent — `markky-issue-4/src` extracts 4, not the parent's issue-12.
    const mainRoot = "/Users/x/issue-12/markky";
    expect(issueFromTerminalCwd("/Users/x/issue-12/markky-issue-4/src", mainRoot, "markky")).toBe(4);
  });
});

describe("cwdIsWorktree — realpath aliasing", () => {
  it("matches a physical-vs-logical aliased worktree path when realpath resolves it", () => {
    const base = mkdtempSync(join(tmpdir(), "cwt-"));
    try {
      mkdirSync(join(base, "wt/sub"), { recursive: true });
      // Many systems alias the tmpdir (macOS /var → /private/var). Attribute
      // a PHYSICAL cwd against the LOGICAL expected path and vice versa.
      const physical = realpathSync(base);
      if (physical !== base) {
        // The aliased sub-directory and the aliased exact dir both match.
        expect(cwdIsWorktree(join(physical, "wt", "sub"), join(base, "wt"))).toBe(true);
        expect(cwdIsWorktree(join(base, "wt", "sub"), join(physical, "wt"))).toBe(true);
        expect(cwdIsWorktree(join(physical, "wt"), join(base, "wt"))).toBe(true);
        // Round 8 negative: a real SIBLING directory under the same alias
        // must not match (a real path exercises the realpath rule, not the
        // nonexistent-path catch branch), in both argument orders.
        mkdirSync(join(base, "other"), { recursive: true });
        expect(cwdIsWorktree(join(physical, "other"), join(base, "wt"))).toBe(false);
        expect(cwdIsWorktree(join(base, "other"), join(base, "wt"))).toBe(false);
        expect(cwdIsWorktree(join(base, "wt"), join(base, "other"))).toBe(false);
      } else {
        // Not aliased on this platform — the exact/subdir forms still match,
        // and a real sibling directory still does not.
        expect(cwdIsWorktree(join(base, "wt", "sub"), join(base, "wt"))).toBe(true);
        mkdirSync(join(base, "other"), { recursive: true });
        expect(cwdIsWorktree(join(base, "other"), join(base, "wt"))).toBe(false);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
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
