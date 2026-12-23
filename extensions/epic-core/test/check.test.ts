import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runEpicCheck } from "../src/check";
import { formatCheckRow } from "../src/index";

/**
 * runEpicCheck tests — the harness block is the same mock-harness approach as
 * test/teardown.test.ts around shell.ts. Fixture-driven where a capture
 * exists (ls-working.json covers "a live pi working while other pi terminals
 * run beside it"); synthetic hc responses cover the shapes no capture has
 * (finished agents named imp-<n>, labels, get failures).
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

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

/** Repo + issue constants (mirrors teardown.test.ts): /repo → repo/issue-<n>, /repo-issue-<n>. */
const REPO_ROOT = "/repo";
const REMOTE_URL = "git@github.com:owner/repo.git";

/** Standby responders for the repo-side sources: empty worktree + PR lists. */
function givenEmptyRepoSignals(): void {
  harness.respond(
    (cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list",
    () => harness.ok(`worktree ${REPO_ROOT}\nHEAD abcdef0\n`),
  );
  harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () =>
    harness.ok("[]"),
  );
}

/** hc ls --all response, optionally with per-terminal overrides applied to a base record. */
function lsOutput(terminals: Record<string, unknown>[]): string {
  return JSON.stringify({
    hidden_finished: 0,
    machines: [{ name: "vps", state: "connected" }],
    terminals,
  });
}

const savedHcScope = process.env.HC_SCOPE;

beforeEach(() => {
  harness.reset();
  process.env.HC_SCOPE = "test-core";
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
  harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "rev-parse", () => harness.ok(REPO_ROOT));
  harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "config" && cmd[2] === "--get", () =>
    harness.ok(REMOTE_URL),
  );
});

afterEach(() => {
  if (savedHcScope === undefined) {
    delete process.env.HC_SCOPE;
  } else {
    process.env.HC_SCOPE = savedHcScope;
  }
});

