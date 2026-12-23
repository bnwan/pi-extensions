export type OpenPR = {
  number: number;
  headRefName: string;
  title: string;
  assignees: string[];
};

export type OpenIssue = {
  number: number;
  title: string;
  body: string | null;
  state: string;
  labels: string[];
  assignees: string[];
};

export type InFlightIssue = {
  number: number;
  reason: string;
};

export type CandidateInput = {
  number: number;
  title: string;
  files: string[];
  blockedBy: number[];
};

export type BlockedEntry = {
  number: number;
  title: string;
  waitsOn: number[];
};

export type ReadyEntry = {
  number: number;
  title: string;
  highRisk: boolean;
  filesDetected: boolean;
};

export type Pick = {
  number: number;
  title: string;
  files: string[];
  unblocks: number[];
  highRisk: boolean;
  filesDetected: boolean;
};

export type PicksResult = {
  blocked: BlockedEntry[];
  inFlight: InFlightIssue[];
  ready: ReadyEntry[];
  picks: Pick[];
};

export type SpawnRecord = {
  issue: number;
  agent: string;
  worktree: string;
  branch: string;
  /** The spawned agent's herdr-core terminal address (null when not yet resolved). */
  terminal: string | null;
  gate: boolean;
  spawnedAt: string;
};

export type CheckTerminalRow = {
  /** The terminal's name (`imp-<n>` for epic-spawned agents); null when nameless. */
  name: string | null;
  /** The address every later lifecycle call must use (never the name). */
  address: string;
  state: "live" | "finished";
  /**
   * The resolved status: the raw one for live terminals, the explicit
   * `finished(exit N)` outcome for finished ones (Decision 8 + amendment).
   */
  status: string | null;
  /** The terminal's turn at `hc ls` time (extras lose nothing in the report). */
  turn: number | null;
  /** Terminal labels (`hc get`) when hc reports them; null otherwise. */
  labels: Record<string, string> | null;
};

export type CheckRow = {
  issue: number;
  agent: string | null;
  status: string | null;
  /** The agent's herdr-core terminal address (epic-next's CheckRow carried a pane id). */
  terminal: string | null;
  turn: number | null;
  worktree: string | null;
  branch: string | null;
  pr: number | null;
  /**
   * Terminal labels from `hc get` when present (`epic=`, `issue=` — Decision
   * 8), so the orchestrator can map a terminal to its epic without the name
   * regex when the name was customized. Surfaced only on finished rows (check
   * calls `coreGet` only for those); null otherwise.
   */
  labels: Record<string, string> | null;
  /**
   * Every attributed terminal for the issue, ordered owner-first by
   * significance (working > blocked > live-other > finished, then turn desc,
   * then address asc): terminals[0] is the row owner — the rest surface
   * their own resolved state (and labels) without overwriting the owner.
   */
  terminals: CheckTerminalRow[];
};
