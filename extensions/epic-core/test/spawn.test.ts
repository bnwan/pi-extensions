import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildSpawnPrompt } from "../src/prompts";
import { spawnPick } from "../src/spawn";

/**
 * spawn + teardown shell-call tests. Per the issue's amendment: fixture-based
 * records (from test/core.test.ts's captured fixtures) plus a small mock
 * harness around shell.ts that records argv sequences — no real git/hc/gh is
 * ever invoked. vitest mocks the resolved src/shell.ts module, so every
 * importer (core.ts, spawn.ts, check.ts, git commands) routes through the
 * harness.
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

// Fixture repo: basenames drive branch/worktree naming (repo → repo/issue-7,
// /repo-issue-7) exactly as buildIssueBranch/buildIssueWorktreePath compute.
const REPO_ROOT = "/repo";
const ISSUE = 7;
const BRANCH = "repo/issue-7";
const WORKTREE = "/repo-issue-7";
const AGENT = "imp-7";
const ADDRESS = "vps/t9";

/** hc run/get output — top-level terminal record (get shape, live pi working). */
function terminalRecord(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    address: ADDRESS,
    name: AGENT,
    cwd: WORKTREE,
    state: "live",
    status: "working",
    turn: 0,
    agent: "pi",
    ...overrides,
  });
}

/** Responders for a repo where the happy-path spawn can run. */
function givenSpawnableRepo(): void {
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
    () => harness.ok(""),
  );
  harness.respond(
    (cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "add",
    () => harness.ok("Preparing worktree"),
  );
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "run", () => harness.ok(terminalRecord()));
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "send", () => harness.ok(""));
  // The boot gate + acceptance poll read the terminal back — pi is already
  // up and working in the clean fixture, so both pass on the first poll.
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () => harness.ok(terminalRecord()));
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "label", () => harness.ok(""));
}

/** The recorded argv of the first call matching the prefix, failing loudly when absent. */
function argvOf(...prefix: string[]): string[] {
  const call = harness.calls.find((c) => prefix.every((p, i) => c.cmd[i] === p));
  expect(call, `expected a recorded call matching: ${prefix.join(" ")}`).toBeDefined();
  return call!.cmd;
}

const savedHcScope = process.env.HC_SCOPE;

beforeEach(() => {
  harness.reset();
  // The test core env: HC_SCOPE set + hc answers --version (isCoreEnv's gate).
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

describe("spawnPick — env gate (Decision 7 as amended: refuse outside a core terminal)", () => {
  it("refuses when HC_SCOPE is unset instead of silently driving a core", async () => {
    delete process.env.HC_SCOPE;
    await expect(spawnPick({ issue: ISSUE, cwd: REPO_ROOT })).rejects.toThrow(
      /requires running inside a herdr core terminal/i,
    );
  });
});

describe("spawnPick — in-flight refusal (never double-assign)", () => {
  it("refuses when the issue already has a worktree/branch and mutates nothing", async () => {
    // Registered FIRST so it wins over givenSpawnableRepo's empty-list default.
    harness.respond(
      (cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list",
      () => harness.ok(`worktree /elsewhere\nHEAD abcdef0\nbranch refs/heads/${BRANCH}\n\n`),
    );
    givenSpawnableRepo();
    await expect(spawnPick({ issue: ISSUE, cwd: REPO_ROOT })).rejects.toThrow(
      /already has a worktree\/branch .* — it is in flight/,
    );
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "worktree" && c.cmd[2] === "add")).toBe(false);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "run")).toBe(false);
  });
});

