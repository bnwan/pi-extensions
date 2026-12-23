import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { runArgv } from "../src/core";

/**
 * Contract between the shipped `epic-core` skill (pi-config repo — the sibling
 * checkout at ~/projects/pi-config, present on every machine this repo is
 * developed on) and Child C's extension surface in this repo (issue #5,
 * "Tests (red-first)"):
 *
 *   Skill lint: no `pane`/`HERDR_ENV`/`herdr agent` tokens remain except in the
 *   explicit "Differences from epic-next" section; every tool name mentioned in
 *   the skill is registered by the extension.
 *
 * Gating: when the pi-config checkout is missing entirely (a machine without
 * the sibling repo, and no explicit override given) the skill tests SKIP — they
 * describe an artifact that cannot exist there. When pi-config exists but the
 * skill is missing, the "exists" test FAILS (that is the real red). Overrides:
 * `PI_CONFIG_DIR=<path>` pins the checkout location (a miss then FAILS, never
 * skips); `SKIP_SKILL_CONTRACT=1` force-skips.
 */

const EXT_SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const indexSource = readFileSync(join(EXT_SRC_DIR, "index.ts"), "utf8");

const PI_CONFIG_DIR = process.env.PI_CONFIG_DIR ?? join(homedir(), "projects", "pi-config");
const PI_CONFIG_EXPLICIT = process.env.PI_CONFIG_DIR !== undefined;
const SKILL_PATH = join(PI_CONFIG_DIR, "skills", "epic-core", "SKILL.md");

/** Extension-file candidates that may register `merge_and_cleanup` (a real file per machine). */
const MERGE_EXT_CANDIDATES = [join(homedir(), ".pi", "agent", "extensions", "merge-and-cleanup", "index.ts")];

const EPIC_TOOLS = ["epic_check", "epic_next_picks", "epic_spawn", "epic_teardown"] as const;

