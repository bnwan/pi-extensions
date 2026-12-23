import { AGENT_PREFIX } from "./constants";
import { coreFind, coreGet, coreLs, isCoreEnv, stopTerminal, terminalOutcome, type CoreTerminal } from "./core";
import {
  buildIssueBranch,
  buildIssueWorktreePath,
  issueFromBranch,
  issueFromTerminalCwd,
  cwdIsWorktree,
  mainRepoRoot,
  parseGitWorktreeList,
  parseOwnerRepo,
  repoNameFromRoot,
} from "./git";
import { findMergedPR, listOpenPRs } from "./github";
import { shell, shellOrThrow } from "./shell";
import type { CheckRow } from "./types";

/** Row-owner significance (working > blocked > live-other > finished). */
function terminalRank(state: "live" | "finished", status: string | null): number {
  return state === "finished" ? 0 : status === "working" ? 3 : status === "blocked" ? 2 : 1;
}

/**
 * Deterministic terminal order, independent of `hc`'s ls order: significance
 * first, then the most-advanced turn, then the address (byte comparison —
 * localeCompare drifts across ICU locales, and this order must be stable
 * across the Mac and the VPS like every other cross-machine artifact).
 * Exported for pipeline.ts — the picks report's in-flight reasons must name
 * the SAME terminal epic_check reports (check parity, round 6).
 */
export function bySignificance(
  a: { state: "live" | "finished"; status: string | null; turn: number | null; address: string },
  b: { state: "live" | "finished"; status: string | null; turn: number | null; address: string },
): number {
  return (
    terminalRank(b.state, b.status) - terminalRank(a.state, a.status) ||
    (b.turn ?? -1) - (a.turn ?? -1) ||
    (a.address < b.address ? -1 : a.address > b.address ? 1 : 0)
  );
}

/**
 * Live status of in-flight epic work (skill "Monitoring" on core): every
 * issue with a signal — an `imp-<n>` terminal on the core, a git worktree, or
 * an open PR — with the agent's state at the time of the call.
 *
 * Same three sources and Map merge as epic-next's `runEpicCheck`; the rows
 * carry the core terminal's `turn` and its address (`terminal`, addressed —
 * never named — per Decision 7 as amended).
 *
 * Terminal attribution is REPO-SCOPED: `hc ls --all` spans every machine and
 * every project, so a terminal only maps to an issue when its cwd IS this
 * repo's issue worktree (the `herdrAgentList` analog — epic-next's agent list
 * was session-scoped — was never cross-project). One row per issue; the
 * owning terminal is the most-significant one among the issue's terminals
 * (working > blocked > live-other > finished, then turn desc, then address
 * asc — deterministic regardless of `hc`'s ls order), the rest surface their
 * own resolved state in `terminals` so a finished exit outcome is never
 * replaced by a live sibling's status and labels never leak across terminals.
 *
 * Outside a core — or when `hc ls --all` fails inside one — the terminal
 * source is empty and an on-note says the agent states are unreported (the
 * `herdrAgentList` soft-fail analog; worktree/PR rows still surface, and the
 * adapter's loudness is reserved for the paths that must fail loudly).
 */