describe("spawnPick — dry_run (Decision 8: print the exact hc calls, mutate nothing)", () => {
  it("prints the exact worktree/hc argv and records no mutating call", async () => {
    const notes: string[] = [];
    givenSpawnableRepo();
    const record = await spawnPick({
      issue: ISSUE,
      cwd: REPO_ROOT,
      machine: "vps",
      epic: 1,
      dryRun: true,
      notify: (m) => notes.push(m),
    });

    expect(record.terminal).toBe(null);
    const plan = notes.join("\n");
    expect(plan).toContain("git worktree add -b repo/issue-7 /repo-issue-7 main");
    expect(plan).toContain("hc run --bg --on vps --json --name imp-7 --cwd /repo-issue-7 -- pi --approve");
    // Lifecycle calls are address-addressed (Decision 7 amended): hc send to a
    // NAME fails in hc, so the plan prints the <address> placeholder the real
    // call fills in from hc run's output — never the agent name.
    expect(plan).toContain("hc send <address>");
    expect(plan).toContain("hc label <address> epic=1 issue=7");
    expect(plan).toContain("resolved from hc run");
    expect(plan).not.toMatch(/hc send imp-7/);
    expect(plan).not.toMatch(/hc label imp-7/);
    const mutating = harness.calls.filter(
      (c) => !(c.cmd[0] === "hc" && c.cmd[1] === "--version") &&
        !(c.cmd[0] === "git" && (c.cmd[1] === "rev-parse" || (c.cmd[1] === "worktree" && c.cmd[2] === "list"))),
    );
    expect(mutating).toEqual([]);
  });

  it("still refuses an in-flight issue instead of printing a plan that would be refused", async () => {
    harness.respond(
      (cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list",
      () => harness.ok(`worktree /elsewhere\nHEAD abcdef0\nbranch refs/heads/${BRANCH}\n\n`),
    );
    givenSpawnableRepo();
    const notes: string[] = [];
    await expect(
      spawnPick({ issue: ISSUE, cwd: REPO_ROOT, dryRun: true, notify: (m) => notes.push(m) }),
    ).rejects.toThrow(/it is in flight/);
    expect(notes).toEqual([]);
  });
});

describe("spawnPick — rollback with a still-live agent (never delete its worktree)", () => {
  it("keeps worktree + branch and reports Rollback INCOMPLETE when the terminal never finishes", async () => {
    // Registered FIRST: send fails; kill succeeds but the terminal stays live.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "send", () => harness.fail("send failed"));
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => harness.ok(terminalRecord()), // live forever, even after kill
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "kill", () => harness.ok(""));
    givenSpawnableRepo();

    const message = await spawnPick({
      issue: ISSUE,
      cwd: REPO_ROOT,
      stop: { timeoutMs: 100, intervalMs: 20, sleep: async () => {} },
    }).catch((e) => (e instanceof Error ? e.message : String(e)));

    expect(message).toMatch(
      /Rollback INCOMPLETE \(agent terminal vps\/t9 still running — worktree \/repo-issue-7 and branch repo\/issue-7 KEPT\)/,
    );
    expect(message).toMatch(/terminal vps\/t9 still live after 100 ms/);
    // The live agent's cwd is the worktree — nothing may delete it or the
    // checked-out branch while the agent runs.
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "worktree" && c.cmd[2] === "remove")).toBe(false);
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "branch")).toBe(false);
  });
});

describe("spawnPick — rollback resolves a name-blocked or orphaned terminal (issue's coreKill(imp-<n>) contract)", () => {
  it("stops the imp-<n> terminal found by coreFind when coreRun never returned an address", async () => {
    // Registered FIRST: hc run fails (e.g. name in use), but an imp-7 terminal
    // exists (a leftover from an earlier spawn) — the rollback contract targets
    // imp-<n>, so it must be resolved and stopped, not left behind.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "run", () => harness.fail("terminal name imp-7 already in use"));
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
      (cmd) =>
        harness.ok(
          killed
            // Echo the queried address (mock fidelity, as in teardown.test.ts).
            ? terminalRecord({ state: "finished", status: null, turn: 1, address: cmd[2] ?? ADDRESS })
            : terminalRecord({ address: cmd[2] ?? ADDRESS }),
        ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        JSON.stringify({ terminals: [{ address: "t9", name: AGENT, cwd: WORKTREE, state: "live", status: "working", turn: 0 }] }),
      ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    await expect(spawnPick({ issue: ISSUE, cwd: REPO_ROOT })).rejects.toThrow(
      /Rolled back: stopped terminal t9, removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./,
    );
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc kill t9")).toBe(true);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc rm t9")).toBe(true);
  });
});

