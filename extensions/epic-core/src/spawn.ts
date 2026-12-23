import { isCoreEnv } from "./core";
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
  throw new Error("spawnPick: implementation pending (TDD)");
}
