/**
 * herdr-core (`hc`) adapter — the epic-core replacement for epic-next's herdr
 * TUI adapter (herdr.ts). Every other module is herdr-agnostic; this is the
 * only file that invokes `hc`.
 *
 * Surfaced by what the consumers use (epic #1 Decisions 1–4, 7, 8):
 * `isHerdrEnv` → `isCoreEnv`; `herdrAgentList` → `coreLs`; `herdrAgentGet` →
 * `coreGet`; `herdrAgentStart` + `herdrAgentPrompt` → `coreRun` + `coreSend`;
 * `herdrPaneClose` → `coreKill` + `coreRm`; `herdrAgentReadTail` → `coreRead`;
 * `coreFind` resolves a spawned `imp-<n>` agent name to its terminal address.
 *
 * `hc`'s commands take a terminal **address** (`vps/t3`, `t7`) — never a name
 * (verified live 2026-12-20: `hc send imp-1` fails with not_found) — and
 * accept no `--on`. The machine flag exists only on `hc run`, which spawns
 * elsewhere; every other command reaches remote terminals through the
 * machine-prefixed address. So `machine` is a parameter of `coreRun` only;
 * `coreFind(name, machine?)` is what resolves names to addresses.
 */
import { expectArray, getPath, parseJsonValue } from "./json";
import { shell, shellOrThrow, type ShellResult } from "./shell";

export type CoreTerminal = {
  address: string;
  name: string | null;
  cwd: string;
  state: "live" | "finished";
  status: string | null;
  turn: number | null;
  agent: string | null;
  /**
   * Exit outcome (null while live / when unreported). Authoritative per
   * terminal from `hc get`; ls records may repeat it, and the check path
   * trusts the `coreGet` fetch for finished rows (Decision 8 + amendment).
   */
  exit_code: number | null;
  /** Terminal labels (`hc label k=v`) when hc reports them; null otherwise. */
  labels: Record<string, string> | null;
};

/** The epic-core extension drives herdr-core through its CLI. */
export function isCoreEnv(): boolean {
  return process.env.HC_SCOPE !== undefined && shell(["hc", "--version"]).exitCode === 0;
}

/**
 * One status normalizer for the two shapes `hc` reports (fixture-tested):
 * `hc ls --all` returns the status flat ("working" | "done" | "blocked" | …),
 * while `hc get` nests it as {app, state}. The agent-facing status is
 * `state`; null when absent or not parseable (tolerated: a finished terminal
 * has none, and a plain running program may have none at all).
 */
export function normalizeStatus(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const state = getPath(value, "state");
    return typeof state === "string" ? state : null;
  }
  return null;
}

/**
 * Normalize one terminal record from either `hc ls --all` or `hc get` into a
 * CoreTerminal. Returns null for records without an address or with an
 * unknown state (parse-level filtering — mirrors herdr.ts's paneId gate).
 * `agent` comes from `agent` (ls shape) or `foreground.name` (get shape) so
 * both paths report the same program for the same terminal.
 */
function normalizeTerminalRecord(record: unknown): CoreTerminal | null {
  const address = getPath(record, "address");
  const state = getPath(record, "state");
  if (typeof address !== "string" || (state !== "live" && state !== "finished")) {
    return null;
  }
  const name = getPath(record, "name");
  const cwd = getPath(record, "cwd");
  const turn = getPath(record, "turn");
  const agent = getPath(record, "agent");
  const foregroundName = getPath(record, "foreground", "name");
  const exitCode = getPath(record, "exit_code");
  const labelsRaw = getPath(record, "labels");
  let labels: Record<string, string> | null = null;
  if (labelsRaw !== null && typeof labelsRaw === "object" && !Array.isArray(labelsRaw)) {
    const parsed: Record<string, string> = {};
    for (const [key, value] of Object.entries(labelsRaw)) {
      if (typeof value === "string") {
        parsed[key] = value;
      }
    }
    labels = Object.keys(parsed).length > 0 ? parsed : null;
  }
  return {
    address,
    name: typeof name === "string" ? name : null,
    cwd: typeof cwd === "string" ? cwd : "",
    state: state === "live" ? "live" : "finished",
    status: normalizeStatus(getPath(record, "status")),
    turn: typeof turn === "number" ? turn : null,
    agent:
      typeof agent === "string"
        ? agent
        : typeof foregroundName === "string"
          ? foregroundName
          : null,
    exit_code: typeof exitCode === "number" ? exitCode : null,
    labels,
  };
}