/** The extension's registered surface, as read from its registration calls (robust to reformatting). */
function registeredSurface(source: string): { tools: string[]; commands: string[] } {
  // registerTool objects carry `name: "<tool>"` within a small window after the
  // call; registerCommand passes the name as the first argument.
  const tools = [...source.matchAll(/pi\.registerTool\(\{[\s\S]{0,160}?name: "([a-z_]+)"/g)].map((m) => m[1]);
  const commands = [...source.matchAll(/pi\.registerCommand\("([a-z-]+)"/g)].map((m) => m[1]);
  return { tools, commands };
}

/**
 * Skill lines annotated with their ```-fence state: a `## ` heading inside a
 * fenced code block is content, not a section boundary.
 */
function fenceAwareSectionLines(text: string): { text: string; fenced: boolean }[] {
  let fenced = false;
  return text.split("\n").map((line) => {
    const entry = { text: line, fenced };
    if (/^\s*```/.test(line)) fenced = !fenced;
    return entry;
  });
}

const { tools: registeredTools, commands: registeredCommands } = registeredSurface(indexSource);

describe("epic-core extension surface (Child C)", () => {
  it("the spawn argv the implementation composes matches the skill's documented shape (Decision 4/10)", () => {
    // Ties the skill's documented `hc run --bg ... -- pi --approve` line to the
    // actual core.ts composition — core.ts cannot silently diverge from the skill.
    const cmd = runArgv({ name: "imp-7", cwd: "/wt/repo-issue-7", argv: ["pi", "--approve"] }).join(" ");
    expect(cmd).toContain("--bg");
    expect(cmd).toContain("--name imp-7");
    expect(cmd).toContain("--cwd /wt/repo-issue-7");
    expect(cmd.endsWith("pi --approve")).toBe(true);
  });

  it("registers exactly the four epic tools with the epic-next names (Decision 2)", () => {
    expect([...registeredTools].sort()).toEqual([...EPIC_TOOLS].sort());
  });

  it("registers the /epic-core-status and /epic-check commands", () => {
    expect(registeredCommands).toContain("epic-core-status");
    expect(registeredCommands).toContain("epic-check");
  });

  it("never registers pane_grid (Decision 4 — panes do not exist on core)", () => {
    expect(indexSource).not.toContain("pane_grid");
  });

  it("requires the core env on the tools' descriptions (HC_SCOPE, not HERDR_ENV)", () => {
    expect(indexSource).toContain("HC_SCOPE");
    expect(indexSource).not.toContain("HERDR_ENV");
  });
});

const SKILL_TESTS_DISABLED =
  process.env.SKIP_SKILL_CONTRACT === "1" || (!existsSync(PI_CONFIG_DIR) && !PI_CONFIG_EXPLICIT);

describe.skipIf(SKILL_TESTS_DISABLED)("the epic-core skill (pi-config)", () => {
  const skill = existsSync(SKILL_PATH) ? readFileSync(SKILL_PATH, "utf8") : null;

  it("exists in the pi-config skills dir (create it there; see issue #5)", () => {
    expect(skill, `missing: ${SKILL_PATH} — the shipped epic-core skill must live in pi-config`).not.toBeNull();
  });

  if (skill === null) return;

  // The "Differences from epic-next" section is the ONLY lint exemption. It is
  // bounded to its own section (fences never forge or hide a boundary);
  // everything before it AND after it is linted against the epic-next tokens.
  const bounds = fenceAwareSectionLines(skill);
  const noteAt = bounds.findIndex((l) => !l.fenced && /^## Differences from epic-next/.test(l.text));
  const nextIdx =
    noteAt === -1 ? -1 : bounds.slice(noteAt + 1).findIndex((l) => !l.fenced && /^## /.test(l.text));
  const prose = noteAt === -1 ? skill : bounds.slice(0, noteAt).map((l) => l.text).join("\n");
  const hasNote = noteAt !== -1;
  const nextAbs = hasNote && nextIdx !== -1 ? noteAt + 1 + nextIdx : -1;
  const differences = hasNote
    ? bounds.slice(noteAt, nextAbs === -1 ? bounds.length : nextAbs).map((l) => l.text).join("\n")
    : "";
  const afterNote = nextAbs === -1 ? "" : bounds.slice(nextAbs).map((l) => l.text).join("\n");
  const linted = prose + afterNote;

  it("has an explicit 'Differences from epic-next' section", () => {
    expect(hasNote).toBe(true);
  });

  it("keeps pane / HERDR_ENV / herdr-agent / herdr-server tokens out of everything except the differences section", () => {
    // `remaining`/`direction` are matched as backticked param names — the plain
    // word "direction" appears verbatim in epic-next's standing-user-direction
    // sentences and must be preserved ("Standing user direction, 2026-11-28").
    const matches =
      linted.match(/\bpane|HERDR_ENV|herdr agent|herdr pane|herdr server|`remaining`|`direction`/gi) ?? [];
    expect(matches, `epic-next mechanics leaked into the epic-core skill: ${JSON.stringify(matches)}`).toEqual([]);
  });

  it("actually explains the pane machinery it dropped inside the differences section", () => {
    expect(differences).toMatch(/\bpane/);
    expect(differences).toMatch(/HERDR_ENV/);
  });

  it("gates on a herdr-core terminal: HC_SCOPE set and hc on PATH", () => {
    expect(skill).toMatch(/test -n "\$\{HC_SCOPE:-\}"/);
    expect(skill).toMatch(/command -v hc/);
  });

  it("spawns the agent with the decided core mechanics (Decision 4 + Decision 10)", () => {
    // The exact argv the tool composes adds --json for output parsing; this
    // asserts the decided command SHAPE (bg core terminal, imp-<n>, cwd, pi
    // with --approve) rather than the byte-for-byte call.
    expect(skill).toMatch(/hc run --bg[^`\n]*--name\s+imp-<n>[^`\n]*--\s+pi --approve/);
  });

  it("documents the orchestrator-in-core start, attach and detach (Decision 6, CALL-6)", () => {
    expect(skill).toMatch(/hc run --on vps --bg --name orchestrator/);
    expect(skill).toMatch(/hc attach vps\/orchestrator/);
    expect(skill).toMatch(/ctrl\+\\/);
  });

  it("monitors and answers agents through the core (hc read / hc send), addressed terminals-not-names", () => {
    expect(skill).toContain("hc read");
    expect(skill).toContain("hc send");
    // The check row's terminal address is authoritative; a name is only unique
    // among live terminals (Decision 7 as amended).
    expect(skill).toMatch(/terminal-field|terminal address/);
  });

  it("mentions every registered tool and command, and nothing unknown", () => {
    for (const name of registeredCommands) {
      if (name === "epic-core-status") continue; // interactive command, not part of the orchestrator flow
      expect(skill, `registered command not documented: ${name}`).toContain(name);
    }
    for (const name of registeredTools) {
      expect(skill, `registered tool not documented: ${name}`).toContain(name);
    }
    // Tool-looking names in the skill must be real registrations — `epic_*`
    // names resolve against this extension; anything else must be a known
    // external tool (merge_and_cleanup, registered by the separate
    // merge-and-cleanup extension the orchestrator calls at merge time).
    const mentioned = new Set(
      [...skill.matchAll(/\b(epic_[a-z_]+|merge_and_cleanup)\b/g)].map((m) => m[1]),
    );
    expect(mentioned.size, "no tool names found in the skill — the contract cannot hold").toBeGreaterThan(0);
    for (const name of mentioned) {
      if (name.startsWith("epic_")) {
        expect(EPIC_TOOLS, `skill mentions a tool this extension never registers: ${name}`).toContain(name);
        continue;
      }
      // merge_and_cleanup — when a merge-and-cleanup extension file is
      // reachable on this machine, verify it registers the tool; on a machine
      // without it, the tool's home is the pi-config wiring (#5) and there is
      // nothing further to assert here (skip, not fail — portability).
      const mergeSource = MERGE_EXT_CANDIDATES.find((path) => existsSync(path));
      if (mergeSource) {
        expect(readFileSync(mergeSource, "utf8"), "merge-and-cleanup must register merge_and_cleanup").toContain(
          'name: "merge_and_cleanup"',
        );
      }
    }
  });

  it("agrees with the pi-config README runbook on the orchestrator start command", () => {
    const readme = existsSync(join(PI_CONFIG_DIR, "README.md"))
      ? readFileSync(join(PI_CONFIG_DIR, "README.md"), "utf8")
      : null;
    if (readme === null) return; // runbook section lives in pi-config; its absence is not this test's concern
    expect(readme).toContain("hc run --on vps --bg --name orchestrator --cwd projects/<repo> -- pi --approve");
    expect(readme).toContain("hc attach vps/orchestrator");
  });
});