describe("spawnPick — rollback never touches a foreign same-named terminal (Decision 5)", () => {
  it("stops a leftover whose cwd is a SUBDIRECTORY of the new worktree (same predicate as the check/teardown)", async () => {
    // Round 6 MAJOR: the rollback guard must use the shared cwdIsWorktree
    // predicate — a live agent cd-ed into <worktree>/src is IN the worktree;
    // the strict !== guard left it running while the rollback force-removed
    // its worktree and branch.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "run", () => harness.fail("terminal name imp-7 already in use"));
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
      (cmd) =>
        harness.ok(
          killed
            ? JSON.stringify({ address: cmd[2], name: AGENT, cwd: `${WORKTREE}/src`, state: "finished", status: null, turn: 1 })
            : JSON.stringify({ address: cmd[2], name: AGENT, cwd: `${WORKTREE}/src`, state: "live", status: { app: "pi", state: "working" }, turn: 0 }),
        ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        JSON.stringify({
          terminals: [{ address: "t9", name: AGENT, cwd: `${WORKTREE}/src`, state: "live", status: "working", turn: 0 }],
        }),
      ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    const message = await spawnPick({ issue: ISSUE, cwd: REPO_ROOT }).catch((e) =>
      e instanceof Error ? e.message : String(e),
    );

    expect(message).toMatch(/Rolled back: stopped terminal t9, removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc kill t9")).toBe(true);
  });

  it("leaves a leftover imp-<n> whose cwd is not this spawn's worktree — but stays machine-scoped elsewhere", async () => {
    // Registered FIRST: hc run fails; a FOREIGN imp-7 (same name, other cwd)
    // exists — exactly the case teardown's cwd guard refuses to touch.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "run", () => harness.fail("terminal name imp-7 already in use"));
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all",
      () =>
        harness.ok(
          JSON.stringify({ terminals: [{ address: "t9", name: AGENT, cwd: "/home/x/other-repo", state: "live", status: "working", turn: 0 }] }),
        ),
    );
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      (cmd) =>
        harness.ok(
          cmd[2] === "t9"
            ? JSON.stringify({ address: "t9", name: AGENT, cwd: "/home/x/other-repo", state: "live", status: { app: "pi", state: "working" }, turn: 0 })
            : JSON.stringify({ address: cmd[2], name: AGENT, cwd: WORKTREE, state: "live", status: { app: "pi", state: "working" }, turn: 0 }),
        ),
    );
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    const message = await spawnPick({ issue: ISSUE, cwd: REPO_ROOT }).catch((e) =>
      e instanceof Error ? e.message : String(e),
    );

    expect(harness.calls.some((c) => c.cmd[0] === "hc" && ["kill", "rm"].includes(c.cmd[1]!))).toBe(false);
    // This call's own artifacts are still rolled back.
    expect(message).toMatch(/Rolled back: removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./);
    expect(message).toMatch(/leftover imp-7 terminal t9 at \/home\/x\/other-repo is not this spawn's worktree — left alone/);
  });

  it("stops the imp-<n> leftover when its cwd IS the new worktree, machine-scoped (vps)", async () => {
    // Machine-scoped fallback: run fails on the vps core, vps/t9 sits at the
    // worktree — resolved through the vps filter and stopped at its address.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "run", () => harness.fail("terminal name imp-7 already in use"));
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
      (cmd) =>
        harness.ok(
          killed
            ? JSON.stringify({ address: cmd[2], name: AGENT, cwd: WORKTREE, state: "finished", status: null, turn: 1 })
            : JSON.stringify({ address: cmd[2], name: AGENT, cwd: WORKTREE, state: "live", status: { app: "pi", state: "working" }, turn: 0 }),
        ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        JSON.stringify({
          terminals: [
            { address: "vps/t9", name: AGENT, cwd: WORKTREE, state: "live", status: "working", turn: 0 },
            { address: "t9", name: AGENT, cwd: "/home/x/other-repo", state: "live", status: "working", turn: 0 },
          ],
        }),
      ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    const message = await spawnPick({ issue: ISSUE, cwd: REPO_ROOT, machine: "vps" }).catch((e) =>
      e instanceof Error ? e.message : String(e),
    );

    expect(message).toMatch(/Rolled back: stopped terminal vps\/t9, removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc kill vps/t9")).toBe(true);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc kill t9")).toBe(false);
  });
});

describe("spawnPick — rollback message honesty", () => {
  it("says ATTEMPTED when the terminal stop left notes, never plain 'stopped'", async () => {
    // Registered FIRST: send fails, kill succeeds, rm fails → stopTerminal notes.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "send", () => harness.fail("send failed"));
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
      () =>
        harness.ok(
          killed
            ? terminalRecord({ state: "finished", status: null, turn: 1 })
            : terminalRecord(),
        ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.fail("rm rejected"));
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    const message = await spawnPick({ issue: ISSUE, cwd: REPO_ROOT }).catch((e) =>
      e instanceof Error ? e.message : String(e),
    );
    expect(message).toMatch(
      /send failed\nRolled back: attempted to stop terminal vps\/t9, removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\.\nTerminal stop notes: hc rm failed for vps\/t9/,
    );
    // The unqualified claim must not appear anywhere in the message.
    expect(message).not.toMatch(/stopped terminal/);
    expect(message).toMatch(/attempted to stop terminal vps\/t9/);
  });
});

describe("spawnPick — rollback after a successful hc run (kill → poll → rm)", () => {
  it("stops the terminal (rm only once finished) and removes worktree + branch when hc send fails", async () => {
    // Registered FIRST: hc send fails after the agent started.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "send", () => harness.fail("send failed"));
    // The poll: the terminal flips to finished once it is killed. (The boot
    // gate + acceptance poll read live terminals too, so a bare get counter
    // would flip the record to finished before the stop path ever polled.)
    let killed = false;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "kill",
      () => {
        killed = true;
        return harness.ok("");
      },
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(
        killed
          ? terminalRecord({ state: "finished", status: null, turn: 1 })
          : terminalRecord(),
      ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "kill", () => harness.ok(""));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    await expect(spawnPick({ issue: ISSUE, cwd: REPO_ROOT })).rejects.toThrow(
      /send failed\nRolled back: stopped terminal vps\/t9, removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./,
    );

    // The kill → poll → rm sequence: hc rm runs only after the terminal
    // reported finished, and rm addresses the terminal, not the name.
    const seq = harness.calls.map((c) => c.cmd.join(" "));
    const killAt = seq.findIndex((s) => s.startsWith("hc kill vps/t9"));
    const getAfterKill = seq.findIndex((s, i) => i > killAt && s.startsWith("hc get vps/t9"));
    const rmAt = seq.findIndex((s) => s.startsWith("hc rm vps/t9"));
    expect(killAt).toBeGreaterThan(-1);
    expect(getAfterKill).toBeGreaterThan(killAt);
    expect(rmAt).toBeGreaterThan(getAfterKill);
    expect(seq.filter((s) => s.startsWith("hc rm")).length).toBe(1);
  });
});

describe("spawnPick — labels (Decision 8 + CALL-3: opportunistic when epic is given)", () => {
  it("labels the spawned agent epic=<e> issue=<n> at the ADDRESS", async () => {
    givenSpawnableRepo();
    const record = await spawnPick({ issue: ISSUE, cwd: REPO_ROOT, epic: 1 });
    expect(argvOf("hc", "label")).toEqual(["hc", "label", ADDRESS, "epic=1", "issue=7"]);
    expect(record.terminal).toBe(ADDRESS);
  });
});

describe("spawnPick — label failure is non-fatal (labels are optional metadata, CALL-3)", () => {
  it("keeps the running agent and surfaces a note instead of rolling back when hc label fails", async () => {
    // Registered FIRST: labeling fails after the agent was already prompted.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "label", () => harness.fail("label rejected"));
    givenSpawnableRepo();
    const notes: string[] = [];

    const record = await spawnPick({ issue: ISSUE, cwd: REPO_ROOT, epic: 1, notify: (m) => notes.push(m) });

    // The agent stays alive (terminal kept, worktree/branch kept), the failure
    // is surfaced — a cosmetic label never rolls a working spawn back.
    expect(record.terminal).toBe(ADDRESS);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && ["kill", "rm"].includes(c.cmd[1]!))).toBe(false);
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "worktree" && c.cmd[2] === "remove")).toBe(false);
    expect(notes.some((m) => /hc label failed for/.test(m))).toBe(true);
  });
});

