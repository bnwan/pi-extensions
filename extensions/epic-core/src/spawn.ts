import { AGENT_PREFIX, DEFAULT_BASE_BRANCH } from "./constants";
import {
  coreFind,
  coreGet,
  coreLabelSoft,
  coreRun,
  coreSend,
  isCoreEnv,
  runArgv,
  stopTerminal,
  waitForPiBoot,
  waitForPromptAcceptance,
  type SpawnWaitOptions,
  type StopTerminalOptions,
} from "./core";
import { buildIssueBranch, buildIssueWorktreePath, cwdIsWorktree, mainRepoRoot, parseGitWorktreeList, repoNameFromRoot } from "./git";
import { buildSpawnPrompt } from "./prompts";
import { shell, shellOrThrow } from "./shell";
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
  /** stopTerminal knobs (test seam; production uses hc's natural 0.5 s cadence). */
  stop?: StopTerminalOptions;
  /**
   * Boot-gate + acceptance-poll knobs (test seam; production uses the
   * SPAWN_* constants at a 0.5 s cadence — the 2048 #330 boot-race guards).
   */
  wait?: SpawnWaitOptions;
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
  // One shared main-root key (spawn/teardown/check/pipeline must never
  // disagree about where `<repo>-issue-<n>` worktrees live).
  const repoRoot = mainRepoRoot((cmd) => shellOrThrow(cmd, options.cwd), options.cwd);
  const repoName = repoNameFromRoot(repoRoot);
  const branch = buildIssueBranch(repoName, options.issue);
  const worktree = buildIssueWorktreePath(repoRoot, repoName, options.issue);
  const base = options.baseBranch ?? DEFAULT_BASE_BRANCH;
  const agent = `${AGENT_PREFIX}${options.issue}`;

  // Never double-assign: refuse when the issue already has a worktree/branch.
  // Runs before the dry-run branch so a dry run refuses too — printing a plan
  // for a spawn that would be refused would be a lie.
  const worktrees = parseGitWorktreeList(
    shellOrThrow(["git", "worktree", "list", "--porcelain"], options.cwd),
  );
  if (worktrees.some((w) => w.branch === branch || w.path === worktree)) {
    throw new Error(`Issue #${options.issue} already has a worktree/branch (${branch}) — it is in flight.`);
  }

  if (options.dryRun === true) {
    notify("DRY RUN — no worktree or terminal will be created:");
    notify(`  git worktree add -b ${branch} ${worktree} ${base}`);
    notify(`  ${runArgv({ name: agent, cwd: worktree, argv: ["pi", "--approve"], machine: options.machine }).join(" ")}`);
    // The real send/label address the terminal by the address hc run returns
    // (Decision 7 amended — sending to a name fails in hc), so the plan prints
    // the <address> placeholder those calls fill in.
    notify("  hc send <address> <implementer prompt for #" + options.issue + ">");
    notify(
      "  hc get <address>      (boot gate, then acceptance poll — status off idle / turn > 0)",
    );
    notify(
      "  hc keys <address> enter  (corrective submit — only when the acceptance poll lapses)",
    );
    if (options.epic !== undefined) {
      notify(`  hc label <address> epic=${options.epic} issue=${options.issue}`);
    }
    notify("  (<address> is the terminal address resolved from hc run's output)");
    return {
      issue: options.issue,
      agent,
      worktree,
      branch,
      terminal: null,
      gate: options.gate === true,
      spawnedAt: new Date().toISOString(),
    };
  }

  notify(`Creating worktree ${worktree} on ${branch}…`);
  shellOrThrow(["git", "worktree", "add", "-b", branch, worktree, base], options.cwd);

  let terminalAddress: string | null = null;
  try {
    // Start the pi agent in a background core terminal. pi --approve trusts
    // the fresh worktree non-interactively (no trust prompt on a fresh dir).
    notify(`Starting pi agent ${agent}${options.machine ? ` on core ${options.machine}` : ""}…`);
    const started = coreRun({
      name: agent,
      cwd: worktree,
      argv: ["pi", "--approve"],
      machine: options.machine,
    });
    terminalAddress = started.address;

    // Drive it: the agent follows /skill:implementer end-to-end. hc send
    // pastes and presses Enter — no --wait, so agents run in parallel — but
    // NEVER blind: the paste waits for pi's first reported status (the boot
    // gate), then the acceptance poll verifies the prompt actually took
    // (status off "idle" / turn > 0), self-healing with one corrective Enter
    // and failing the spawn into rollback otherwise. Incident 2048 #330
    // (2026-12-24): a send that raced the fresh TUI left the prompt sitting
    // unsubmitted for ~9 minutes, reading alive the whole time.
    const wait = options.wait;
    notify(`Waiting for pi (${agent}) to boot before pasting the prompt…`);
    await waitForPiBoot(started.address, wait);

    notify(`Prompting ${agent} (gate=${options.gate === true})…`);
    coreSend(
      started.address,
      buildSpawnPrompt({ issue: options.issue, worktree, gate: options.gate === true }),
    );

    notify(`Verifying ${agent} accepted the prompt…`);
    const acceptance = await waitForPromptAcceptance(started.address, wait);
    if (!acceptance.accepted) {
      throw new Error(
        acceptance.exited
          ? `pi (${agent}) exited after the prompt was sent — spawn rolled back, re-run epic_spawn`
          : `the implementer prompt was never accepted by ${agent}${
              acceptance.correctiveEnter ? " even after a corrective Enter" : ""
            } — spawn rolled back, re-run epic_spawn`,
      );
    }
    if (acceptance.correctiveEnter) {
      notify(
        `The prompt sat unsubmitted (fresh-pi boot race) — a corrective Enter submitted it; ${agent} is running.`,
      );
    }

    // Labels are opportunistic (CALL-3): epic/issue when known, nothing otherwise.
    // Their failure is non-fatal — a cosmetic label never rolls a healthy,
    // already-prompted agent back; the note surfaces it.
    if (options.epic !== undefined) {
      const label = coreLabelSoft(started.address, [`epic=${options.epic}`, `issue=${options.issue}`]);
      if (label.exitCode !== 0) {
        notify(`hc label failed for ${started.address}: ${label.stderr || label.stdout} (agent kept running; label manually if wanted)`);
      }
    }

    return {
      issue: options.issue,
      agent,
      worktree,
      branch,
      terminal: started.address,
      gate: options.gate === true,
      spawnedAt: new Date().toISOString(),
    };
  } catch (error) {
    // Roll back everything this call created so a failed spawn never leaves an
    // orphan that blocks future runs (the in-flight guard would refuse
    // re-spawns): stop+remove the terminal we started (when one exists), then
    // remove the worktree and delete the branch — NEVER while the agent is
    // still running (its cwd is the worktree; deleting it destroys live work).
    const message = error instanceof Error ? error.message : String(error);
    let leftoverNote: string | null = null;
    if (terminalAddress === null) {
      // hc run may have created the terminal but failed to hand back a parsable
      // record, or a leftover imp-<n> blocks the name — the rollback contract
      // targets imp-<n>, so resolve it (machine-scoped, best-effort) before
      // claiming the terminal state.
      try {
        terminalAddress = coreFind(agent, options.machine);
      } catch {
        // Resolution failure tolerated; the message below carries the note so
        // the rollback never reads as an absolute "nothing could exist" claim.
        leftoverNote = `terminal state unverified for ${agent} — hc ls failed`;
      }
      if (terminalAddress !== null) {
        // Same cwd guard as teardown: never stop a terminal merely because it
        // shares the imp-<n> name — only one actually sitting in the worktree
        // we just created belongs to this spawn (Decision 5).
        const candidate = coreGet(terminalAddress);
        if (candidate === null) {
          leftoverNote = `leftover ${agent} terminal (${terminalAddress}) is gone — nothing to stop`;
          terminalAddress = null;
        } else if (!cwdIsWorktree(candidate.cwd, worktree)) {
          // "" (unreportable) counts as foreign here — unlike teardown's
          // fail-closed keep — because hc run already failed this call: the
          // candidate is only name-linked, while this call's fresh worktree
          // holds no agent worth keeping. Teardown faces a possibly-live
          // worktree instead, so it must not delete on unknowns.
          leftoverNote = `leftover ${agent} terminal ${terminalAddress} at ${candidate.cwd || "(unreportable cwd)"} is not this spawn's worktree — left alone`;
          terminalAddress = null;
        }
      }
    }
    const stop = terminalAddress !== null ? await stopTerminal(terminalAddress, options.stop) : null;
    if (stop?.stillLive) {
      throw new Error(
        `${message}\nRollback INCOMPLETE (agent terminal ${terminalAddress} still running — worktree ${worktree} and branch ${branch} KEPT): ${stop.notes.join("; ")}`,
      );
    }
    const stopNotes = stop?.notes ?? [];
    const removeWorktree = shell(["git", "worktree", "remove", "--force", worktree], repoRoot);
    const deleteBranch = shell(["git", "branch", "-D", branch], repoRoot);
    // "stopped" only when the terminal stop came back with no notes — a
    // leftover note (rm/kill failed on a FINISHED terminal) means we only
    // ATTEMPTED it; a still-live terminal is handled above.
    const terminalPart =
      terminalAddress === null
        ? ""
        : stopNotes.length === 0
          ? `stopped terminal ${terminalAddress}, `
          : `attempted to stop terminal ${terminalAddress}, `;
    const rollback =
      removeWorktree.exitCode === 0 && deleteBranch.exitCode === 0
        ? `Rolled back: ${terminalPart}removed worktree ${worktree} and deleted branch ${branch}.`
        : `Rollback INCOMPLETE (worktree ${worktree} may remain — remove it manually): ${removeWorktree.stderr} ${deleteBranch.stderr}${
            terminalAddress !== null ? `; terminal stop: ${stopNotes.length === 0 ? "clean" : "attempted, see notes below"}` : ""
          }`;
    const notes =
      stopNotes.length > 0 ? `\nTerminal stop notes: ${stopNotes.join("; ")}` : "";
    const leftover = leftoverNote !== null ? `\nRollback note: ${leftoverNote}` : "";
    throw new Error(`${message}\n${rollback}${notes}${leftover}`);
  }
}
