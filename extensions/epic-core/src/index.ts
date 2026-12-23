import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { runEpicCheck, teardownIssue } from "./check";
import { coreLs, isCoreEnv } from "./core";
import { runEpicPipeline } from "./pipeline";
import { resolveProjectDir } from "./projectDir";
import { spawnPick } from "./spawn";
import type { CheckRow } from "./types";

/**
 * The epic-core extension surface (issues #2–#4): the four epic tools on
 * herdr-core — epic_next_picks + epic_check (this slice, #4), epic_spawn +
 * epic_teardown (#3) — plus the /epic-core-status (#2) and /epic-check (#4)
 * commands. Same tool names and picks contract as epic-next (Decision 2/
 * Decision 9): the orchestrator flow is unchanged when the VPS pi loads
 * epic-core instead of epic-next.
 */

/** Re-sync an epic's live state and compute the parallel-safe picks (skill steps 1–5 + 7). */
const PICKS_DESCRIPTION = [
  "Re-sync an epic's live state (open PRs, git worktrees, core terminal agents, assignees), discover its open",
  "children via timeline cross-references and Umbrella/Parent links, extract files + blocked-by from issue bodies,",
  "compute the parallel-safe NEXT UP picks (hard refuse on file overlap, skip in-flight/blocked), and patch the",
  "epic's living-plan status comment. Returns the full report. Runs gh/git/hc — takes a few seconds.",
].join(" ");

/** The bracket text for a resolved status: `finished(exit N)` renders as `finished exit N`. */
function statusBracket(status: string | null): string {
  const finished = status?.match(/^finished\(exit (.*)\)$/);
  return finished ? `finished exit ${finished[1]}` : (status ?? "unknown");
}

/**
 * One check row, formatted (skill "Monitoring"). While the agent is in
 * progress the bracket carries its turn — `[working turn 3]`, `[blocked turn
 * 1]` (a done agent prints `[done]`); a finished terminal prints the explicit
 * exit outcome — `[finished exit 1]` — so a crashed agent is never read as
 * idle; a statusless live agent shows `[unknown]`. The core terminal's
 * address (not a pane id) rides along, surfaced labels print beside the agent
 * when `hc` reports any, and duplicate terminals beyond the row owner are
 * listed with their resolved states.
 */
export function formatCheckRow(row: CheckRow): string {
  const parts = [`#${row.issue}:`];
  if (row.agent) {
    const inProgress = row.status === "working" || row.status === "blocked";
    const bracket =
      inProgress && row.status !== null && row.turn !== null
        ? `${row.status} turn ${row.turn}`
        : statusBracket(row.status);
    parts.push(`agent ${row.agent} [${bracket}] (terminal ${row.terminal ?? "?"})`);
    if (row.labels !== null && Object.keys(row.labels).length > 0) {
      const labels = Object.entries(row.labels)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ");
      parts.push(`labels ${labels}`);
    }
  }
  const extras = row.terminals.slice(1);
  if (extras.length > 0) {
    // Round 2: extras carry their turn — a live extra at turn 5 must not read
    // as an agent that never advanced. Round 3: a finished extra's labels
    // print beside it (they are fetched anyway, never discarded).
    const bracket = (terminal: (typeof extras)[number]): string =>
      terminal.state === "live" && (terminal.status === "working" || terminal.status === "blocked") && terminal.turn !== null
        ? `${terminal.status} turn ${terminal.turn}`
        : statusBracket(terminal.status);
    parts.push(
      `also ${extras
        .map((terminal) => {
          const labels =
            terminal.labels !== null && Object.keys(terminal.labels).length > 0
              ? ` ${Object.entries(terminal.labels).map(([k, v]) => `${k}=${v}`).join(" ")}`
              : "";
          return `${terminal.address} [${bracket(terminal)}]${labels}`;
        })
        .join(", ")}`,
    );
  }
  if (row.worktree) {
    parts.push(`worktree ${row.branch ?? row.worktree}`);
  }
  if (row.pr) {
    parts.push(`open PR #${row.pr}`);
  }
  if (!row.agent && !row.worktree && !row.pr) {
    parts.push("(stale)");
  }
  return parts.join(" ");
}

