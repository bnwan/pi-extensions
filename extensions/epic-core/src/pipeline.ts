import {
  buildStableReference,
  buildReport,
  type ConflictPair,
} from "./report";
import {
  buildStatusBlock,
  carriesSpawnDirective,
  extractNextUp,
  extractStatusRegion,
  findPlanComment,
  spliceStatusBlock,
} from "./comment";
import { DEFAULT_CAP } from "./constants";
import {
  issueFromBranch,
  issueFromTerminalCwd,
  mainRepoRoot,
  parseGitWorktreeList,
  parseOwnerRepo,
  repoNameFromRoot,
} from "./git";
import {
  createIssueComment,
  isEpicLike,
  listIssueComments,
  listOpenIssues,
  listOpenPRs,
  patchIssueComment,
  timelineCrossRefs,
} from "./github";
import { bySignificance } from "./check";
import { coreLs, isCoreEnv, terminalOutcome, type CoreTerminal } from "./core";
import { statusBracket } from "./format";
import { extractAncestry, extractBlockedBy, extractFilePaths } from "./issueBody";
import { computeNextPicks, filesOverlap } from "./picks";
import { shellOrThrow } from "./shell";
import type { CandidateInput, PicksResult } from "./types";

export type PipelineOptions = {
  epic: number;
  cwd: string;
  cap?: number;
  /** Files the extraction missed — from the orchestrator reading issue bodies. */
  extraFiles?: { issue: number; files: string[] }[];
  /** Blocked-by refs the extraction missed — from the orchestrator's judgment. */
  extraBlockedBy?: { issue: number; blockedBy: number[] }[];
  /** Issues to exclude as candidates (e.g. reclassified containers). */
  excludeIssues?: number[];
  /** Skip patching/creating the epic's plan comment. */
  dryRun?: boolean;
};

export type PipelineResult = {
  ownerRepo: string;
  epic: number;
  syncedAt: string;
  cap: number;
  picks: PicksResult;
  report: string;
  commentUpdated: boolean;
  commentCreated: boolean;
  commentBefore: number[];
  /** The previous status-region text — may carry human directives (pause/hold). */
  previousStatus: string;
  dryRun: boolean;
  notes: string[];
};

/**
 * The deterministic epic-core coordinator run (skill Steps 1–5 + 7):
 * re-sync live state (open PRs, worktrees, core terminal agents, assignees), discover
 * the epic's open children via timeline cross-refs + ancestry links, extract
 * files/blocked-by from bodies, compute the parallel-safe next picks, and patch
 * the epic's living-plan comment. Recomputed from live state every run.
 */
