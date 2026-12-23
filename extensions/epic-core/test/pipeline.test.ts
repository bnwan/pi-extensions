import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runEpicPipeline } from "../src/pipeline";

/**
 * runEpicPipeline tests — the harness block is the same mock-harness approach
 * as test/teardown.test.ts around shell.ts. The deterministic pipeline
 * (report + plan-comment protocol per Decision 9) is compared against an
 * exact expected report: the same text epic-next's pipeline produces for the
 * same inputs, because report.ts / comment.ts are verbatim copies (Decision 9)
 * and only the state inputs changed to core.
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

import { readFileSync } from "node:fs";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

const REPO_ROOT = "/repo";
const REMOTE_URL = "git@github.com:owner/repo.git";
const SYNCED_AT = "2026-12-24T00:00:00.000Z";

/**
 * The e2e scenario: epic #1 with five children — #2 in flight (PR + worktree
 * + its imp-2 terminal), #3 blocked by #2, #4 ready, #7 in flight via its
 * core terminal only (fixture imp-1 renamed issue-side), #8 in flight via a
 * non-imp terminal's worktree path (the cwd fallback).
 */
function givenEpicRepo(): void {
// Round 4 (mock fidelity): distinguish the rev-parse subcommands — the
  // common dir comes back as the RELATIVE form (".git"), so mainRepoRoot's
  // resolution is genuinely exercised.
  harness.respond(
    (cmd) => cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "--git-common-dir",
    () => harness.ok(".git"),
  );
  harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "rev-parse", () => harness.ok(REPO_ROOT));
  harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "config" && cmd[2] === "--get", () =>
    harness.ok(REMOTE_URL),
  );
  harness.respond((cmd) => cmd[0] === "git" && cmd[1] === "worktree" && cmd[2] === "list", () =>
    harness.ok(
      `worktree /repo\nHEAD abcdef0\n\nworktree /repo-issue-2\nHEAD abcdef1\nbranch refs/heads/repo/issue-2\n`,
    ),
  );
  harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list", () =>
    harness.ok(`[{"number":12,"headRefName":"repo/issue-2","title":"feat: slice two","assignees":[]}]`),
  );
  harness.respond((cmd) => cmd[0] === "gh" && cmd[1] === "issue" && cmd[2] === "list", () =>
    harness.ok(
      JSON.stringify([
        { number: 1, title: "Epic: the runbook", body: "Umbrella: nothing", state: "OPEN", labels: [{ name: "epic" }], assignees: [] },
        { number: 2, title: "Slice two", body: "Parent: #1\n\nFiles: `src/a.ts`", state: "OPEN", labels: [], assignees: [] },
        { number: 3, title: "Slice three", body: "Parent: #1\n\nBlocked by: #2\n\nFiles: `src/b.ts`", state: "OPEN", labels: [], assignees: [] },
        { number: 4, title: "Slice four", body: "Parent: #1\n\nFiles: `src/c.ts`", state: "OPEN", labels: [], assignees: [] },
        { number: 7, title: "Slice seven", body: "Parent: #1\n\nFiles: `src/e.ts`", state: "OPEN", labels: [], assignees: [] },
        { number: 8, title: "Slice eight", body: "Parent: #1\n\nFiles: `src/f.ts`", state: "OPEN", labels: [], assignees: [] },
      ]),
    ),
  );
  harness.respond(
    (cmd) => cmd[0] === "gh" && cmd[1] === "api" && String(cmd[2]).includes(`issues/1/timeline`),
    () => harness.ok("2\n3\n4\n7\n8\n"),
  );
}

/** NDJSON line(s) for `gh api …/issues/1/comments` (one JSON object per line). */
function givenComments(ndjson: string): void {
  harness.respond(
    (cmd) => cmd[0] === "gh" && cmd[1] === "api" && String(cmd[2]).includes(`issues/1/comments`),
    () => harness.ok(ndjson),
  );
}

