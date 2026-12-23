import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import {
  coreRead,
  findAddress,
  isCoreEnv,
  normalizeStatus,
  parseTerminalGet,
  parseTerminalList,
  runArgv,
  stripAnsi,
} from "../src/core";
import { shell } from "../src/shell";

/**
 * herdr-core (`hc`) adapter tests. Live fixtures were captured from the VPS
 * core during this slice (`hc ls --all` while a probe pi was working / done /
 * blocked, `hc get` of the same terminal, and `hc get` of a killed one); the
 * `synthetic-*.json` fixtures cover edge shapes hand-built from live
 * observations (no `status`, `agent: null`, `hidden_finished` present,
 * nameless terminal, duplicate names across machines).
 */

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

/** Name→issue mapping (Child B/C's `imp-<n>` contract for terminal names). */
const ISSUE_NAME_RE = /^imp-(\d+)$/;

const savedHcScope = process.env.HC_SCOPE;
afterEach(() => {
  if (savedHcScope === undefined) {
    delete process.env.HC_SCOPE;
  } else {
    process.env.HC_SCOPE = savedHcScope;
  }
});

describe("parseTerminalList (hc ls --all)", () => {
  it("parses a live working pi terminal captured from the VPS", () => {
    const terminals = parseTerminalList(fixture("ls-working.json"));
    const probe = terminals.find((t) => t.address === "vps/t7");
    expect(probe).toEqual({
      address: "vps/t7",
      name: "imp-1",
      cwd: "/home/ben/projects/markky",
      state: "live",
      status: "working",
      turn: 0,
      agent: "pi",
      exit_code: null,
      labels: null,
    });
  });

  it("parses the blocked capture (pi without --approve blocks on its dialog)", () => {
    const terminals = parseTerminalList(fixture("ls-blocked.json"));
    const blocked = terminals.find((t) => t.address === "vps/t8");
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.state).toBe("live");
    expect(blocked?.turn).toBe(0);
  });

  it("tolerates a finished terminal without status (exit_code + reason only)", () => {
    const terminals = parseTerminalList(fixture("ls-done.json"));
    const finished = terminals.find((t) => t.address === "vps/t4");
    expect(finished).toEqual({
      address: "vps/t4",
      name: "pi-markky",
      cwd: "/home/ben/projects/markky",
      state: "finished",
      status: null,
      turn: 1,
      agent: "pi",
      exit_code: 0,
      labels: null,
    });
  });

  it("tolerates a live terminal with no status at all (plain running program)", () => {
    const terminals = parseTerminalList(fixture("synthetic-no-status.json"));
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toEqual({
      address: "t5",
      name: "fixture-probe",
      cwd: "/tmp",
      state: "live",
      status: null,
      turn: 0,
      agent: "sleep",
      exit_code: null,
      labels: null,
    });
  });

  it("tolerates agent: null and a nameless terminal (missing identity fields)", () => {
    const terminals = parseTerminalList(fixture("synthetic-agent-null.json"));
    expect(terminals).toHaveLength(2);
    expect(terminals[0].agent).toBe(null);
    expect(terminals[0].name).toBe("pi-x");
    expect(terminals[1].name).toBe(null);
    expect(terminals[1].agent).toBe(null);
  });

  it("does not choke on hidden_finished being present", () => {
    const terminals = parseTerminalList(fixture("synthetic-hidden-finished.json"));
    expect(terminals).toHaveLength(1);
    expect(terminals[0].address).toBe("t3");
  });

  it("drops records without an address or with an unknown state", () => {
    const output = JSON.stringify({
      terminals: [
        { name: "orphan", state: "live", status: "idle" },
        { address: "t1", state: "zombie" },
        { address: "t2", state: "live", status: "done" },
      ],
    });
    const terminals = parseTerminalList(output);
    expect(terminals.map((t) => t.address)).toEqual(["t2"]);
  });

  it("returns [] when the result has no terminals array", () => {
    expect(parseTerminalList(JSON.stringify({ hidden_finished: 0 }))).toEqual([]);
  });

  it("throws a clear error on malformed JSON", () => {
    expect(() => parseTerminalList("not json")).toThrow(/Failed to parse.*hc ls --all/i);
  });
});