/** Parse `hc ls --all --json` output (top-level {hidden_finished, machines, terminals}). */
export function parseTerminalList(output: string): CoreTerminal[] {
  const terminalsRaw = getPath(parseJsonValue(output, "hc ls --all"), "terminals");
  const terminals = Array.isArray(terminalsRaw) ? terminalsRaw : [];
  return expectArray(terminals, "hc ls --all terminals").flatMap((raw) => {
    const terminal = normalizeTerminalRecord(raw);
    return terminal !== null ? [terminal] : [];
  });
}

/** Parse `hc get <address>` output (the terminal record at top level). */
export function parseTerminalGet(output: string): CoreTerminal | null {
  return normalizeTerminalRecord(parseJsonValue(output, "hc get"));
}

/**
 * Pure argv builder for `coreRun` — exported for fixture tests: the machine
 * flag is on `run` only, and `--json` keeps the output deterministic even in
 * a terminal.
 */
export function runArgv(options: {
  name: string;
  cwd: string;
  argv: string[];
  machine?: string;
}): string[] {
  const argv = ["hc", "run", "--bg"];
  if (options.machine !== undefined) {
    argv.push("--on", options.machine);
  }
  argv.push("--json", "--name", options.name, "--cwd", options.cwd, "--", ...options.argv);
  return argv;
}

/**
 * Spawn an agent in a background core terminal (Decision 4) and return the
 * parsed terminal WITH its address (the address round-trip the consumers
 * need — hc's commands are address-addressed).
 */
export function coreRun(options: {
  name: string;
  cwd: string;
  argv: string[];
  machine?: string;
}): CoreTerminal {
  const out = shellOrThrow(runArgv(options));
  const terminal = parseTerminalGet(out);
  if (terminal === null) {
    throw new Error(`hc run did not return a terminal address: ${out.slice(0, 200)}`);
  }
  return terminal;
}

/** Paste text into a terminal and press Enter (the implementer prompt path). */
export function coreSend(address: string, text: string): void {
  shellOrThrow(["hc", "send", address, text]);
}

/** End a terminal's program (hangup, then escalate). Best-effort like herdrPaneClose. */
export function coreKill(address: string): ShellResult {
  return shell(["hc", "kill", address]);
}

/** Remove a finished terminal. Best-effort like herdrPaneClose. */
export function coreRm(address: string): ShellResult {
  return shell(["hc", "rm", address]);
}