export function runEpicCheck(
  cwd: string,
  options?: { onNote?: (message: string) => void },
): CheckRow[] {
  const onNote = options?.onNote ?? (() => {});
  let terminals: CoreTerminal[] = [];
  if (isCoreEnv()) {
    try {
      terminals = coreLs();
    } catch (error) {
      onNote(
        `core terminals could not be read — agent states not checked (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  } else {
    onNote("core not reachable (HC_SCOPE unset or `hc` missing) — agent states not checked");
  }
  const worktrees = parseGitWorktreeList(
    shellOrThrow(["git", "worktree", "list", "--porcelain"], cwd),
  );
  const openPRs = listOpenPRs(cwd);
  // The terminal-attribution gate keys off the MAIN repo's worktree layout:
  // a shared core serves every worktree, so an orchestrator sitting in an
  // issue worktree resolves the same sibling `<repo>-issue-<n>` paths.
  const mainRoot = mainRepoRoot((cmd) => shellOrThrow(cmd, cwd), cwd);
  const repoName = repoNameFromRoot(mainRoot);

  const rows = new Map<number, CheckRow>();
  const touch = (issue: number): CheckRow => {
    let row = rows.get(issue);
    if (!row) {
      row = {
        issue,
        agent: null,
        status: null,
        terminal: null,
        turn: null,
        worktree: null,
        branch: null,
        pr: null,
        labels: null,
        terminals: [],
      };
      rows.set(issue, row);
    }
    return row;
  };

  for (const terminal of terminals) {
    // Repo-scoped attribution (round 2 MAJOR): `hc ls --all` spans machines
    // AND projects. A terminal belongs to this repo when its cwd IS (or is
    // under) this repo's issue worktree — keyed off the main root. The
    // `imp-<n>` name regex (Decision 3) still gates attribution when the
    // name is an epic-spawn agent's; a customized-name terminal in the
    // issue worktree is attributed by cwd (Decision 8's customized-name
    // case) so the orchestrator always gets an address to `hc read`.
    const issue = issueFromTerminalCwd(terminal.cwd, mainRoot, repoName);
    if (issue === null) {
      continue;
    }
    const named = terminal.name?.match(/^imp-(\d+)$/);
    if (named && Number(named[1]) !== issue) {
      // A name/cwd disagreement is visible (round 4: a silently dropped
      // terminal reads as "no in-flight work at all").
      onNote(
        `terminal ${terminal.name ?? terminal.address} at ${terminal.cwd || "(unreportable cwd)"} name/cwd disagree — skipped`,
      );
      continue;
    }
    const row = touch(issue);
    // Resolve this terminal's own state first; extras only ever APPEND.
    // `hc ls --all` is not authoritative about exit outcomes (epic #1
    // amendment; captured ls records may repeat an exit_code) — the
    // per-terminal `hc get` (only for finished terminals; the N+1 cost is
    // accepted at ≤ cap + a handful) wins, the ls-recorded code is only a
    // fallback when the get itself fails, and a get that succeeds without
    // an exit code is an honest `?`. The status distinguishes finished
    // explicitly so a crashed agent is never read as idle (Decision 8).
    const outcome = terminalOutcome(terminal);
    row.terminals.push({
      name: terminal.name,
      address: terminal.address,
      state: terminal.state,
      status: outcome.status,
      turn: terminal.turn,
      labels: outcome.labels,
    });
  }

  // One row owner per issue: the most-significant terminal (working >
  // blocked > live-other > finished, then turn desc, then address asc),
  // deterministic regardless of `hc`'s ls order. `terminals` is sorted the
  // same way, owner first — the owner's resolved status/labels surface on the
  // row, extras never overwrite them and never leak their labels onto it.
  for (const row of rows.values()) {
    if (row.terminals.length === 0) {
      continue;
    }
    row.terminals.sort(bySignificance);
    const owner = row.terminals[0];
    // The owner row IS row.terminals[0] — labels and name are aliases, no
    // second source of truth for the same value (round 4: the maps the
    // round-3 flow kept duplicated what the rows already carry).
    row.agent = owner.name ?? owner.address;
    row.terminal = owner.address;
    row.turn = owner.turn;
    row.status = owner.status;
    if (owner.state === "finished") {
      row.labels = owner.labels;
    }
  }
  for (const worktree of worktrees) {
    if (!worktree.branch) {
      continue;
    }
    const issue = issueFromBranch(worktree.branch);
    if (issue === null) {
      continue;
    }
    const row = touch(issue);
    row.worktree = worktree.path;
    row.branch = worktree.branch;
  }
  for (const pr of openPRs) {
    const issue = issueFromBranch(pr.headRefName);
    if (issue === null) {
      continue;
    }
    touch(issue).pr = pr.number;
  }

  return [...rows.values()].sort((a, b) => a.issue - b.issue);
}

export type TeardownOptions = {
  /**
   * The core machine the agent terminal lives on — coreFind constrains the
   * name→address resolution to `<machine>/`-prefixed addresses (Decision 7
   * as amended: names are per-machine; the address carries the machine).
   * Default: the local core.
   */
  machine?: string;
  /** stopTerminal knobs (test seam for fast polls; production uses defaults). */
  stop?: { sleep?: (ms: number) => Promise<void>; intervalMs?: number; timeoutMs?: number };
};

export type TeardownResult = {
  /** The agent terminal address teardown stopped (or attempted to stop — notes carry the outcome). */
  stoppedTerminal: string | null;
  /** True only when the agent terminal is still running (never rm a live terminal). */
  terminalStillLive: boolean;
  removedWorktree: string | null;
  deletedBranch: string | null;
  notes: string[];
};

/**
 * Tear a merged issue down (skill Step 8 §4 on core): stop the `imp-<n>`
 * terminal (only when its cwd IS the issue worktree — never a terminal the
 * agent merely runs in), remove the worktree from the main worktree, delete
 * the local branch only when a MERGED PR exists for it, and prune.
 */
export async function teardownIssue(issue: number, cwd: string, options?: TeardownOptions): Promise<TeardownResult> {
  if (!isCoreEnv()) {
    throw new Error(
      "epic_teardown requires running inside a herdr core terminal (HC_SCOPE set, hc on PATH). " +
        "Start pi inside a core (hc run ... -- pi) to tear agents down.",
    );
  }
  const notes: string[] = [];
  // One shared main-root key with spawn (the worktree to stop/remove lives
  // where spawn created it, even when this runs from a different worktree).
  const repoRoot = mainRepoRoot((cmd) => shellOrThrow(cmd, cwd), cwd);
  const repoName = repoNameFromRoot(repoRoot);
  const branch = buildIssueBranch(repoName, issue);
  const worktree = buildIssueWorktreePath(repoRoot, repoName, issue);
  const agentName = `${AGENT_PREFIX}${issue}`;

  // Stop the agent terminal — only the one whose cwd IS the issue worktree
  // (never a terminal the agent merely runs in). Names are per-machine, so the
  // in-flight record is resolved by coreFind into the machine-carrying address.
  let stoppedTerminal: string | null = null;
  let terminalStillLive = false;
  const address = coreFind(agentName, options?.machine);
  if (address === null) {
    notes.push(
      `no ${agentName} terminal found on ${options?.machine ?? "the local core"} — nothing to stop`,
    );
  } else {
    const terminal = coreGet(address);
    if (terminal === null) {
      notes.push(
        `terminal ${agentName} (${address}) disappeared between lookup and get — nothing to stop`,
      );
    } else if (terminal.cwd === "" && terminal.state === "live") {
      // Fail closed: a live terminal whose cwd hc won't report cannot be
      // verified against the worktree — deleting the worktree would fail open
      // onto a live agent. Keep everything, loudly.
      notes.push(
        `terminal ${agentName} (${address}) is live but its cwd is unreportable — cannot verify it sits in the worktree; worktree and branch kept`,
      );
      stoppedTerminal = address;
      terminalStillLive = true;
    } else if (cwdIsWorktree(terminal.cwd, worktree)) {
      const stop = await stopTerminal(address, options?.stop);
      notes.push(...stop.notes);
      stoppedTerminal = address;
      terminalStillLive = stop.stillLive;
    } else {
      notes.push(
        `terminal ${agentName} (${address}) cwd (${terminal.cwd}) is not the issue worktree (${worktree}) — terminal left in place (${terminal.state})`,
      );
    }
  }

  if (terminalStillLive) {
    // The still-running agent's cwd IS the worktree — force-removing it (or
    // the branch it has checked out) destroys live work. Leave both, loudly.
    notes.push(
      `worktree ${worktree} KEPT — the agent terminal is still running in it (stop it manually, then remove)`,
    );
    notes.push(`local branch ${branch} NOT deleted — worktree kept, branch checked out`);
    return { stoppedTerminal, terminalStillLive, removedWorktree: null, deletedBranch: null, notes };
  }

  // Remove the worktree from the MAIN worktree first.
  let removedWorktree: string | null = null;
  const worktrees = parseGitWorktreeList(
    shellOrThrow(["git", "worktree", "list", "--porcelain"], cwd),
  );
  const existing = worktrees.find((w) => w.path === worktree || w.branch === branch);
  if (existing) {
    const remove = shell(["git", "worktree", "remove", "--force", existing.path], repoRoot);
    if (remove.exitCode === 0) {
      removedWorktree = existing.path;
    } else {
      notes.push(`worktree remove failed: ${remove.stderr || remove.stdout}`);
    }
  } else {
    notes.push(`no worktree found for ${branch} at ${worktree}`);
  }

  // Delete the local branch — only when a MERGED PR exists for it, so an
  // unmerged branch is never destroyed by a premature teardown.
  let deletedBranch: string | null = null;
  const ownerRepo = parseOwnerRepo(
    shellOrThrow(["git", "config", "--get", "remote.origin.url"], cwd),
  );
  const mergedPR = ownerRepo !== null ? findMergedPR(ownerRepo, branch, repoRoot) : null;
  if (mergedPR !== null) {
    const branchDelete = shell(["git", "branch", "-D", branch], repoRoot);
    if (branchDelete.exitCode === 0) {
      deletedBranch = branch;
    } else {
      notes.push(`branch delete failed: ${branchDelete.stderr || branchDelete.stdout}`);
    }
  } else {
    notes.push(
      `local branch ${branch} NOT deleted — no merged PR found for it (delete manually if appropriate)`,
    );
  }

  shell(["git", "worktree", "prune"], repoRoot);

  return { stoppedTerminal, terminalStillLive, removedWorktree, deletedBranch, notes };
}
