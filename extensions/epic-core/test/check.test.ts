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
  // Round 4 (mock fidelity): distinguish the rev-parse subcommands — the
  // common dir comes back as the RELATIVE form (".git" from the repo root,
  // as real git prints it), so mainRepoRoot's resolution is genuinely
  // exercised instead of being masked by an always-absolute reply.
  harness.respond(
    (cmd) => cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "--git-common-dir",
    () => harness.ok(".git"),
  );
  harness.respond(
    (cmd) => cmd[0] === "git" && cmd[1] === "rev-parse",
    () => harness.ok(REPO_ROOT),
  );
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
      t.name === "imp-1" ? { ...t, name: "imp-5", cwd: "/repo-issue-5" } : t,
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
        terminals: [{ name: "imp-5", address: "vps/t7", state: "live", status: "working", turn: 0, labels: null }],
      },
    ]);
  });

  it("reports a finished agent's exit outcome and labels from hc get (fixture: exit 0)", async () => {
    // A finished imp-<n> keeps its name in hc ls; its exit_code (and labels)
    // come from the per-terminal hc get (epic #1 amendment — ls lacks them).
    // get-finished.json is the captured killed-terminal record (exit_code 0).
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "vps/t4", name: "imp-9", cwd: "/repo-issue-9", state: "finished", turn: 1 }])),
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
        terminals: [{ name: "imp-9", address: "vps/t4", state: "finished", status: "finished(exit 0)", turn: 1, labels: { "herdr.seen": "1" } }],
      },
    ]);
    expect(harness.calls.some((c) => c.cmd.join(" ") === "hc get vps/t4 --json")).toBe(true);
  });

  it("reports finished(exit 1) for a crashed agent — never read as idle — with epic/issue labels", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t3", name: "imp-4", cwd: "/repo-issue-4", state: "finished", turn: 2 }])),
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
        terminals: [{ name: "imp-4", address: "t3", state: "finished", status: "finished(exit 1)", turn: 2, labels: { epic: "1", issue: "4" } }],
      },
    ]);
  });

  it("falls back to finished(exit ?) when the per-terminal get fails — finished is never misread as idle", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t3", name: "imp-6", cwd: "/repo-issue-6", state: "finished" }])),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () => harness.fail("not_found"));
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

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
        terminals: [{ name: "imp-6", address: "t3", state: "finished", status: "finished(exit ?)", turn: null, labels: null }],
      },
    ]);
  });

  it("degrades gracefully when hc ls fails inside a core — rows from worktrees/PRs survive, with an on-note", async () => {
    // M2 (adversarial pre-review): one broken hc call must not abort the
    // whole check — the note explains the missing agent states.
    harness.respond(
      (cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all",
      () => harness.fail("core daemon unreachable"),
    );
    harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list", () =>
      harness.ok(
        `worktree /repo\nHEAD abcdef0\n\nworktree /repo-issue-9\nHEAD abcdef1\nbranch refs/heads/repo/issue-9\n`,
      ),
    );
    harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () =>
      harness.ok(`[{"number":19,"headRefName":"repo/issue-9","title":"t","assignees":[]}]`),
    );
    const notes: string[] = [];

    const rows = runEpicCheck(REPO_ROOT, { onNote: (message) => notes.push(message) });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ issue: 9, pr: 19, worktree: "/repo-issue-9", agent: null });
    expect(notes).toEqual([
      expect.stringMatching(/core terminals could not be read — agent states not checked/),
    ]);
  });

  it("keeps both duplicate imp-<n> terminals visible across machines; the most-significant terminal owns the row", async () => {
    // M1 (adversarial pre-review): names are per-machine (Decision 7), so
    // `hc ls --all` can return three imp-<n> terminals. The row owner is the
    // most-significant terminal (working > blocked > live-other > finished,
    // then turn desc, then address asc) — deterministically, regardless of
    // hc's ls order (round 2: order-independent ownership) — and a finished
    // or idle sibling can never overwrite it; every address stays listed.
    // Round 2: attribution is repo-scoped, so the captured cwds are mapped
    // onto this repo's issue worktrees (spawn always runs the agent there).
    const parsed = JSON.parse(fixture("synthetic-duplicate-names.json")) as {
      terminals: Record<string, unknown>[];
    };
    parsed.terminals = parsed.terminals.map((t) =>
      t.name === "imp-1" || t.name === "imp-2"
        ? { ...t, cwd: `/repo-issue-${String(t.name).slice(4)}` }
        : t,
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(JSON.stringify(parsed)),
    );
    // The finished duplicate's get (t5; exit_code 0 per the captured ls).
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(
        JSON.stringify({ address: "t5", name: "imp-1", state: "finished", turn: 0, exit_code: 0, labels: { "herdr.seen": "1" } }),
      ),
    );
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

    expect(rows.map((r) => r.issue)).toEqual([1, 2]);
    const row1 = rows.find((r) => r.issue === 1);
    // The working terminal (vps/t9) owns the row — LAST-wins (round-1's old
    // behavior) would report vps/t1's idle status.
    expect(row1).toEqual({
      issue: 1,
      agent: "imp-1",
      status: "working",
      terminal: "vps/t9",
      turn: 3,
      worktree: null,
      branch: null,
      pr: null,
      labels: null,
      terminals: [
        { name: "imp-1", address: "vps/t9", state: "live", status: "working", turn: 3, labels: null },
        { name: "imp-1", address: "vps/t1", state: "live", status: "idle", turn: 5, labels: null },
        { name: "imp-1", address: "t5", state: "finished", status: "finished(exit 0)", turn: 0, labels: { "herdr.seen": "1" } },
      ],
    });
    expect(rows.find((r) => r.issue === 2)).toMatchObject({ status: "done", terminal: "t2" });
  });

  it("owns the row the same way when hc returns the duplicates in a different ls order", async () => {
    // Round 2 (deterministic ownership): reversed ls order → the same owner.
    const base = JSON.parse(fixture("synthetic-duplicate-names.json")) as {
      terminals: Record<string, unknown>[];
    };
    const scoped = base.terminals.map((t) =>
      t.name === "imp-1" || t.name === "imp-2"
        ? { ...t, cwd: `/repo-issue-${String(t.name).slice(4)}` }
        : t,
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([...scoped].reverse())),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(
        JSON.stringify({ address: "t5", name: "imp-1", state: "finished", turn: 0, exit_code: 0, labels: { "herdr.seen": "1" } }),
      ),
    );
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

    const row1 = rows.find((r) => r.issue === 1);
    expect(row1).toMatchObject({ terminal: "vps/t9", status: "working", turn: 3, labels: null });
    expect(row1?.terminals.map((t) => t.address)).toEqual(["vps/t9", "vps/t1", "t5"]);
  });

  it("notes a terminal whose name and cwd disagree instead of dropping it silently (round 5)", async () => {
    // imp-3 named but sitting in issue-9's worktree: the cwd wins the
    // attribution (pipeline parity) — the imp-3 name is NOT this issue's
    // agent, so it does not join the issue-9 row, but the skip is visible.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        lsOutput([
          { address: "t8", name: "imp-3", cwd: "/repo-issue-9", state: "live", status: "working", turn: 1 },
        ]),
      ),
    );
    givenEmptyRepoSignals();
    const notes: string[] = [];

    const rows = runEpicCheck(REPO_ROOT, { onNote: (message) => notes.push(message) });

    expect(rows).toHaveLength(0);
    expect(notes).toEqual([
      expect.stringMatching(/terminal imp-3 at \/repo-issue-9 name\/cwd disagree — skipped/),
    ]);
  });

  it("never attributes another repo's imp-<n> terminal to this repo's issue (repo-scoped rows)", async () => {
    // Round 2 MAJOR: `hc ls --all` is machine- and project-wide. A sibling
    // repo's imp-7 (cwd /other/repo-issue-7) belongs to THAT repo — it must
    // not claim our issue-9 row; an unreportable cwd cannot be attributed.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        lsOutput([
          { address: "vps/t3", name: "imp-7", cwd: "/other/repo-issue-7", state: "live", status: "working", turn: 2 },
          { address: "t2", name: "imp-9", cwd: "", state: "live", status: "working", turn: 1 },
          { address: "t1", name: "imp-9", cwd: "/repo-issue-9", state: "live", status: "working", turn: 4 },
        ]),
      ),
    );
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      issue: 9,
      agent: "imp-9",
      status: "working",
      terminal: "t1",
      turn: 4,
      terminals: [{ name: "imp-9", address: "t1", state: "live", status: "working", turn: 4, labels: null }],
    });
  });

  it("reads a crashed agent before respawning — a finished primary is never replaced by a live sibling", async () => {
    // ls order: the crashed imp-3 first, a re-spawned live imp-3 second.
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        lsOutput([
          { address: "t4", name: "imp-3", cwd: "/repo-issue-3", state: "finished", exit_code: 1, turn: 2 },
          { address: "vps/t6", name: "imp-3", cwd: "/repo-issue-3", state: "live", status: "working", turn: 0 },
        ]),
      ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(
        JSON.stringify({ address: "t4", name: "imp-3", state: "finished", turn: 2, exit_code: 1, labels: { epic: "1", issue: "3" } }),
      ),
    );
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

    // The live respawn owns the row (rank: working > finished) — the crashed
    // outcome stays visible on the extra, and labels follow the owner (the
    // live owner has none; the finished extra's labels are not leaked on).
    expect(rows).toEqual([
      {
        issue: 3,
        agent: "imp-3",
        status: "working",
        terminal: "vps/t6",
        turn: 0,
        worktree: null,
        branch: null,
        pr: null,
        labels: null,
        terminals: [
          { name: "imp-3", address: "vps/t6", state: "live", status: "working", turn: 0, labels: null },
          { name: "imp-3", address: "t4", state: "finished", status: "finished(exit 1)", turn: 2, labels: { epic: "1", issue: "3" } },
        ],
      },
    ]);
  });

  it("prefers the get's exit code when ls and get disagree (the get is authoritative)", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t3", name: "imp-5", cwd: "/repo-issue-5", state: "finished", exit_code: 1 }])),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(JSON.stringify({ address: "t3", name: "imp-5", state: "finished", turn: 0, exit_code: 0 })),
    );
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

    expect(rows[0]).toMatchObject({ status: "finished(exit 0)" });
  });

  it("calls hc get only for finished terminals (live rows never trigger the N+1 fetch)", async () => {
    // Round 3 (test fidelity): a regression fetching every terminal would
    // blow the amendment's accepted N+1 budget.
    const parsed = JSON.parse(fixture("ls-working.json")) as { terminals: Record<string, unknown>[] };
    parsed.terminals = parsed.terminals.map((t) =>
      t.name === "imp-1" ? { ...t, name: "imp-5", cwd: "/repo-issue-5" } : t,
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(JSON.stringify(parsed)),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(JSON.stringify({ address: "vps/t4", name: "pi", state: "finished", exit_code: 0 })),
    );
    givenEmptyRepoSignals();

    runEpicCheck(REPO_ROOT);

    // Only a finished imp-* terminal may be fetched; none is here, so the
    // suite must observe zero gets.
    expect(harness.calls.filter((c) => c.cmd[0] === "hc" && c.cmd[1] === "get")).toHaveLength(0);
  });

  it("reports finished(exit ?) when the get succeeds without an exit code — never the uncorroborated ls code", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t3", name: "imp-5", cwd: "/repo-issue-5", state: "finished", exit_code: 1 }])),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(JSON.stringify({ address: "t3", name: "imp-5", state: "finished", turn: 0 })),
    );
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

    expect(rows[0]).toMatchObject({ status: "finished(exit ?)" });
  });

  it("falls back to the ls-recorded exit code when the get record is malformed", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t3", name: "imp-5", cwd: "/repo-issue-5", state: "finished", exit_code: 1 }])),
    );
    // A malformed get record throws inside the parser — one bad row must
    // not abort the whole check (the check degrades to the ls fallback).
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () => harness.ok("garbage"));
    givenEmptyRepoSignals();

    const rows = runEpicCheck(REPO_ROOT);

    expect(rows[0]).toMatchObject({
      issue: 5,
      status: "finished(exit 1)",
      terminal: "t3",
      labels: null,
    });
  });

  it("reports a live blocked agent from the captured fixture (imp-1b renamed issue-side)", async () => {
    const parsed = JSON.parse(fixture("ls-blocked.json")) as { terminals: Record<string, unknown>[] };
    parsed.terminals = parsed.terminals.map((t) =>
      t.name === "imp-1b" ? { ...t, name: "imp-12", cwd: "/repo-issue-12" } : t,
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(JSON.stringify(parsed)),
    );
    givenEmptyRepoSignals();

    const rows = await runEpicCheck(REPO_ROOT);

    // Two imp-* terminals in the capture (imp-1 live done, imp-12 formerly
    // imp-1b blocked); the pi-* noise is ignored by the name regex. imp-1 kept
    // its captured cwd (/home/ben/projects/markky) — foreign, so unattributed.
    expect(rows.map((r) => r.issue)).toEqual([12]);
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
      terminals: [{ name: "imp-12", address: "vps/t8", state: "live", status: "blocked", turn: 0, labels: null }],
    });

  });

  it("tolerates a live agent with no status at all (plain program before pi reports)", async () => {
    const parsed = JSON.parse(fixture("synthetic-no-status.json")) as {
      terminals: (Record<string, unknown> & { name?: string })[];
    };
    parsed.terminals[0].name = "imp-8";
    parsed.terminals[0].cwd = "/repo-issue-8";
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
        terminals: [],
      },
    ]);
  });

  it("sorts rows by issue ascending across all three sources", async () => {
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(lsOutput([{ address: "t7", name: "imp-7", cwd: "/repo-issue-7", state: "live", status: "working", turn: 1 }])),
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
        terminals: [{ name: "imp-4", address: "vps/t7", state: "live", status: "working", turn: 0, labels: null }],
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
        terminals: [{ name: "imp-9", address: "t3", state: "live", status: "blocked", turn: 1, labels: null }],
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
    // m1 (adversarial pre-review): the turn rides only in-progress states —
    // a done agent prints [done], not [done turn 1].
    expect(
      formatCheckRow({
        issue: 1,
        agent: "imp-1",
        status: "done",
        terminal: "t9",
        turn: 1,
        ...base,
        terminals: [{ name: "imp-1", address: "t9", state: "live", status: "done", turn: 1, labels: null }],
      }),
    ).toBe("#1: agent imp-1 [done] (terminal t9)");
    expect(
      formatCheckRow({
        issue: 2,
        agent: "imp-2",
        status: "finished(exit 1)",
        terminal: "t5",
        turn: 2,
        ...base,
        terminals: [{ name: "imp-2", address: "t5", state: "finished", status: "finished(exit 1)", turn: 2, labels: null }],
      }),
    ).toBe("#2: agent imp-2 [finished exit 1] (terminal t5)");
    expect(
      formatCheckRow({
        issue: 3,
        agent: "imp-3",
        status: null,
        terminal: "t5",
        turn: null,
        ...base,
        terminals: [{ name: "imp-3", address: "t5", state: "live", status: null, turn: null, labels: null }],
      }),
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
        terminals: [{ name: "imp-4", address: "vps/t4", state: "finished", status: "finished(exit 0)", turn: 1, labels: { epic: "1", issue: "4" } }],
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
        terminals: [],
      }),
    ).toBe("#5: (stale)");
  });

  it("lists duplicate-terminal addresses beyond the primary (m1 visibility)", () => {
    expect(
      formatCheckRow({
        issue: 7,
        agent: "imp-7",
        status: "working",
        terminal: "vps/t9",
        turn: 3,
        worktree: null,
        branch: null,
        pr: null,
        labels: null,
        terminals: [
          { name: "imp-7", address: "vps/t9", state: "live", status: "working", turn: 3, labels: null },
          { name: "imp-7", address: "vps/t1", state: "live", status: "idle", turn: 5, labels: null },
          { name: "imp-7", address: "t5", state: "finished", status: "finished(exit 1)", turn: 0, labels: null },
        ],
      }),
    ).toBe(
      "#7: agent imp-7 [working turn 3] (terminal vps/t9) also vps/t1 [idle], t5 [finished exit 1]",
    );
  });
});