export function runEpicPipeline(options: PipelineOptions): PipelineResult {
  const cap = options.cap ?? DEFAULT_CAP;
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error(`cap must be a positive integer (got ${cap})`);
  }
  const notes: string[] = [];

  // ── Repo context ─────────────────────────────────────────────────────────
  // One shared main-root key (spawn/teardown/check/pipeline must never
  // disagree about where `<repo>-issue-<n>` worktrees live).
  const mainRoot = mainRepoRoot((cmd) => shellOrThrow(cmd, options.cwd), options.cwd);
  const repoName = repoNameFromRoot(mainRoot);
  const remoteUrl = shellOrThrow(["git", "config", "--get", "remote.origin.url"], options.cwd);
  const ownerRepo = parseOwnerRepo(remoteUrl);
  if (!ownerRepo) {
    throw new Error(`Could not parse owner/repo from remote origin URL: ${remoteUrl}`);
  }

  // ── Step 1 — re-sync live state ──────────────────────────────────────────
  const openPRs = listOpenPRs(options.cwd);
  const openIssues = listOpenIssues(options.cwd);
  const openByNumber = new Map(openIssues.map((issue) => [issue.number, issue]));
  const worktrees = parseGitWorktreeList(
    shellOrThrow(["git", "worktree", "list", "--porcelain"], options.cwd),
  );
  const coreEnv = isCoreEnv();
  let coreTerminals: CoreTerminal[] = [];
  if (coreEnv) {
    // epic-next's herdrAgentList soft-failed to [] on error; the degraded
    // path still reaches an honest note instead of aborting the entire
    // coordinator run (the living-plan comment keeps getting patched).
    try {
      coreTerminals = coreLs();
    } catch (error) {
      notes.push(
        `core terminals could not be read — agent states not checked (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  } else {
    notes.push(
      "core not reachable (HC_SCOPE unset or `hc` missing) — agent states not checked",
    );
  }

  const inFlightMap = new Map<number, string>();
  for (const pr of openPRs) {
    const issue = issueFromBranch(pr.headRefName);
    if (issue !== null && !inFlightMap.has(issue)) {
      inFlightMap.set(issue, `open PR #${pr.number} (${pr.headRefName})`);
    }
  }
  for (const worktree of worktrees) {
    if (!worktree.branch) {
      continue;
    }
    const issue = issueFromBranch(worktree.branch);
    if (issue !== null && !inFlightMap.has(issue)) {
      inFlightMap.set(issue, `worktree ${worktree.branch}`);
    }
  }
  // Check parity (round 6): attribute by the most-significant terminal, in
  // the same order runEpicCheck reports (working > blocked > live-other >
  // finished, then turn desc, then address asc) — the picks report must not
  // read a crashed agent while a live one works just because hc listed it
  // first. First-seen-in-this-order keeps the epic-next first-match rule
  // within the repo.
  const orderedTerminals = [...coreTerminals].sort((a, b) => bySignificance(a, b));
  for (const terminal of orderedTerminals) {
    // Repo-scoped attribution (round 2 MAJOR): `hc ls --all` spans machines
    // AND projects. A terminal only marks an issue in-flight when its cwd
    // points at THIS repo's issue worktree — a foreign repo's imp-<n> (or
    // its worktree layout) must never silently suppress this epic's pick.
    // Within the repo this keeps epic-next's semantics: the imp-<n> name
    // regex (Decision 3) and the worktree-path fallback (a crashed/re-named
    // agent still in the issue worktree).
    const issue = issueFromTerminalCwd(terminal.cwd, mainRoot, repoName);
    if (issue === null) {
      continue;
    }
    const namedIssue = terminal.name?.match(/^imp-(\d+)$/);
    if (namedIssue !== undefined && namedIssue !== null && Number(namedIssue[1]) !== issue) {
      // Same visibility as runEpicCheck (round 5): a silently dropped
      // terminal reads as "no in-flight work at all".
      notes.push(
        `terminal ${terminal.name ?? terminal.address} at ${terminal.cwd || "(unreportable cwd)"} name/cwd disagree — skipped`,
      );
      continue;
    }
    if (!inFlightMap.has(issue)) {
      // surface the resolved state in the reason (Decision 8: a crashed agent
      // must be distinguishable from a live one in the report the orchestrator
      // acts on, not only in epic_check's row) — one get per finished terminal.
      const outcome = terminalOutcome(terminal);
      inFlightMap.set(
        issue,
        `core agent ${terminal.name ?? terminal.address} (${statusBracket(outcome.status)})`,
      );
    }
  }
  for (const issue of openIssues) {
    if (issue.assignees.length > 0 && !inFlightMap.has(issue.number)) {
      inFlightMap.set(issue.number, `assigned to ${issue.assignees.join(", ")}`);
    }
  }

  // ── Step 2 — discover the epic's open children ────────────────────────────
  const excluded = new Set<number>([options.epic, ...(options.excludeIssues ?? [])]);
  const containerSet = new Set<number>([options.epic]);
  const discovered = new Set<number>();

  const queue: number[] = [options.epic];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    for (const ref of timelineCrossRefs(ownerRepo, current, options.cwd)) {
      if (excluded.has(ref) || discovered.has(ref)) {
        continue;
      }
      discovered.add(ref);
      const issue = openByNumber.get(ref);
      if (issue && isEpicLike(issue)) {
        // Sub-epic: a container — recurse into its timeline, never spawn it.
        containerSet.add(ref);
        queue.push(ref);
      }
    }
  }
  // Ancestry links: open issues whose Umbrella/Parent refs hit a container,
  // even when they never created a timeline cross-reference.
  for (const issue of openIssues) {
    if (excluded.has(issue.number) || discovered.has(issue.number)) {
      continue;
    }
    const ancestry = extractAncestry(issue.body);
    if (ancestry.some((ref) => containerSet.has(ref))) {
      discovered.add(issue.number);
    }
  }

  const candidates: CandidateInput[] = [];
  for (const number of [...discovered].sort((a, b) => a - b)) {
    if (containerSet.has(number)) {
      continue;
    }
    const issue = openByNumber.get(number);
    if (!issue) {
      continue; // closed (merged / not-planned) — no longer a candidate
    }
    candidates.push({
      number,
      title: issue.title,
      files: extractFilePaths(issue.body),
      blockedBy: extractBlockedBy(issue.body),
    });
  }

  // ── Orchestrator overrides ────────────────────────────────────────────────
  for (const extra of options.extraFiles ?? []) {
    const candidate = candidates.find((c) => c.number === extra.issue);
    if (candidate) {
      candidate.files = [...new Set([...candidate.files, ...extra.files])];
    }
  }
  for (const extra of options.extraBlockedBy ?? []) {
    const candidate = candidates.find((c) => c.number === extra.issue);
    if (candidate) {
      candidate.blockedBy = [...new Set([...candidate.blockedBy, ...extra.blockedBy])];
    }
  }

  // ── Steps 3+4 — compute parallel-safe picks ───────────────────────────────
  const openNumbers = new Set(openIssues.map((issue) => issue.number));
  const candidateNumbers = new Set(candidates.map((c) => c.number));
  const picks = computeNextPicks({
    candidates,
    inFlight: [...inFlightMap.entries()]
      .filter(([number]) => candidateNumbers.has(number))
      .map(([number, reason]) => ({ number, reason })),
    openIssues: openNumbers,
    cap,
  });

  // Conflict pairs among the ready set — parallel-safety caveats for the plan comment.
  const readyCandidates = candidates.filter((c) =>
    picks.ready.some((r) => r.number === c.number),
  );
  const conflicts: ConflictPair[] = [];
  for (let i = 0; i < readyCandidates.length; i++) {
    for (let j = i + 1; j < readyCandidates.length; j++) {
      if (filesOverlap(readyCandidates[i].files, readyCandidates[j].files)) {
        conflicts.push({ a: readyCandidates[i].number, b: readyCandidates[j].number });
      }
    }
  }

  // ── Step 7 — update the epic's living-plan comment ───────────────────────
  const syncedAt = new Date().toISOString();
  const statusBlock = buildStatusBlock({
    syncedAt,
    picks: picks.picks.map((p) => p.number),
    inFlight: picks.inFlight,
    blocked: picks.blocked,
  });
  const comments = listIssueComments(ownerRepo, options.epic, options.cwd);
  const planComment = findPlanComment(comments);
  const commentBefore = planComment ? extractNextUp(planComment.body) : [];
  const previousStatus = planComment ? extractStatusRegion(planComment.body) : "";
  if (carriesSpawnDirective(previousStatus)) {
    notes.push(
      "previous status block carries a spawn directive (pause/hold) — review it with the user BEFORE spawning anything",
    );
  }

  let commentUpdated = false;
  let commentCreated = false;
  if (!options.dryRun) {
    if (planComment) {
      patchIssueComment(
        ownerRepo,
        planComment.id,
        spliceStatusBlock(planComment.body, statusBlock),
        options.cwd,
      );
      commentUpdated = true;
    } else {
      const body = [statusBlock, "", buildStableReference(picks, conflicts)].join("\n");
      createIssueComment(ownerRepo, options.epic, body, options.cwd);
      commentCreated = true;
    }
  }

  const report = buildReport({
    epic: options.epic,
    ownerRepo,
    syncedAt,
    cap,
    picks,
    notes,
    commentUpdated,
    commentCreated,
    dryRun: options.dryRun === true,
    commentBefore,
  });

  return {
    ownerRepo,
    epic: options.epic,
    syncedAt,
    cap,
    picks,
    report,
    commentUpdated,
    commentCreated,
    commentBefore,
    previousStatus,
    dryRun: options.dryRun === true,
    notes,
  };
}