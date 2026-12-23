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

/** hc get responder that echoes the queried terminal's address (mock fidelity). */
function respondAddressEchoingGet(recordFor: (address: string) => string): void {
  harness.respond(
    (cmd) => cmd[0] === "hc" && cmd[1] === "get",
    (cmd) => harness.ok(recordFor(cmd[2] ?? "t9")),
  );
}

/** Responders for a teardownable repo: agent live at the worktree, merged PR. */
function givenTeardownableRepo(): void {
// Round 4 (mock fidelity): distinguish the rev-parse subcommands — the
  // common dir comes back as the RELATIVE form (".git"), so mainRepoRoot's
  // resolution is genuinely exercised.
  harness.respond(
    (cmd) => cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "--git-common-dir",
    () => harness.ok(".git"),
  );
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

describe("teardownIssue — the cwd guard (kill only the issue worktree's terminal)", () => {
  it("stops the agent when its cwd is a SUBDIRECTORY of the worktree (same predicate as the check)", async () => {
    // Round 5 MAJOR: attribution (issueFromTerminalCwd) tolerates a trailing
    // slash, subdir, and realpath-aliased cwd — the teardown guard MUST use
    // the same predicate, or a subdir-cwd live agent loses its worktree to a
    // force-remove. A subdir-cwd agent is in the worktree: stopping it is
    // exactly what the guard exists to permit.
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
      () => harness.ok(killed ? getRecord({ state: "finished", status: null }) : getRecord({ cwd: `${WORKTREE}/src` })),
    );
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all",
      () =>
        harness.ok(
          JSON.stringify({
            terminals: [{ address: "t9", name: AGENT, cwd: `${WORKTREE}/src`, state: "live", status: "working", turn: 3 }],
          }),
        ),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.stoppedTerminal).toBe("t9");
    expect(result.terminalStillLive).toBe(false);
    expect(result.removedWorktree).toBe(WORKTREE);
    expect(result.deletedBranch).toBe(BRANCH);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc kill t9")).toBe(true);
  });

  it("never stops a terminal whose cwd is not the issue worktree (notes only, cleanup continues)", async () => {
    // Registered FIRST: imp-7's record (both ls and get — the guard reads the
    // get record's cwd) reports a foreign cwd.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all",
      () =>
        harness.ok(
          JSON.stringify({ terminals: [{ address: "t9", name: AGENT, cwd: "/home/x/other-repo", state: "live", status: "working", turn: 3 }] }),
        ),
    );
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () =>
        harness.ok(
          JSON.stringify({ address: "t9", name: AGENT, cwd: "/home/x/other-repo", state: "live", status: { app: "pi", state: "working" }, turn: 3, argv: ["pi", "--approve"] }),
        ),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.stoppedTerminal).toBe(null);
    expect(result.notes).toEqual([
      expect.stringMatching(
        new RegExp(`terminal ${AGENT} \\(t9\\) cwd \\(/home/x/other-repo\\) is not the issue worktree \\(${WORKTREE.replaceAll("/", "\\/")}\\) — terminal left in place \\(live\\)`),
      ),
    ]);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && ["kill", "rm"].includes(c.cmd[1]!))).toBe(false);
    expect(result.removedWorktree).toBe(WORKTREE);
    expect(result.deletedBranch).toBe(BRANCH);
  });
});

describe("teardownIssue — already-finished terminal", () => {
  it("rms an already-finished terminal without killing it", async () => {
    // Registered FIRST: the terminal reports finished on every get.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => harness.ok(getRecord({ state: "finished", status: null })),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.stoppedTerminal).toBe("t9");
    expect(result.notes).toEqual([]);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "kill")).toBe(false);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "rm")).toBe(true);
  });
});

describe("teardownIssue — no terminal found", () => {
  it("notes the missing agent and still cleans worktree + branch", async () => {
    // Registered FIRST: nothing on the local core.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all",
      () => harness.ok(JSON.stringify({ terminals: [] })),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.stoppedTerminal).toBe(null);
    expect(result.notes).toEqual([expect.stringMatching(/no imp-7 terminal found on the local core — nothing to stop/)]);
    expect(result.removedWorktree).toBe(WORKTREE);
    expect(result.deletedBranch).toBe(BRANCH);
  });
});

describe("teardownIssue — machine-scoped resolution (Decision 7 as amended)", () => {
  it("stops imp-<n> on the requested machine, never the same-named local terminal", async () => {
    // get echoes the queried address so the mock exercises address fidelity
    // (Decision 7 amended relies on it).
    let killed = false;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "kill",
      () => {
        killed = true;
        return harness.ok("");
      },
    );
    respondAddressEchoingGet((address) =>
      killed ? getRecord({ address, state: "finished", status: null }) : getRecord({ address }),
    );
    // Registered FIRST: remote-first fixture — imp-7 exists BOTH locally (t9)
    // and on vps (vps/t9); only the requested machine's may be stopped.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all",
      () =>
        harness.ok(
          JSON.stringify({
            terminals: [
              { address: "vps/t9", name: AGENT, cwd: WORKTREE, state: "live", status: "working", turn: 3 },
              { address: "t9", name: AGENT, cwd: WORKTREE, state: "live", status: "working", turn: 3 },
            ],
          }),
        ),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT, { machine: "vps" });

    expect(result.stoppedTerminal).toBe("vps/t9");
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc kill vps/t9")).toBe(true);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc kill t9")).toBe(false);
  });
});

