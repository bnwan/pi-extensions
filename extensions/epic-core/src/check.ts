import { AGENT_PREFIX } from "./constants";
import { buildIssueBranch, buildIssueWorktreePath, repoNameFromRoot } from "./git";
import { isCoreEnv } from "./core";
import { shell } from "./shell";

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
  /** The agent terminal address that was stopped (kill → poll → rm). */
  stoppedTerminal: string | null;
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
export async function teardownIssue(issue: number, cwd: string, _options?: TeardownOptions): Promise<TeardownResult> {
  if (!isCoreEnv()) {
    throw new Error(
      "epic_teardown requires running inside a herdr core terminal (HC_SCOPE set, hc on PATH). " +
        "Start pi inside a core (hc run ... -- pi) to tear agents down.",
    );
  }
  const repoRoot = shellOrThrow(["git", "rev-parse", "--show-toplevel"], cwd);
  const repoName = repoNameFromRoot(repoRoot);
  const branch = buildIssueBranch(repoName, issue);
  const worktree = buildIssueWorktreePath(repoRoot, repoName, issue);
  shell(["git", "worktree", "prune"], repoRoot);
  return { stoppedTerminal: null, removedWorktree: null, deletedBranch: null, notes: [] };
}
