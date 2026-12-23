import { AGENT_PREFIX, DEFAULT_BASE_BRANCH } from "./constants";
import { coreRun, coreSend, isCoreEnv } from "./core";
import { buildIssueBranch, buildIssueWorktreePath, parseGitWorktreeList, repoNameFromRoot } from "./git";
import { buildSpawnPrompt } from "./prompts";
import { shellOrThrow } from "./shell";
import type { SpawnRecord } from "./types";

export type SpawnOptions = {
  issue: number;
  cwd: string;
  /** High-risk pick: the agent stops before PR creation for a manual review. */
  gate?: boolean;
  /**
   * Epic issue number for the agent's labels (`epic=<e>`, `issue=<n>`).
   * Optional per CALL-3: labels are opportunistic; unlabeled agents still
   * appear in the app's sidebar by name `imp-<n>`.
   */
  epic?: number;
  /**
   * Target core machine for the agent terminal (`hc run --on <machine>`).
   * Default: the local core. Every later lifecycle call (send, label,
   * rollback, teardown) addresses the terminal by its returned address —
   * never by name and never with --on (Decision 7 as amended).
   */
  machine?: string;
  /** Print the exact hc calls and mutate no worktree or terminal. */
  dryRun?: boolean;
  /** Base branch for the issue worktree (default "main"). */
  baseBranch?: string;
  notify?: (message: string) => void;
};

/**
 * Spawn one pick as a pi agent in a herdr-core terminal (skill Step 6 on
 * core): plain `git worktree add` for isolation, `hc run --bg` starting
 * `pi --approve` in the worktree, and the implementer prompt pasted via
 * `hc send` so agents run in parallel. The spawn sequence keeps the same
 * shape as ever — worktree first, in-flight guard, then the agent, then the
 * prompt, full rollback on failure — minus every pane step (core terminals
 * replace panes; the app's agent sidebar is the grid).
 */
export async function spawnPick(options: SpawnOptions): Promise<SpawnRecord> {
  if (!isCoreEnv()) {
    throw new Error(
      "epic_spawn requires running inside a herdr core terminal (HC_SCOPE set, hc on PATH). " +
        "Start pi inside a core (hc run ... -- pi) to spawn agents.",
    );
  }
  const notify = options.notify ?? (() => {});
  const repoRoot = shellOrThrow(["git", "rev-parse", "--show-toplevel"], options.cwd);
  const repoName = repoNameFromRoot(repoRoot);
  const branch = buildIssueBranch(repoName, options.issue);
  const worktree = buildIssueWorktreePath(repoRoot, repoName, options.issue);
  const agent = `${AGENT_PREFIX}${options.issue}`;

  // Never double-assign: refuse when the issue already has a worktree/branch.
  const worktrees = parseGitWorktreeList(
    shellOrThrow(["git", "worktree", "list", "--porcelain"], options.cwd),
  );
  if (worktrees.some((w) => w.branch === branch || w.path === worktree)) {
    throw new Error(`Issue #${options.issue} already has a worktree/branch (${branch}) — it is in flight.`);
  }

  notify(`Creating worktree ${worktree} on ${branch}…`);
  const base = options.baseBranch ?? DEFAULT_BASE_BRANCH;
  shellOrThrow(["git", "worktree", "add", "-b", branch, worktree, base], options.cwd);

  // Start the pi agent in a background core terminal. pi --approve trusts
  // the fresh worktree non-interactively (no trust prompt on a fresh dir).
  notify(`Starting pi agent ${agent}${options.machine ? ` on core ${options.machine}` : ""}…`);
  const started = coreRun({
    name: agent,
    cwd: worktree,
    argv: ["pi", "--approve"],
    machine: options.machine,
  });

  // Drive it: the agent follows /skill:implementer end-to-end. hc send
  // pastes and presses Enter — no --wait, so agents run in parallel.
  notify(`Prompting ${agent} (gate=${options.gate === true})…`);
  coreSend(started.address, buildSpawnPrompt({ issue: options.issue, worktree, gate: options.gate === true }));

  return {
    issue: options.issue,
    agent,
    worktree,
    branch,
    // The address returned by hc run: every later call (send, label, rollback,
    // teardown) addresses the terminal by it, never by the agent name.
    terminal: started.address,
    gate: options.gate === true,
    spawnedAt: new Date().toISOString(),
  };
}