describe("parseTerminalGet (hc get)", () => {
  it("flattens the nested status object captured from the VPS", () => {
    const terminal = parseTerminalGet(fixture("get-nested-status.json"));
    expect(terminal).toEqual({
      address: "vps/t7",
      name: "imp-1",
      cwd: "/home/ben/projects/markky",
      state: "live",
      status: "done",
      turn: 1,
      agent: "pi",
      exit_code: null,
      labels: { "herdr.seen": "0" },
    });
  });

  it("parses a finished terminal (status null, no foreground program)", () => {
    const terminal = parseTerminalGet(fixture("get-finished.json"));
    expect(terminal).toEqual({
      address: "vps/t4",
      name: "pi-markky",
      cwd: "/home/ben/projects/markky",
      state: "finished",
      status: null,
      turn: 1,
      agent: null,
      exit_code: 0,
      labels: { "herdr.seen": "1" },
    });
  });

  it("returns null when the terminal is not found (non-record output)", () => {
    expect(parseTerminalGet('{"error":{"kind":"not_found"}}')).toBe(null);
  });

  it("tolerates a labels object with non-string values (string values are kept)", () => {
    const terminal = parseTerminalGet(
      JSON.stringify({
        address: "t6",
        name: "imp-3",
        state: "live",
        labels: { epic: "1", issue: "3", broken: 7, empty: "" },
      }),
    );
    expect(terminal?.labels).toEqual({ epic: "1", issue: "3", empty: "" });
  });

  it("reports labels: null for an empty labels object", () => {
    const terminal = parseTerminalGet(
      JSON.stringify({ address: "t6", name: "imp-3", state: "live", labels: {} }),
    );
    expect(terminal?.labels).toBe(null);
  });

  it("throws a clear error on malformed JSON", () => {
    expect(() => parseTerminalGet("garbage")).toThrow(/Failed to parse.*hc get/i);
  });
});

describe("normalizeStatus — one normalizer serves both status shapes", () => {
  it("passes a flat status through (hc ls --all shape)", () => {
    expect(normalizeStatus("done")).toBe("done");
    expect(normalizeStatus("working")).toBe("working");
  });

  it("takes .state out of the nested object (hc get shape)", () => {
    expect(normalizeStatus({ app: "pi", state: "done" })).toBe("done");
  });

  it("returns null for null, a nested object without state, and non-strings", () => {
    expect(normalizeStatus(null)).toBe(null);
    expect(normalizeStatus({ app: "pi" })).toBe(null);
    expect(normalizeStatus(42)).toBe(null);
    expect(normalizeStatus(undefined)).toBe(null);
  });

  it("both shapes of the same captured terminal normalize to one string", () => {
    const fromLs = parseTerminalList(fixture("ls-done.json")).find(
      (t) => t.address === "vps/t7",
    );
    const fromGet = parseTerminalGet(fixture("get-nested-status.json"));
    expect(fromLs?.status).toBe("done");
    expect(fromGet?.status).toBe("done");
    expect(fromLs?.status).toBe(fromGet?.status);
  });
});

describe("runArgv — machine flag on run only", () => {
  it("includes --on when a machine is given", () => {
    const argv = runArgv({
      name: "imp-2",
      cwd: "/home/ben/projects/pi-extensions-issue-2",
      argv: ["pi", "--approve"],
      machine: "vps",
    });
    expect(argv).toEqual([
      "hc",
      "run",
      "--bg",
      "--on",
      "vps",
      "--json",
      "--name",
      "imp-2",
      "--cwd",
      "/home/ben/projects/pi-extensions-issue-2",
      "--",
      "pi",
      "--approve",
    ]);
  });

  it("omits --on entirely when no machine is given (local core)", () => {
    const argv = runArgv({ name: "imp-2", cwd: "/tmp/wt", argv: ["pi", "--approve"] });
    expect(argv).not.toContain("--on");
    expect(argv).toEqual(["hc", "run", "--bg", "--json", "--name", "imp-2", "--cwd", "/tmp/wt", "--", "pi", "--approve"]);
  });
});