describe("runEpicCheck", () => {
  it("merges the live working agent, its worktree, and its open PR into one row (fixture), ignoring non-imp terminals", async () => {
    // The captured VPS ls has a live working imp-1 beside finished/live pi-*
    // terminals — rename the agent issue-side (imp-1 → imp-5) and give the
    // repo a matching worktree + open PR so all three signals land in one row.
    const parsed = JSON.parse(fixture("ls-working.json")) as { terminals: Record<string, unknown>[] };
    parsed.terminals = parsed.terminals.map((t) =>
      t.name === "imp-1" ? { ...t, name: "imp-5" } : t,
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(JSON.stringify(parsed)),
    );
    harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list", () =>
      harness.ok(
        `worktree /repo\nHEAD abcdef0\n\nworktree /repo-issue-5\nHEAD abcdef1\nbranch refs/heads/repo/issue-5\n`,
      ),
    );
    harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () =>
      harness.ok(`[{"number":15,"headRefName":"repo/issue-5","title":"feat: slice five","assignees":[]}]`),
    );

    const rows = await runEpicCheck(REPO_ROOT);

    expect(rows).toEqual([
      {
        issue: 5,
        agent: "imp-5",
        status: "working",
        terminal: "vps/t7",
        turn: 0,
        worktree: "/repo-issue-5",
        branch: "repo/issue-5",
        pr: 15,
        labels: null,
      },
    ]);
  });

  it("reports a finished agent's exit outcome and labels from hc get (fixture: exit 0)", async () => {
    // A finished imp-<n> keeps its name in hc ls; its exit_code (and labels)
    // come from the per-terminal hc get (epic #1 amendment — ls lacks them).
    // get-finished.json is the captured killed-terminal record (exit_code 0).
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "vps/t4", name: "imp-9", state: "finished", turn: 1 }])),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () => harness.ok(fixture("get-finished.json")));
    givenEmptyRepoSignals();

    const rows = await runEpicCheck(REPO_ROOT);

    expect(rows).toEqual([
      {
        issue: 9,
        agent: "imp-9",
        status: "finished(exit 0)",
        terminal: "vps/t4",
        turn: 1,
        worktree: null,
        branch: null,
        pr: null,
        labels: { "herdr.seen": "1" },
      },
    ]);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc get vps/t4 --json")).toBe(true);
  });

  it("reports finished(exit 1) for a crashed agent — never read as idle — with epic/issue labels", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t3", name: "imp-4", state: "finished", turn: 2 }])),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      // The spawned-agent label shape: epic=<e> issue=<n> set by hc label.
      harness.ok(
        JSON.stringify({
          address: "t3",
          name: "imp-4",
          state: "finished",
          status: null,
          turn: 2,
          exit_code: 1,
          labels: { epic: "1", issue: "4" },
        }),
      ),
    );
    givenEmptyRepoSignals();

    const rows = await runEpicCheck(REPO_ROOT);

    expect(rows).toEqual([
      {
        issue: 4,
        agent: "imp-4",
        status: "finished(exit 1)",
        terminal: "t3",
        turn: 2,
        worktree: null,
        branch: null,
        pr: null,
        labels: { epic: "1", issue: "4" },
      },
    ]);
  });

  it("falls back to finished(exit ?) when the per-terminal get fails — finished is never misread as idle", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t3", name: "imp-6", state: "finished" }])),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok('{"error":{"kind":"not_found"}}'),
    );
    givenEmptyRepoSignals();

    const rows = await runEpicCheck(REPO_ROOT);

    expect(rows).toEqual([
      {
        issue: 6,
        agent: "imp-6",
        status: "finished(exit ?)",
        terminal: "t3",
        turn: null,
        worktree: null,
        branch: null,
        pr: null,
        labels: null,
      },
    ]);
  });

  it("reports a live blocked agent from the captured fixture (imp-1b renamed issue-side)", async () => {
    const parsed = JSON.parse(fixture("ls-blocked.json")) as { terminals: Record<string, unknown>[] };
    parsed.terminals = parsed.terminals.map((t) =>
      t.name === "imp-1b" ? { ...t, name: "imp-12" } : t,
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(JSON.stringify(parsed)),
    );
    givenEmptyRepoSignals();

    const rows = await runEpicCheck(REPO_ROOT);

    // Two imp-* terminals in the capture (imp-1 live done, imp-12 formerly
    // imp-1b blocked); the pi-* noise is ignored by the name regex.
    expect(rows.map((r) => r.issue)).toEqual([1, 12]);
    const blocked = rows.find((r) => r.issue === 12);
    expect(blocked).toEqual({
      issue: 12,
      agent: "imp-12",
      status: "blocked",
      terminal: "vps/t8",
      turn: 0,
      worktree: null,
      branch: null,
      pr: null,
      labels: null,
    });
    expect(rows.find((r) => r.issue === 1)).toMatchObject({ status: "done", turn: 1 });
  });

  it("tolerates a live agent with no status at all (plain program before pi reports)", async () => {
    const parsed = JSON.parse(fixture("synthetic-no-status.json")) as {
      terminals: (Record<string, unknown> & { name?: string })[];
    };
    parsed.terminals[0].name = "imp-8";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(JSON.stringify(parsed)),
    );
    givenEmptyRepoSignals();

    const rows = await runEpicCheck(REPO_ROOT);

    expect(rows[0]).toMatchObject({ issue: 8, agent: "imp-8", status: null, turn: 0 });
  });

  it("keeps stale rows visible: worktree + PR outlive a removed agent terminal", async () => {
    harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list", () =>
      harness.ok(
        `worktree /repo
HEAD abcdef0\n\nworktree /repo-issue-3\nHEAD abcdef1\nbranch refs/heads/repo/issue-3\n`,
      ),
    );
    harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () =>
      harness.ok(`[{"number":13,"headRefName":"repo/issue-3","title":"feat: slice three","assignees":[]}]`),
    );
    givenEmptyRepoSignals();
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all",
      () => harness.ok(lsOutput([])),
    );

    const rows = await runEpicCheck(REPO_ROOT);

    expect(rows).toEqual([
      {
        issue: 3,
        agent: null,
        status: null,
        terminal: null,
        turn: null,
        worktree: "/repo-issue-3",
        branch: "repo/issue-3",
        pr: 13,
        labels: null,
      },
    ]);
  });

  it("sorts rows by issue ascending across all three sources", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t7", name: "imp-7", state: "live", status: "working", turn: 1 }])),
    );
    // The PR lands first in ls order (issue 2), the agent later (issue 7);
    // the worktree (issue 5) sits in between.
    harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list", () =>
      harness.ok(
        `worktree /repo\nHEAD abcdef0\n\nworktree /repo-issue-5\nHEAD abcdef1\nbranch refs/heads/repo/issue-5\n`,
      ),
    );
    harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () =>
      harness.ok(`[{"number":2,"headRefName":"repo/issue-2","title":"t","assignees":[]}]`),
    );

    const rows = await runEpicCheck(REPO_ROOT);

    expect(rows.map((r) => r.issue)).toEqual([2, 5, 7]);
  });
});