/** The fixture hc ls --all with the working imp-1 renamed to a synthetic issue. */
function fixtureLs(): string {
  const parsed = JSON.parse(fixture("ls-working.json")) as { terminals: Record<string, unknown>[] };
  parsed.terminals = parsed.terminals.map((t) =>
    // The agent terminal sits IN this repo's issue worktree (spawn always
    // runs the agent there); the fixture's /home/ben cwd is foreign and
    // would be repo-scoped away.
    t.name === "imp-1"
      ? { ...t, name: "imp-7", cwd: "/repo-issue-7" }
      : t,
  );
  parsed.terminals.push({ address: "t2", name: "pi-recovery", cwd: "/repo-issue-8", state: "live", status: "done", turn: 0, agent: "pi" });
  return JSON.stringify(parsed);
}

const savedHcScope = process.env.HC_SCOPE;

beforeEach(() => {
  harness.reset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(SYNCED_AT));
});

afterEach(() => {
  vi.useRealTimers();
  if (savedHcScope === undefined) {
    delete process.env.HC_SCOPE;
  } else {
    process.env.HC_SCOPE = savedHcScope;
  }
});

describe("runEpicPipeline — core state inputs", () => {
  it("detects in-flight issues from a fixture hc ls --all and produces the epic-next report shape verbatim (dry run)", () => {
    // Inside a core: the pipeline checks agent states from hc ls.
    process.env.HC_SCOPE = "test-core";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(fixtureLs()),
    );
    givenEpicRepo();
    givenComments("");

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT, dryRun: true });

    expect(result.notes).toEqual([]);
    // In-flight: PR first for #2 (precedence), the imp-7 terminal for #7, and
    // the cwd fallback mapping pi-recovery's worktree path to #8.
    expect(result.picks.inFlight).toEqual([
      { number: 2, reason: "open PR #12 (repo/issue-2)" },
      { number: 7, reason: "core agent imp-7 (working)" },
      { number: 8, reason: "core agent pi-recovery (done)" },
    ]);
    expect(result.picks.picks.map((p) => p.number)).toEqual([4]);

    // The exact report text — the contract epic-next's report builder emits
    // for the same inputs (Decision 9: verbatim wording, epic-core title).
    expect(result.report).toBe(
      [
        `EPIC #1 — epic-core (synced ${SYNCED_AT}, owner/repo)`,
        "IN_FLIGHT: #2 (open PR #12 (repo/issue-2)), #7 (core agent imp-7 (working)), #8 (core agent pi-recovery (done))",
        "BLOCKED:   #3 (waits #2)",
        "READY:     #4",
        "NEXT UP (parallel-safe, cap=2): #4 Slice four",
        "PLAN COMMENT: not updated (dry run)",
      ].join("\n"),
    );
    expect(result.commentUpdated).toBe(false);
    expect(result.commentCreated).toBe(false);
  });

  it("notes that core is unreachable outside a core terminal and still syncs worktree + PR in-flight", () => {
    delete process.env.HC_SCOPE;
    givenEpicRepo();
    givenComments("");

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT, dryRun: true });

    expect(result.notes).toEqual([
      "core not reachable (HC_SCOPE unset or `hc` missing) — agent states not checked",
    ]);
    // Worktree + PR in-flight survive (the note is about AGENT states only);
    // the imp-7 / pi-recovery terminals are invisible without a core, so #7
    // and #8 become ready — #7 and #8 have disjoint files with #4 but cap 2
    // limits the picks to two.
    expect(result.picks.inFlight).toEqual([{ number: 2, reason: "open PR #12 (repo/issue-2)" }]);
    expect(result.picks.picks.map((p) => p.number)).toEqual([4, 7]);
    expect(result.picks.ready.map((r) => r.number)).toEqual([4, 7, 8]);
    expect(result.report).toContain(
      "NOTE: core not reachable (HC_SCOPE unset or `hc` missing) — agent states not checked",
    );
    // No hc invocation at all outside a core (the env check short-circuits).
    expect(harness.calls.some((c) => c.cmd[0] === "hc")).toBe(false);
  });

  it("notes a terminal whose name and cwd disagree (same visibility as runEpicCheck)", () => {
    process.env.HC_SCOPE = "test-core";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        JSON.stringify({
          hidden_finished: 0,
          machines: [],
          terminals: [
            { address: "t8", name: "imp-3", cwd: "/repo-issue-9", state: "live", status: "working", turn: 1 },
          ],
        }),
      ),
    );
    givenEpicRepo();
    givenComments("");

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT, dryRun: true });

    expect(result.picks.inFlight).toEqual([{ number: 2, reason: "open PR #12 (repo/issue-2)" }]);
    expect(result.notes).toEqual([
      expect.stringMatching(/terminal imp-3 at \/repo-issue-9 name\/cwd disagree — skipped/),
    ]);
  });

  it("attributes in-flight issues to the most-SIGNIFICANT terminal, regardless of ls order (check parity)", () => {
    // Round 6: epic_check reports the live respawn ([working]); the picks
    // report must not read the crashed one while a live one works — the same
    // bySignificance order as runEpicCheck decides the reason.
    process.env.HC_SCOPE = "test-core";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      // ls order: the CRASHED imp-4 first, the live respawn second.
      harness.ok(
        JSON.stringify({
          hidden_finished: 0,
          machines: [],
          terminals: [
            { address: "t4", name: "imp-4", cwd: "/repo-issue-4", state: "finished", exit_code: 1, turn: 2 },
            { address: "vps/t6", name: "imp-4", cwd: "/repo-issue-4", state: "live", status: "working", turn: 0 },
          ],
        }),
      ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(JSON.stringify({ address: "t4", name: "imp-4", state: "finished", turn: 2, exit_code: 1 })),
    );
    givenEpicRepo();
    givenComments("");

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT, dryRun: true });

    expect(result.picks.inFlight).toEqual([
      { number: 2, reason: "open PR #12 (repo/issue-2)" },
      { number: 4, reason: "core agent imp-4 (working)" },
    ]);
  });

  it("says what a finished agent's outcome is in the in-flight reason (round 3: never read as idle)", () => {
    // Round 3 minor: `core agent imp-4 (unknown)` hid a crashed agent behind
    // an uninformative status — the report the orchestrator acts on must
    // carry the exit outcome, same as the check row does.
    process.env.HC_SCOPE = "test-core";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        JSON.stringify({
          hidden_finished: 0,
          machines: [],
          terminals: [
            { address: "t7", name: "imp-4", cwd: "/repo-issue-4", state: "finished", exit_code: 1, turn: 2 },
          ],
        }),
      ),
    );
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "get", () =>
      harness.ok(JSON.stringify({ address: "t7", name: "imp-4", state: "finished", turn: 2, exit_code: 1 })),
    );
    givenEpicRepo();
    givenComments("");

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT, dryRun: true });

    expect(result.picks.inFlight).toEqual([
      { number: 2, reason: "open PR #12 (repo/issue-2)" },
      { number: 4, reason: "core agent imp-4 (finished exit 1)" },
    ]);
  });

  it("never lets another repo's imp-<n> terminal mark this epic's issue in-flight (repo-scoped attribution)", () => {
    // Round 2 MAJOR: `hc ls --all` spans machines AND projects. A sibling
    // repo's imp-4 (cwd /other/repo-issue-4) must not suppress OUR #4 pick;
    // the same rule covers the cwd fallback (issueFromWorktreePath) so a
    // foreign terminal can never create in-flight state here.
    process.env.HC_SCOPE = "test-core";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(
        JSON.stringify({
          hidden_finished: 0,
          machines: [],
          terminals: [
            { address: "vps/t3", name: "imp-4", cwd: "/other/repo-issue-4", state: "live", status: "working", turn: 2, agent: "pi" },
            { address: "t1", name: "pi-recovery", cwd: "/other/repo-issue-8", state: "live", status: "done", turn: 0, agent: "pi" },
          ],
        }),
      ),
    );
    givenEpicRepo();
    givenComments("");

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT, dryRun: true });

    // Only the PR-driven #2 is in-flight; #4 and #8 are pickable (cap 2 →
    // two picks: #4, #7 — #7 ready via fixture ls? no — imp-7 is invisible
    // here, so #7 ready via... #7 IS ready: files src/e.ts, no overlap with #4).
    expect(result.picks.inFlight).toEqual([{ number: 2, reason: "open PR #12 (repo/issue-2)" }]);
    expect(result.picks.ready.map((r) => r.number)).toEqual([4, 7, 8]);
    expect(result.picks.picks.map((p) => p.number)).toEqual([4, 7]);
  });

  it("degrades the agent source when hc ls fails inside a core — the honest note, sync still runs", () => {
    // M2 (adversarial pre-review): epic-next's herdrAgentList soft-failed; the
    // port must reach the same degraded path (note + empty terminals), not
    // abort the coordinator run (the living-plan comment still gets patched).
    // Round 2: the catch path reports the REAL failure (hc was reachable —
    // `hc ls` itself is what failed), not "core not reachable".
    process.env.HC_SCOPE = "test-core";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.fail("core daemon unreachable"),
    );
    givenEpicRepo();
    givenComments("");

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT, dryRun: true });

    expect(result.notes).toEqual([
      "core terminals could not be read — agent states not checked (Command failed: hc ls --all --json\ncore daemon unreachable)",
    ]);
    expect(result.picks.inFlight).toEqual([{ number: 2, reason: "open PR #12 (repo/issue-2)" }]);
    expect(result.picks.picks.map((p) => p.number)).toEqual([4, 7]);
    // cap 2 is unaffected; #7 and #8 are ready (agent states invisible).
    expect(result.picks.ready.map((r) => r.number)).toEqual([4, 7, 8]);
    expect(result.report).toContain(
      "NOTE: core terminals could not be read — agent states not checked",
    );
  });

  it("patches the epic's plan comment in place, preserving the stable reference", () => {
    process.env.HC_SCOPE = "test-core";
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
    harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "ls" && cmd[2] === "--all", () =>
      harness.ok(fixtureLs()),
    );
    givenEpicRepo();
    // An existing plan comment with a valid status region + Synced signature.
    // gh emits NDJSON — one object per line, body escaped by JSON.stringify.
    const planComment = [
      "## epic-core execution plan (stable reference)",
      "",
      "### Blocked chains",
      "- #3 waits on #2",
      "",
      "Recomputed from live state on every epic-core run — do not hand-edit.",
      "<!-- epic-next:status -->",
      "**Synced:** 2026-12-01T00:00:00.000Z · **NEXT UP:** NONE (parallel-safe)",
      "<!-- /epic-next:status -->",
    ].join("\n");
    givenComments(`${JSON.stringify({ id: 99, body: planComment })}\n`);
    let patched = "";
    harness.respond((cmd) => cmd.includes("-X") && cmd.includes("PATCH"), (cmd) => {
      patched = String(cmd.find((c) => c.startsWith("body=")) ?? "").slice("body=".length);
      return harness.ok("patched");
    });

    const result = runEpicPipeline({ epic: 1, cwd: REPO_ROOT });

    expect(result.commentUpdated).toBe(true);
    expect(result.commentCreated).toBe(false);
    expect(result.report).toContain("PLAN COMMENT: updated (NEXT UP: #4, was (none))");

    const commentId = harness.calls.find((c) => c.cmd.includes("PATCH"))?.cmd.find((c) =>
      String(c).includes("issues/comments/"),
    );
    expect(commentId).toContain("issues/comments/99");
    // The stable reference is preserved verbatim; only the status region
    // inside the markers is refreshed (the shared cross-machine protocol —
    // Decision 9 keeps the epic-next markers verbatim).
    expect(patched).toContain("## epic-core execution plan (stable reference)");
    expect(patched).toContain("Recomputed from live state on every epic-core run — do not hand-edit.");
    expect(patched).toContain(
      "<!-- epic-next:status -->\n**Synced:** 2026-12-24T00:00:00.000Z · **NEXT UP:** #4 (parallel-safe) · **In-flight:** #2 (open PR #12 (repo/issue-2)), #7 (core agent imp-7 (working)), #8 (core agent pi-recovery (done)) · **Blocked:** #3→#2\n<!-- /epic-next:status -->",
    );
    expect(patched.startsWith("## epic-core execution plan (stable reference)\n\n### Blocked chains")).toBe(true);
  });
});