describe("spawnPick — rollback on hc run failure", () => {
  it("removes the worktree and deletes the branch, leaving nothing behind", async () => {
    // hc run fails (e.g. the name is taken on that core) — registered FIRST so
    // it wins over givenSpawnableRepo's ok() default.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "run",
      () => harness.fail("terminal name imp-7 already in use"),
    );
    givenSpawnableRepo();
    // Rollback calls: succeed so the happy rollback path is exercised.
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );

    await expect(spawnPick({ issue: ISSUE, cwd: REPO_ROOT })).rejects.toThrow(
      /terminal name imp-7 already in use\nRolled back: removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./,
    );

    // The original caller's error preceded the cleanup, in order…
    const sequence = harness.calls.map((c) =>
      [c.cmd[0], c.cmd[1], c.cmd[2] ?? ""].join(" "),
    );
    const runAt = sequence.findIndex((s) => s.startsWith("hc run"));
    const removeAt = sequence.findIndex((s) => s.startsWith("git worktree remove"));
    const branchAt = sequence.findIndex((s) => s.startsWith("git branch -D"));
    expect(runAt).toBeGreaterThan(-1);
    expect(removeAt).toBeGreaterThan(runAt);
    expect(branchAt).toBeGreaterThan(removeAt);
    // …and there was no terminal to stop (coreRun never returned an address).
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && ["kill", "rm", "label"].includes(c.cmd[1]))).toBe(false);
  });
});