describe("formatCheckRow", () => {
  it("prints the working agent with its turn and terminal address", () => {
    expect(
      formatCheckRow({
        issue: 4,
        agent: "imp-4",
        status: "working",
        terminal: "vps/t7",
        turn: 3,
        worktree: "/r-issue-4",
        branch: "r/issue-4",
        pr: null,
        labels: null,
      }),
    ).toBe("#4: agent imp-4 [working turn 3] (terminal vps/t7) worktree r/issue-4");
  });

  it("prints blocked with turn and an open PR", () => {
    expect(
      formatCheckRow({
        issue: 9,
        agent: "imp-9",
        status: "blocked",
        terminal: "t3",
        turn: 1,
        worktree: null,
        branch: null,
        pr: 21,
        labels: null,
      }),
    ).toBe("#9: agent imp-9 [blocked turn 1] (terminal t3) open PR #21");
  });

  it("prints done without turn, finished with the explicit exit outcome, and unknown for a statusless agent", () => {
    const base = {
      worktree: null,
      branch: null,
      pr: null,
      labels: null as Record<string, string> | null,
    };
    expect(
      formatCheckRow({ issue: 1, agent: "imp-1", status: "done", terminal: "t9", turn: null, ...base }),
    ).toBe("#1: agent imp-1 [done] (terminal t9)");
    expect(
      formatCheckRow({ issue: 2, agent: "imp-2", status: "finished(exit 1)", terminal: "t5", turn: 2, ...base }),
    ).toBe("#2: agent imp-2 [finished exit 1] (terminal t5)");
    expect(
      formatCheckRow({ issue: 3, agent: "imp-3", status: null, terminal: "t5", turn: null, ...base }),
    ).toBe("#3: agent imp-3 [unknown] (terminal t5)");
  });

  it("prints surfaced labels beside the agent", () => {
    expect(
      formatCheckRow({
        issue: 4,
        agent: "imp-4",
        status: "finished(exit 0)",
        terminal: "vps/t4",
        turn: 1,
        worktree: null,
        branch: null,
        pr: 16,
        labels: { epic: "1", issue: "4" },
      }),
    ).toBe("#4: agent imp-4 [finished exit 0] (terminal vps/t4) labels epic=1 issue=4 open PR #16");
  });

  it("marks a row with no signals as stale (defensive — rows are built from signals)", () => {
    expect(
      formatCheckRow({
        issue: 5,
        agent: null,
        status: null,
        terminal: null,
        turn: null,
        worktree: null,
        branch: null,
        pr: null,
        labels: null,
      }),
    ).toBe("#5: (stale)");
  });
});
