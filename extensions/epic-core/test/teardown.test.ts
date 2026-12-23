import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teardownIssue } from "../src/check";

/**
 * teardown shell-call tests — same mock-harness approach as test/spawn.test.ts
 * around shell.ts (the issue's amendment). The harness block is duplicated
 * per test file on purpose: vi.mock hoisting binds per test file, so a shared
 * helper module would risk non-hoisted registration.
 */
const harness = vi.hoisted(() => {
  type Reply = { stdout: string; stderr: string; exitCode: number };
  type Responder = { match: (cmd: string[]) => boolean; reply: (cmd: string[]) => Reply };
  type Call = { cmd: string[]; cwd: string | undefined };

  const calls: Call[] = [];
  let responders: Responder[] = [];

  function reset(): void {
    calls.length = 0;
    responders = [];
  }

  function respond(match: Responder["match"], reply: Responder["reply"]): void {
    responders.push({ match, reply });
  }

  function run(cmd: string[], cwd: string | undefined): Reply {
    calls.push({ cmd, cwd });
    for (const responder of responders) {
      if (responder.match(cmd)) return responder.reply(cmd);
    }
    return { stdout: "", stderr: `unmatched command: ${cmd.join(" ")}`, exitCode: 1 };
  }

  return {
    calls,
    respond,
    reset,
    run,
    ok: (stdout = ""): Reply => ({ stdout, stderr: "", exitCode: 0 }),
    fail: (stderr = "boom"): Reply => ({ stdout: "", stderr, exitCode: 1 }),
  };
});

vi.mock("../src/shell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shell")>();
  return {
    ...actual,
    shell: (cmd: string[], cwd?: string) => harness.run(cmd, cwd),
    shellOrThrow: (cmd: string[], cwd?: string) => {
      const result = harness.run(cmd, cwd);
      if (result.exitCode !== 0) {
        throw new Error(`Command failed: ${cmd.join(" ")}\n${result.stderr || result.stdout}`);
      }
      return result.stdout;
    },
  };
});

// Fixture repo (mirrors spawn.test.ts): repo → repo/issue-7, /repo-issue-7.
const REPO_ROOT = "/repo";
const ISSUE = 7;
const BRANCH = "repo/issue-7";
const WORKTREE = "/repo-issue-7";
const AGENT = "imp-7";
const REMOTE_URL = "git@github.com:owner/repo.git";
const MERGED_PR = 23;

/** hc get output for the issue's live agent — get shape with nested status. */
function getRecord(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    address: "t9",
    name: AGENT,
    cwd: WORKTREE,
    state: "live",
    status: { app: "pi", state: "working" },
    turn: 3,
    argv: ["pi", "--approve"],
    ...overrides,
  });
}

/** Responders for a teardownable repo: agent live at the worktree, merged PR. */
function givenTeardownableRepo(): void {
  harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "rev-parse", () => harness.ok(REPO_ROOT));
  harness.respond(
    (cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list",
    () =>
      harness.ok(
        `worktree ${REPO_ROOT}\nHEAD abcdef0\n\nworktree ${WORKTREE}\nHEAD abcdef1\nbranch refs/heads/${BRANCH}\n`,
      ),
  );
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
    harness.ok(
      JSON.stringify({
        terminals: [{ address: "t9", name: AGENT, cwd: WORKTREE, state: "live", status: "working", turn: 3 }],
      }),
    ),
  );
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () => harness.ok(getRecord()));
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "kill", () => harness.ok(""));
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
  harness.respond(
    (cmd) =>
      (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove") ||
      (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
      (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "prune"),
    () => harness.ok(""),
  );
  harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "config" && cmd[2] === "--get", () =>
    harness.ok(REMOTE_URL),
  );
  harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () =>
    harness.ok(`[{"number":${MERGED_PR}}]`),
  );
}

const savedHcScope = process.env.HC_SCOPE;

beforeEach(() => {
  harness.reset();
  process.env.HC_SCOPE = "test-core";
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
});

afterEach(() => {
  if (savedHcScope === undefined) {
    delete process.env.HC_SCOPE;
  } else {
    process.env.HC_SCOPE = savedHcScope;
  }
});

describe("teardownIssue — branch delete is merged-PR-gated (never destroy an unmerged branch)", () => {
  it("keeps the local branch and notes when no merged PR exists for it", async () => {
    let killed = false;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "kill",
      () => {
        killed = true;
        return harness.ok("");
      },
    );
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => harness.ok(killed ? getRecord({ state: "finished", status: null }) : getRecord()),
    );
    // Registered FIRST: no merged PR for the branch.
    harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () => harness.ok("[]"));
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.deletedBranch).toBe(null);
    expect(result.removedWorktree).toBe(WORKTREE);
    expect(result.notes).toEqual([
      expect.stringMatching(/NOT deleted — no merged PR found for it/),
    ]);
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "branch" && c.cmd[2] === "-D")).toBe(false);
  });
});

describe("teardownIssue — happy path", () => {
  it("stops the terminal (rm once finished), removes the worktree, deletes the merged-PR branch, prunes", async () => {
    // The kill flips the terminal: every get after it reports finished.
    let killed = false;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "kill",
      () => {
        killed = true;
        return harness.ok("");
      },
    );
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => harness.ok(killed ? getRecord({ state: "finished", status: null }) : getRecord()),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result).toEqual({
      stoppedTerminal: "t9",
      removedWorktree: WORKTREE,
      deletedBranch: BRANCH,
      notes: [],
    });
    const seq = harness.calls.map((c) => c.cmd.join(" "));
    const killAt = seq.findIndex((s) => s.startsWith("hc kill t9"));
    const getAfterKill = seq.findIndex((s, i) => i > killAt && s.startsWith("hc get t9"));
    const rmAt = seq.findIndex((s) => s.startsWith("hc rm t9"));
    expect(killAt).toBeGreaterThan(-1);
    expect(getAfterKill, "polls after the kill").toBeGreaterThan(killAt);
    expect(rmAt, "rm only after polling to finished").toBeGreaterThan(getAfterKill);
    expect(seq.some((s) => s.startsWith("git worktree remove --force /repo-issue-7"))).toBe(true);
    expect(seq.some((s) => s.startsWith("git branch -D repo/issue-7"))).toBe(true);
    expect(seq.some((s) => s.startsWith("git worktree prune"))).toBe(true);
  });
});

describe("teardownIssue — env gate (Decision 7 as amended: refuse outside a core terminal)", () => {
  it("refuses when HC_SCOPE is unset instead of silently driving a core", async () => {
    delete process.env.HC_SCOPE;
    await expect(teardownIssue(ISSUE, REPO_ROOT)).rejects.toThrow(
      /requires running inside a herdr core terminal/i,
    );
  });
});