export type StopTerminalOptions = {
  /** Test seam; defaults to a 0.5 s-backed real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
};

/** Result of stopping one terminal: notes describe anything that went off-script. */
export type StoppedTerminal = {
  notes: string[];
  /**
   * True ONLY when a terminal is (still) running that we left in place — the
   * never-rm-a-live-terminal guarantee. Callers must NOT delete the worktree
   * that terminal is sitting in while this is true.
   */
  stillLive: boolean;
};

/** Poll cadence for stopTerminal (epic #1 amendment: poll every 0.5 s). */
export const STOP_POLL_INTERVAL_MS = 500;
/** Give up after 10 s and leave a still-live terminal alone (never rm live). */
export const STOP_POLL_TIMEOUT_MS = 10_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stop a spawned agent terminal (spawn rollback + teardown): kill → poll → rm.
 * `hc rm` removes only FINISHED terminals (epic #1 amendment), so after
 * `coreKill` the terminal is polled via `coreGet` (every 0.5 s, up to 10 s)
 * until `state === "finished"`, then `coreRm`. A terminal already finished is
 * removed directly with `coreRm`. On a kill failure the note is recorded and
 * the poll continues. If it is still live after the timeout, a note is
 * recorded and the terminal is LEFT ALONE — never rm a live terminal, and the
 * kill never widens beyond the addressed terminal (`stillLive: true`).
 */
export async function stopTerminal(address: string, options?: StopTerminalOptions): Promise<StoppedTerminal> {
  const sleep = options?.sleep ?? defaultSleep;
  const intervalMs = options?.intervalMs ?? STOP_POLL_INTERVAL_MS;
  const timeoutMs = options?.timeoutMs ?? STOP_POLL_TIMEOUT_MS;
  const notes: string[] = [];
  let stillLive = false;

  const current = coreGet(address);
  if (current === null) {
    notes.push(`terminal ${address} is gone (no record) — nothing to stop or remove`);
    return { notes, stillLive };
  }
  if (current.state !== "finished") {
    const kill = coreKill(address);
    if (kill.exitCode !== 0) {
      notes.push(`hc kill failed for ${address}: ${kill.stderr || kill.stdout} (continuing to poll)`);
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const polled = coreGet(address);
      if (polled === null) {
        notes.push(`terminal ${address} disappeared while stopping — nothing to remove`);
        return { notes, stillLive };
      }
      if (polled.state === "finished") {
        break;
      }
      if (Date.now() >= deadline) {
        notes.push(
          `terminal ${address} still live after ${timeoutMs} ms — not removed (never rm a live terminal)`,
        );
        stillLive = true;
        return { notes, stillLive };
      }
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    }
  }

  const rm = coreRm(address);
  if (rm.exitCode !== 0) {
    notes.push(`hc rm failed for ${address}: ${rm.stderr || rm.stdout}`);
  }
  return { notes, stillLive };
}

/**
 * Set labels on a terminal (`hc label <t> k=v...`; `k=` removes) WITHOUT
 * failing the caller — labels are optional metadata (CALL-3), and a label
 * failure must never roll a healthy spawned agent back.
 */
export function coreLabelSoft(address: string, labels: string[]): ShellResult {
  return shell(["hc", "label", address, ...labels]);
}

/**
 * Short tail of a terminal's recent output (screen + `--lines` history rows),
 * ANSI stripped — the replacement for `herdrAgentReadTail` used by the
 * skill's monitoring step. `--lines` defaults to 0 (screen only) in hc, so
 * the tail must be requested explicitly. "" when the terminal is gone.
 */
export function coreRead(address: string, lines: number): string {
  if (!Number.isInteger(lines) || lines < 0) {
    throw new Error(`coreRead lines must be a non-negative integer (got ${lines})`);
  }
  const result = shell(["hc", "read", address, "--lines", String(lines)]);
  return result.exitCode === 0 ? stripAnsi(result.stdout) : "";
}

/**
 * Strip ANSI escape sequences (CSI + OSC) from terminal output, as
 * herdrAgentReadTail's text output did.
 */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, "")
    .replace(/\x1B\[[0-9;?]*[a-zA-Z]/g, "");
}

/** All terminals across machines (`hc ls --all`). Throws when hc fails — loud beats silent. */
export function coreLs(): CoreTerminal[] {
  return parseTerminalList(shellOrThrow(["hc", "ls", "--all", "--json"]));
}

/** One terminal by address, or null (mirrors herdrAgentGet). */
export function coreGet(address: string): CoreTerminal | null {
  const result = shell(["hc", "get", address, "--json"]);
  if (result.exitCode !== 0) {
    return null;
  }
  return parseTerminalGet(result.stdout);
}

/**
 * One terminal's resolved outcome: the row status + labels. Live terminals
 * report their ls status (no get); FINISHED terminals fetch the authoritative
 * exit outcome (and labels) with one `hc get` (epic #1 amendment — the N+1
 * cost is accepted at ≤ cap + a handful of terminals per check): the get's
 * exit_code wins; a get that succeeded without one is an honest `?`; the
 * ls-recorded exit code is only a fallback when the get itself fails or
 * throws (one malformed record must not abort a whole check). The status
 * distinguishes finished explicitly so a crashed agent is never read as idle
 * (Decision 8).
 */
export function terminalOutcome(
  terminal: CoreTerminal,
): { status: string | null; labels: Record<string, string> | null } {
  if (terminal.state === "live") {
    return { status: terminal.status, labels: null };
  }
  let status = `finished(exit ${terminal.exit_code ?? "?"})`;
  let labels: Record<string, string> | null = null;
  try {
    const detail = coreGet(terminal.address);
    if (detail !== null) {
      status =
        detail.exit_code !== null
          ? `finished(exit ${detail.exit_code})`
          : "finished(exit ?)";
      labels = detail.labels;
    }
  } catch {
    // One malformed get record degrades to the ls fallback (above).
  }
  return { status, labels };
}

/**
 * Pure name→address resolver over an already-fetched terminal list: the
 * first terminal whose name matches, constrained to the queried core —
 * `<machine>/`-prefixed addresses when a machine is given (e.g. `vps`),
 * unprefixed (local-only) addresses when it is omitted. The omitted case is
 * consistent with `coreRun`: no machine = spawn on the local core, so a
 * same-named terminal on another machine never answers a local query.
 */
export function findAddress(
  terminals: CoreTerminal[],
  name: string,
  machine?: string,
): string | null {
  for (const terminal of terminals) {
    if (terminal.name !== name) {
      continue;
    }
    if (machine === undefined) {
      if (!terminal.address.includes("/")) {
        return terminal.address;
      }
      continue;
    }
    if (terminal.address.startsWith(`${machine}/`)) {
      return terminal.address;
    }
  }
  return null;
}

/** Resolve a spawned `imp-<n>` agent name to its terminal address (coreLs-backed). */
export function coreFind(name: string, machine?: string): string | null {
  return findAddress(coreLs(), name, machine);
}

// ── Spawn boot + prompt-acceptance guards ──
//
// Incident (2048 epic #330, 2026-12-24): `hc send` fired while the fresh pi
// TUI was still booting — the implementer prompt landed in the input editor
// but its Enter was swallowed, and the agent sat at turn 0 / "idle" for ~9
// minutes reading as a healthy spawn. Two guards prevent a repeat: the paste
// happens only after pi reports its first status (the boot gate), and the
// send is then verified by an acceptance poll (status flips off "idle", or a
// turn is recorded) that self-heals with one corrective Enter before the
// spawn may claim success. A never-accepted prompt FAILS the spawn (spawn.ts
// rolls the terminal/worktree/branch back) — a stuck-in-editor prompt must
// never read as a healthy agent.

/** Poll cadence shared by the boot + acceptance guards (stopTerminal's 0.5 s). */
export const SPAWN_POLL_INTERVAL_MS = 500;
/** Time for pi to report its first status after hc run, before the paste. */
export const SPAWN_BOOT_TIMEOUT_MS = 30_000;
/** Time for the submitted prompt to flip pi off "idle" — before and after the corrective Enter. */
export const SPAWN_ACCEPT_TIMEOUT_MS = 30_000;

export type SpawnWaitOptions = {
  /** Test seam; defaults to a real setTimeout-backed tick. */
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
};

const spawnSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The boot gate: wait until pi reports a status after `hc run` (live + a
 * status present — `hc get` carried both ~2 s into the incident's spawns).
 * The paste waits for this signal; a paste that races the fresh TUI reads as
 * accepted but sits unsubmitted in the editor. Throws (the spawn rolls back)
 * when pi exits during boot or no status appears inside the window.
 */
export async function waitForPiBoot(address: string, options?: SpawnWaitOptions): Promise<void> {
  const sleep = options?.sleep ?? spawnSleep;
  const intervalMs = options?.intervalMs ?? SPAWN_POLL_INTERVAL_MS;
  const timeoutMs = options?.timeoutMs ?? SPAWN_BOOT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const terminal = coreGet(address);
    if (terminal !== null) {
      if (terminal.state === "finished") {
        throw new Error(
          `pi exited during boot in ${address} (exit ${terminal.exit_code ?? "?"}) — the prompt was never sent`,
        );
      }
      if (terminal.status !== null) {
        return;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `pi never reported a boot status within ${timeoutMs} ms (${address}) — refusing to paste into an unready editor (a raced paste leaves the prompt unsubmitted)`,
      );
    }
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
}

export type PromptAcceptance = {
  /** pi flipped off "idle" (working/blocked/…) or recorded a turn. */
  accepted: boolean;
  /** The corrective Enter was KEYED — true means the boot race happened and the self-heal ran. */
  correctiveEnter: boolean;
  /** pi reported finished after the send — dead on arrival, not acceptance. */
  exited: boolean;
};

/**
 * The acceptance poll (post-send): the submitted prompt flips pi off
 * "idle" (working/blocked/…) or records a turn within the window. When the
 * first window lapses, the incident's manual fix is automated — one
 * corrective `hc keys <address> enter` — and the poll resumes. Accepted
 * after the corrective Enter is still accepted (the race self-healed), but
 * the caller is told so it can surface the hiccup; never accepted fails the
 * spawn (rollback) rather than leaving a silent idle agent.
 */
export async function waitForPromptAcceptance(
  address: string,
  options?: SpawnWaitOptions,
): Promise<PromptAcceptance> {
  const sleep = options?.sleep ?? spawnSleep;
  const intervalMs = options?.intervalMs ?? SPAWN_POLL_INTERVAL_MS;
  const timeoutMs = options?.timeoutMs ?? SPAWN_ACCEPT_TIMEOUT_MS;
  const isAccepted = (terminal: CoreTerminal): boolean =>
    (terminal.status !== null && terminal.status !== "idle") || (terminal.turn !== null && terminal.turn > 0);

  const window = async (): Promise<PromptAcceptance | null> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const terminal = coreGet(address);
      if (terminal !== null) {
        if (terminal.state === "finished") {
          return { accepted: false, correctiveEnter: false, exited: true };
        }
        if (isAccepted(terminal)) {
          return { accepted: true, correctiveEnter: false, exited: false };
        }
      }
      if (Date.now() >= deadline) {
        return null;
      }
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    }
  };

  const first = await window();
  if (first !== null) {
    return first;
  }
  const corrective = shell(["hc", "keys", address, "enter"]);
  const correctiveAttempted = corrective.exitCode === 0;
  const second = await window();
  if (second !== null) {
    // Preserve the fact that the boot race happened (post-Enter acceptance).
    return correctiveAttempted && second.accepted
      ? { ...second, correctiveEnter: true }
      : second;
  }
  return { accepted: false, correctiveEnter: correctiveAttempted, exited: false };
}