describe("teardownIssue — stop timeout (never rm a live terminal, never delete its worktree)", () => {
  it("keeps the worktree + branch and reports still-live when the terminal never reaches finished", async () => {
    // get ALWAYS reports live even after kill.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => harness.ok(getRecord()),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT, {
      stop: { timeoutMs: 100, intervalMs: 20, sleep: async () => {} },
    });

    expect(result.terminalStillLive).toBe(true);
    expect(result.stoppedTerminal).toBe("t9");
    // The terminal is still running IN the worktree — deleting the worktree
    // (its cwd) or the branch it has checked out would destroy live work.
    expect(result.removedWorktree).toBe(null);
    expect(result.deletedBranch).toBe(null);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "rm")).toBe(false);
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "worktree" && c.cmd[2] === "remove")).toBe(false);
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "branch")).toBe(false);
    expect(result.notes).toEqual([
      expect.stringMatching(/terminal t9 still live after 100 ms — not removed \(never rm a live terminal\)/),
      expect.stringMatching(/worktree \/repo-issue-7 KEPT — the agent terminal is still running in it/),
      expect.stringMatching(/local branch repo\/issue-7 NOT deleted — worktree kept, branch checked out/),
    ]);
  });
});

describe("teardownIssue — terminal vanishes between lookup and get", () => {
  it("notes the disappearance truthfully instead of claiming a terminal was left running", async () => {
    // Registered FIRST: coreFind resolves imp-7 → t9, but get reports not_found.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => harness.ok('{"error":{"kind":"not_found"}}'),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.stoppedTerminal).toBe(null);
    expect(result.notes).toEqual([
      expect.stringMatching(/terminal imp-7 \(t9\) disappeared between lookup and get — nothing to stop/),
    ]);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && ["kill", "rm"].includes(c.cmd[1]!))).toBe(false);
    expect(result.removedWorktree).toBe(WORKTREE);
    expect(result.deletedBranch).toBe(BRANCH);
  });
});

describe("teardownIssue — unreportable live cwd is fail-closed (never delete on unknowns)", () => {
  it("keeps the worktree + branch while a live terminal's cwd cannot be verified", async () => {
    // Registered FIRST: hc get returns a live record WITHOUT a cwd field —
    // normalizeTerminalRecord defaults it to "" — which cannot be compared to
    // the worktree. Deleting the worktree would fail open onto a live agent.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(JSON.stringify({ address: "t9", name: AGENT, state: "live", status: { app: "pi", state: "working" }, turn: 3 })),
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.terminalStillLive).toBe(true);
    expect(result.removedWorktree).toBe(null);
    expect(result.deletedBranch).toBe(null);
    expect(result.notes).toEqual([
      "terminal imp-7 (t9) is live but its cwd is unreportable — cannot verify it sits in the worktree; worktree and branch kept",
      expect.stringMatching(/worktree \/repo-issue-7 KEPT — the agent terminal is still running in it/),
      expect.stringMatching(/local branch repo\/issue-7 NOT deleted — worktree kept, branch checked out/),
    ]);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && ["kill", "rm"].includes(c.cmd[1]!))).toBe(false);
  });
});

describe("teardownIssue — stopTerminal coverage (kill failure continues; gone at entry)", () => {
  it("notes a failed kill but keeps polling and rms once the terminal finishes on its own", async () => {
    let killed = false;
    let killAttempts = 0;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "kill",
      () => {
        killed = true;
        killAttempts += 1;
        return harness.fail("already hung up");
      },
    );
    // Live at the guard get, live at stopTerminal's entry get (so the kill is
    // attempted), then finished on the post-kill poll despite the kill failure.
    let gets = 0;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => {
        gets += 1;
        return gets >= 3
          ? harness.ok(getRecord({ state: "finished", status: null, turn: 4 }))
          : harness.ok(getRecord());
      },
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.terminalStillLive).toBe(false);
    expect(result.stoppedTerminal).toBe("t9");
    expect(result.removedWorktree).toBe(WORKTREE);
    expect(result.deletedBranch).toBe(BRANCH);
    expect(result.notes).toEqual([
      expect.stringMatching(/hc kill failed for t9: already hung up \(continuing to poll\)/),
    ]);
    expect(killAttempts).toBe(1);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "rm")).toBe(true);
  });

  it("notes the terminal gone at stopTerminal's entry and proceeds without rm", async () => {
    // Guard get (#1) passes with the worktree cwd, but stopTerminal's entry
    // get (#2) reports not_found — the terminal vanished in between.
    let gets = 0;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => {
        gets += 1;
        return gets === 1 ? harness.ok(getRecord()) : harness.ok('{"error":{"kind":"not_found"}}');
      },
    );
    givenTeardownableRepo();

    const result = await teardownIssue(ISSUE, REPO_ROOT);

    expect(result.terminalStillLive).toBe(false);
    expect(result.notes).toEqual([
      "terminal t9 is gone (no record) — nothing to stop or remove",
    ]);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && ["kill", "rm"].includes(c.cmd[1]!))).toBe(false);
    expect(result.removedWorktree).toBe(WORKTREE);
    expect(result.deletedBranch).toBe(BRANCH);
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
      terminalStillLive: false,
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