/** Shared optional parameter: run the tool against another repo than the session cwd. */
const PROJECT_DIR_PARAM = Type.String({
  description:
    "Path to the project root — the repo whose epic is being coordinated. " +
    "Defaults to the session's working directory; pass it when the session was " +
    "started outside the repo (e.g. when pi runs in a core terminal elsewhere).",
});

/** Shared optional parameter: target another machine's core for the agent. */
const MACHINE_PARAM = Type.String({
  description:
    "Target core machine for the agent terminal (hc run --on <machine>) — core-to-core: " +
    "only run accepts --on; every later lifecycle call addresses the terminal by the " +
    "machine-prefixed address it returns. Default: the local core (Decision 7 as amended).",
});

export default function epicCoreApplication(pi: ExtensionAPI) {
  pi.registerCommand("epic-core-status", {
    description: "Show herdr-core (hc) status: env detection + live terminal count",
    handler: async (_args, ctx) => {
      const lines: string[] = [];
      if (!isCoreEnv()) {
        // Decision 7 as amended: HC_SCOPE must be present — a session outside
        // a core terminal is refused, never silently driven against a remote core.
        lines.push("core env: no — HC_SCOPE unset or hc missing; not driving a core.");
      } else {
        lines.push("core env: yes (HC_SCOPE set, hc responds)");
        try {
          const terminals = coreLs();
          const live = terminals.filter((t) => t.state === "live").length;
          lines.push(`terminals: ${live} live, ${terminals.length} total (--all)`);
        } catch (error) {
          lines.push(`terminals: read failed — ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // ── epic_next_picks — the deterministic coordinator run (skill steps 1–5 + 7) ──
  pi.registerTool({
    name: "epic_next_picks",
    label: "Epic next picks",
    description: PICKS_DESCRIPTION,
    promptSnippet: "Re-sync epic state and compute the parallel-safe next issues to spawn",
    promptGuidelines: [
      "Use epic_next_picks at the start of every epic-core run instead of running gh/git/hc commands manually.",
      "When an issue body describes files or ordering in prose that the extraction missed, re-run epic_next_picks with extra_files or extra_blocked_by overrides.",
      "Treat picks flagged high-risk as --gate spawns (the agent stops before PR creation); picks with no files detected need scope verification before spawning.",
    ],
    parameters: Type.Object({
      epic_number: Type.Number({ description: "Epic issue number, e.g. 823" }),
      cap: Type.Optional(
        Type.Number({ description: "Max concurrent core terminal agents (default 2). Raise only when the user asks." }),
      ),
      extra_files: Type.Optional(
        Type.Array(
          Type.Object({
            issue: Type.Number({ description: "Issue number" }),
            files: Type.Array(Type.String({ description: "Repo path the body mentions" })),
          }),
          { description: "Files the extraction missed, from reading issue bodies" },
        ),
      ),
      extra_blocked_by: Type.Optional(
        Type.Array(
          Type.Object({
            issue: Type.Number({ description: "Issue number" }),
            blocked_by: Type.Array(Type.Number({ description: "Blocking issue number" })),
          }),
          { description: "Blocked-by references the extraction missed" },
        ),
      ),
      exclude_issues: Type.Optional(
        Type.Array(Type.Number(), { description: "Issue numbers to exclude as candidates" }),
      ),
      dry_run: Type.Optional(
        Type.Boolean({ description: "Compute the report without patching the plan comment" }),
      ),
      project_dir: Type.Optional(PROJECT_DIR_PARAM),
    }),
    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      onUpdate?.({
        content: [{ type: "text", text: `Syncing epic #${params.epic_number} live state…` }],
        details: {},
      });
      const result = runEpicPipeline({
        epic: params.epic_number,
        cwd: resolveProjectDir(params, ctx.cwd),
        cap: params.cap,
        extraFiles: params.extra_files,
        extraBlockedBy: params.extra_blocked_by?.map((e) => ({ issue: e.issue, blockedBy: e.blocked_by })),
        excludeIssues: params.exclude_issues,
        dryRun: params.dry_run,
      });
      return {
        content: [{ type: "text", text: result.report }],
        details: { result },
      };
    },
  });

  // ── epic_check — live status of in-flight epic work (skill "Monitoring") ──
  pi.registerTool({
    name: "epic_check",
    label: "Epic check",
    description:
      "Live status of in-flight epic work: every issue with a core terminal agent, git worktree, or open PR, " +
      "with the agent's current state (working/blocked/done/finished exit <code>) and open PR numbers. " +
      "Read-only; safe to call any time.",
    promptSnippet: "Poll live state of in-flight epic agents, worktrees, and PRs",
    promptGuidelines: [
      "Use epic_check when the user asks to check epic progress or on any epic-core re-invocation before handling completions.",
      "For a done/finished agent, read its recent output via `hc read <terminal-address> --lines 120` in bash for its result summary (the row's terminal field has the address; addresses by name fail).",
    ],
    parameters: Type.Object({
      project_dir: Type.Optional(PROJECT_DIR_PARAM),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const noteLines: string[] = [];
      const rows = runEpicCheck(resolveProjectDir(params, ctx.cwd), {
        onNote: (message) => noteLines.push(message),
      });
      const lines = [...noteLines, ...checkReportLines(rows)];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { rows },
      };
    },
  });

  // ── /epic-check — interactive status without an LLM round-trip ──
  pi.registerCommand("epic-check", {
    description: "Show live status of in-flight epic agents, worktrees, and PRs on herdr-core",
    handler: async (args, ctx) => {
      const noteLines: string[] = [];
      const rows = runEpicCheck(resolveProjectDir({ project_dir: args }, ctx.cwd), {
        onNote: (message) => noteLines.push(message),
      });
      const text = [...noteLines, ...checkReportLines(rows)].join("\n");
      ctx.ui.notify(text, "info");
    },
  });

  // ── epic_spawn — spawn one pick as a pi agent in a core terminal (skill step 6) ──
  pi.registerTool({
    name: "epic_spawn",
    label: "Epic spawn",
    description:
      "Spawn one issue as a visible pi agent in its own worktree + herdr-core terminal: git worktree add, " +
      "then `hc run --bg --name imp-<n> --cwd <worktree> -- pi --approve` and the implementer prompt pasted via " +
      "`hc send`. Refuses when the issue already has a worktree/branch, and rolls the worktree, branch and " +
      "terminal back when any step fails (except while the agent terminal is still live — its worktree/branch " +
      "are kept so live work is never deleted). Requires running inside a herdr core terminal (HC_SCOPE set).",
    promptSnippet: "Spawn an issue as a pi agent in a herdr-core terminal",
    promptGuidelines: [
      "Use epic_spawn for each confirmed NEXT UP pick after epic_next_picks — it creates the worktree and the agent terminal in one call.",
      "Pass gate=true for high-risk picks (the agent stops before PR creation); pass epic=<epic number> to label the agent epic=<e> issue=<n>; dry_run=true prints the exact calls and creates nothing.",
    ],
    parameters: Type.Object({
      issue_number: Type.Number({ description: "Issue number to spawn" }),
      gate: Type.Optional(
        Type.Boolean({
          description: "High-risk pick: the agent stops before PR creation for a manual pre-PR review (default false)",
        }),
      ),
      epic: Type.Optional(
        Type.Number({
          description: "Epic issue number to label the agent with (epic=<e>, issue=<n>). Optional — labels are opportunistic (CALL-3).",
        }),
      ),
      machine: Type.Optional(MACHINE_PARAM),
      dry_run: Type.Optional(
        Type.Boolean({ description: "Print the exact hc/git calls and perform no mutation (Decision 8)" }),
      ),
      base_branch: Type.Optional(
        Type.String({ description: "Base branch for the issue worktree (default main)" }),
      ),
      project_dir: Type.Optional(PROJECT_DIR_PARAM),
    }),
    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      const record = await spawnPick({
        issue: params.issue_number,
        cwd: resolveProjectDir(params, ctx.cwd),
        gate: params.gate,
        epic: params.epic,
        machine: params.machine,
        dryRun: params.dry_run,
        baseBranch: params.base_branch,
        notify: (message) => onUpdate?.({ content: [{ type: "text", text: message }], details: {} }),
      });
      pi.appendEntry("epic-next:spawn", { ...record, dryRun: params.dry_run === true });
      const lines = params.dry_run === true
        ? [
            `DRY RUN for #${record.issue} — no worktree or terminal was created.`,
            `  worktree would be: ${record.worktree}`,
            `  branch would be:   ${record.branch}`,
            "The exact hc/git calls were printed as progress updates above.",
          ]
        : [
            `Spawned #${record.issue} as ${record.agent}:`,
            `  worktree: ${record.worktree}`,
            `  branch:   ${record.branch}`,
            `  terminal: ${record.terminal ?? "(unresolved)"}`,
            `  gate:     ${record.gate}`,
            "The agent follows /skill:implementer end-to-end and will report back in its terminal.",
          ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { record, dryRun: params.dry_run === true },
      };
    },
  });

  // ── epic_teardown — post-merge cleanup on core (skill step 8 §4) ──
  pi.registerTool({
    name: "epic_teardown",
    label: "Epic teardown",
    description:
      "Tear a MERGED issue down: stop its imp-<n> core terminal (kill → poll to finished → remove; only the " +
      "terminal whose cwd is the issue worktree), remove the issue worktree, delete the local branch (only when " +
      "a MERGED PR exists for it), and prune. Use only after the issue's PR is merged — the merge itself is " +
      "merge_and_cleanup's / the orchestrator's job. Requires running inside a herdr core terminal (HC_SCOPE set).",
    promptSnippet: "Tear down a merged issue's agent terminal, worktree, and branch",
    promptGuidelines: [
      "Use epic_teardown after the issue's PR is merged and the user asked for cleanup or the next pick should take the freed slot.",
    ],
    parameters: Type.Object({
      issue_number: Type.Number({ description: "Merged issue number to tear down" }),
      machine: Type.Optional(MACHINE_PARAM),
      project_dir: Type.Optional(PROJECT_DIR_PARAM),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await teardownIssue(params.issue_number, resolveProjectDir(params, ctx.cwd), {
        machine: params.machine,
      });
      pi.appendEntry("epic-next:teardown", { issue: params.issue_number, ...result });
      const lines = [
        `Tore down #${params.issue_number}:`,
        result.stoppedTerminal === null
          ? `  stopped terminal: (none)`
          : result.terminalStillLive
            ? `  attempted stop: ${result.stoppedTerminal} (STILL RUNNING — see notes)`
            : `  stopped terminal: ${result.stoppedTerminal}`,
        `  removed worktree: ${result.removedWorktree ?? "(none)"}`,
        `  deleted branch:  ${result.deletedBranch ?? "(none)"}`,
      ];
      for (const note of result.notes) {
        lines.push(`  note: ${note}`);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { result },
      };
    },
  });
}

/** The check tool text: notes first (un-reportable agent states) go before the rows. */
function checkReportLines(rows: CheckRow[]): string[] {
  return rows.length === 0
    ? ["No in-flight epic work found (no imp-* terminals, issue worktrees, or open issue PRs)."]
    : rows.map(formatCheckRow);
}