describe("spawnPick — happy path (worktree → hc run → hc send)", () => {
  it("runs the argv sequence worktree add → hc run pi --approve → hc send at the ADDRESS", async () => {
    givenSpawnableRepo();
    const record = await spawnPick({ issue: ISSUE, cwd: REPO_ROOT, machine: "vps" });

    expect(record).toMatchObject({
      issue: ISSUE,
      agent: AGENT,
      worktree: WORKTREE,
      branch: BRANCH,
      terminal: ADDRESS,
      gate: false,
    });

    // Worktree first — on the default base branch.
    expect(argvOf("git", "worktree", "add")).toEqual([
      "git",
      "worktree",
      "add",
      "-b",
      BRANCH,
      WORKTREE,
      "main",
    ]);
    // The agent: --on on run only (Decision 7 amended), --json for a parsed address.
    expect(argvOf("hc", "run")).toEqual([
      "hc",
      "run",
      "--bg",
      "--on",
      "vps",
      "--json",
      "--name",
      AGENT,
      "--cwd",
      WORKTREE,
      "--",
      "pi",
      "--approve",
    ]);
    // The prompt goes to the ADDRESS hc run returned, never the agent name.
    expect(argvOf("hc", "send")).toEqual([
      "hc",
      "send",
      ADDRESS,
      buildSpawnPrompt({ issue: ISSUE, worktree: WORKTREE, gate: false }),
    ]);
    // No epic given → no label call (CALL-3: labels are opportunistic).
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "label")).toBe(false);
    // Clean path: the boot gate + acceptance poll ran (hc get), but no
    // corrective Enter was needed (the acceptance poll accepted on first read).
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "get")).toBe(true);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "keys")).toBe(false);
  });
});

