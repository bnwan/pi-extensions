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
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
};

/**
 * Stop a spawned agent terminal: kill → poll → rm (epic #1 amendment: hc rm
 * removes only FINISHED terminals, so callers poll hc get until state flips).
 * Implementation pending (TDD — cycle: rollback after a successful hc run).
 */
export async function stopTerminal(address: string, _options?: StopTerminalOptions): Promise<string[]> {
  throw new Error(`stopTerminal: implementation pending (TDD) for ${address}`);
}

/** Set labels on a terminal (`hc label <t> k=v...`; `k=` removes). */
export function coreLabel(address: string, labels: string[]): void {
  shellOrThrow(["hc", "label", address, ...labels]);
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