describe("findAddress — terminal name → address resolution", () => {
  // Fixture order is deliberately REMOTE-FIRST: vps/t9 (imp-1) sorts before the
  // local t5 (imp-1), so these tests catch a resolver that would return a
  // remote terminal when targeting the local core (and vice versa).
  const terminals = parseTerminalList(fixture("synthetic-duplicate-names.json"));

  it("resolves a duplicate name to the machine-filtered address (first match)", () => {
    expect(findAddress(terminals, "imp-1", "vps")).toBe("vps/t9");
  });

  it("matches on the <machine>/ address prefix for the queried machine", () => {
    // "t5" is a local terminal — it never matches the vps filter even though
    // its name duplicates one on the VPS.
    expect(findAddress(terminals, "imp-2", "vps")).toBe(null);
  });

  it("constrains omitted machine to the LOCAL core (unprefixed addresses only)", () => {
    // Consistent with coreRun: omitted machine = local core, so a remote
    // terminal that sorts first must be skipped even though a local match exists.
    expect(findAddress(terminals, "imp-1")).toBe("t5");
    expect(findAddress(terminals, "imp-2")).toBe("t2");
  });

  it("returns null for an unknown name", () => {
    expect(findAddress(terminals, "imp-missing")).toBe(null);
    expect(findAddress(terminals, "imp-missing", "vps")).toBe(null);
  });
});

describe("name→issue mapping contract (agents are named imp-<n> per Decision 3)", () => {
  const fromLs = parseTerminalList(fixture("ls-done.json"));

  it("maps imp-<n> terminal names to their issue numbers", () => {
    const probe = fromLs.find((t) => t.address === "vps/t7");
    const named = probe?.name?.match(ISSUE_NAME_RE);
    expect(named?.[1]).toBe("1");
  });

  it("rejects non-agent names and hyphenated suffixes", () => {
    for (const name of ["pi-2048", "pi-markky", "imp-1b", "imp-x"]) {
      expect(ISSUE_NAME_RE.test(name)).toBe(false);
    }
  });
});

describe("stripAnsi (coreRead output hygiene)", () => {
  it("strips CSI color sequences", () => {
    expect(stripAnsi("\x1B[31mred\x1B[0m text")).toBe("red text");
  });

  it("strips OSC sequences (window title)", () => {
    expect(stripAnsi("\x1B]0;my title\x07body")).toBe("body");
    expect(stripAnsi("\x1B]8;;http://x\x1B\\link\x1B]8;;\x1B\\")).toBe("link");
  });

  it("leaves plain text unchanged", () => {
    expect(stripAnsi("  plain ✓ output\nline 2")).toBe("  plain ✓ output\nline 2");
  });
});

describe("coreRead line bounds", () => {
  it("rejects non-integer and negative line counts loudly instead of an empty read", () => {
    expect(() => coreRead("vps/t7", Number.NaN)).toThrow(/lines/);
    expect(() => coreRead("vps/t7", -1)).toThrow(/lines/);
    expect(() => coreRead("vps/t7", 2.5)).toThrow(/lines/);
  });
});

describe("isCoreEnv — HC_SCOPE gate (Decision 7 as amended)", () => {
  it("is false when HC_SCOPE is unset (a Mac herdr TUI session must be refused)", () => {
    delete process.env.HC_SCOPE;
    expect(isCoreEnv()).toBe(false);
  });

  const hcAvailable = shell(["hc", "--version"]).exitCode === 0;
  it.skipIf(!hcAvailable)("is true when HC_SCOPE is set and hc responds", () => {
    process.env.HC_SCOPE = "probe";
    expect(isCoreEnv()).toBe(true);
  });
});