describe("spawnPick — prompt acceptance guards (the 2048 #330 boot-race incident)", () => {
  it("self-heals an unsubmitted prompt with one corrective Enter and surfaces the note", async () => {
    // The incident shape: pi boots (reports "idle"), hc send fires, and the
    // acceptance poll finds the agent still "idle" with turn 0 — the prompt
    // sits unsubmitted in the editor. The corrective hc keys enter flips it
    // to working and the spawn claims success WITH the hiccup surfaced.
    let entered = false;
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "keys",
      () => {
        entered = true;
        return harness.ok('{"status":"idle","turn":0}');
      },
    );
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () =>
        harness.ok(
          entered
            ? terminalRecord()
            : terminalRecord({ status: { app: "pi", state: "idle" } }),
        ),
    );
    givenSpawnableRepo();
    const notes: string[] = [];

    const record = await spawnPick({
      issue: ISSUE,
      cwd: REPO_ROOT,
      wait: { timeoutMs: 30, intervalMs: 5, sleep: async () => {} },
      notify: (m) => notes.push(m),
    });

    expect(record.terminal).toBe(ADDRESS);
    expect(harness.calls.some((c) => c.cmd.join(" ") === `hc keys ${ADDRESS} enter`)).toBe(true);
    expect(harness.calls.some((c) => c.cmd[0] === "git" && c.cmd[1] === "worktree" && c.cmd[2] === "remove")).toBe(false);
    expect(notes.some((m) => /corrective Enter submitted it/.test(m))).toBe(true);
  });

  it("fails the spawn (rollback) when the prompt is never accepted even after the corrective Enter", async () => {
    // A stuck-in-editor prompt must never read as a healthy spawn: both
    // acceptance windows lapse on an "idle" agent, the spawn throws, and the
    // full rollback frees the worktree/branch for a re-run of epic_spawn.
    let killed = false;
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "keys", () => harness.ok(""));
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "kill",
      () => {
        killed = true;
        return harness.ok("");
      },
    );
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () =>
        harness.ok(
          killed
            ? terminalRecord({ state: "finished", status: null, exit_code: 0 })
            : terminalRecord({ status: { app: "pi", state: "idle" } }),
        ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    const message = await spawnPick({
      issue: ISSUE,
      cwd: REPO_ROOT,
      wait: { timeoutMs: 30, intervalMs: 5, sleep: async () => {} },
      stop: { timeoutMs: 100, intervalMs: 20, sleep: async () => {} },
    }).catch((e) => (e instanceof Error ? e.message : String(e)));

    expect(message).toMatch(/the implementer prompt was never accepted by imp-7 even after a corrective Enter/);
    expect(message).toMatch(/Rolled back: stopped terminal vps\/t9, removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./);
    expect(harness.calls.some((c) => c.cmd.join(" ") === `hc keys ${ADDRESS} enter`)).toBe(true);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "kill" && c.cmd[2] === ADDRESS)).toBe(true);
  });

  it("fails fast (before the paste) when pi exits during boot", async () => {
    // A dead pi never receives the prompt: the boot gate throws on the
    // finished record and the rollback frees the worktree/branch.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "get",
      () => harness.ok(terminalRecord({ state: "finished", status: null, exit_code: 1 })),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "rm", () => harness.ok(""));
    harness.respond(
      (cmd) =>
        (cmd[0] === "git" && cmd[1] === "branch" && cmd[2] === "-D") ||
        (cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "remove"),
      () => harness.ok(""),
    );
    givenSpawnableRepo();

    const message = await spawnPick({
      issue: ISSUE,
      cwd: REPO_ROOT,
      wait: { timeoutMs: 100, intervalMs: 20, sleep: async () => {} },
    }).catch((e) => (e instanceof Error ? e.message : String(e)));

    expect(message).toMatch(/pi exited during boot in vps\/t9 \(exit 1\)/);
    expect(harness.calls.some((c) => c.cmd[0] === "hc" && c.cmd[1] === "send")).toBe(false);
    expect(message).toMatch(/removed worktree \/repo-issue-7 and deleted branch repo\/issue-7\./);
  });
});
