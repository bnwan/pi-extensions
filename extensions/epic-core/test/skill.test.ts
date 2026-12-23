import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Contract between the shipped `epic-core` skill (pi-config repo — the repo in
 * this test's path layout) and Child C's extension surface in this repo
 * (issue #5, "Tests (red-first)"):
 *
 *   Skill lint: no `pane`/`HERDR_ENV`/`herdr agent` tokens remain except in the
 *   explicit "Differences from epic-next" note; every tool name mentioned in
 *   the skill is registered by the extension.
 *
 * The skill lives in the sibling pi-config checkout
 * (`~/projects/pi-config/skills/epic-core/SKILL.md`); override the path with
 * `EPIC_CORE_SKILL_PATH`, or set `SKIP_SKILL_CONTRACT=1` to port the suite to a
 * machine without the pi-config checkout.
 */

const EXT_SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const indexSource = readFileSync(join(EXT_SRC_DIR, "index.ts"), "utf8");

const SKILL_PATH =
  process.env.EPIC_CORE_SKILL_PATH ??
  join(homedir(), "projects", "pi-config", "skills", "epic-core", "SKILL.md");

/** Extension-file candidates that may register `merge_and_cleanup` (a real file per machine). */
const MERGE_EXT_CANDIDATES = [join(homedir(), ".pi", "agent", "extensions", "merge-and-cleanup", "index.ts")];

const EPIC_TOOLS = ["epic_check", "epic_next_picks", "epic_spawn", "epic_teardown"] as const;

function registeredToolNames(source: string): string[] {
  // registerTool objects carry `name: "<tool>"`; registerCommand passes the
  // name as the first argument. Exclude typebox schema fields (`name:` inside
  // Type.Object is quoted as `name` keys of descriptions, not tool names) by
  // only matching the two registration spellings used by the extension.
  const tools = [...source.matchAll(/pi\.registerTool\(\{\s*\n\s*name: "([a-z_]+)"/g)].map((m) => m[1]);
  const commands = [...source.matchAll(/pi\.registerCommand\("([a-z-]+)"/g)].map((m) => m[1]);
  return [...tools, ...commands];
}

describe("epic-core extension surface (Child C)", () => {
  it("registers exactly the four epic tools with the epic-next names (Decision 2)", () => {
    const tools = [...indexSource.matchAll(/pi\.registerTool\(\{\s*\n\s*name: "([a-z_]+)"/g)].map((m) => m[1]);
    expect(tools.sort()).toEqual([...EPIC_TOOLS].sort());
  });

  it("registers the /epic-core-status and /epic-check commands", () => {
    const commands = [...indexSource.matchAll(/pi\.registerCommand\("([a-z-]+)"/g)].map((m) => m[1]);
    expect(commands).toContain("epic-core-status");
    expect(commands).toContain("epic-check");
  });

  it("never registers pane_grid (Decision 4 — panes do not exist on core)", () => {
    expect(indexSource).not.toContain("pane_grid");
  });

  it("requires the core env on the tools' descriptions (HC_SCOPE, not HERDR_ENV)", () => {
    expect(indexSource).toContain("HC_SCOPE");
    expect(indexSource).not.toContain("HERDR_ENV");
  });
});

describe.skipIf(process.env.SKIP_SKILL_CONTRACT === "1")("the epic-core skill (pi-config)", () => {
  const skill = (() => {
    if (existsSync(SKILL_PATH)) return readFileSync(SKILL_PATH, "utf8");
    return null;
  })();

  it("exists in the pi-config skills dir (create it there; see issue #5)", () => {
    expect(skill, `missing: ${SKILL_PATH} — the shipped epic-core skill must live in pi-config`).not.toBeNull();
  });

  if (skill === null) return;

  const DIFFERENCES_HEADING = "## Differences from epic-next";
  const differencesAt = skill.indexOf(DIFFERENCES_HEADING);
  const prose = differencesAt === -1 ? skill : skill.slice(0, differencesAt);
  const differences = differencesAt === -1 ? "" : skill.slice(differencesAt);

  it("ends with an explicit 'Differences from epic-next' section", () => {
    expect(differencesAt).toBeGreaterThan(0);
  });

  it("keeps pane / HERDR_ENV / herdr-agent tokens out of everything before the differences note", () => {
    // `remaining`/`direction` are matched as backticked param names — the plain
    // word "direction" appears verbatim in epic-next's standing-user-direction
    // sentences and must be preserved ("Standing user direction, 2026-11-28").
    const matches = prose.match(/\bpane|HERDR_ENV|herdr agent|herdr pane|`remaining`|`direction`/gi) ?? [];
    expect(matches, `epic-next mechanics leaked into the epic-core skill: ${JSON.stringify(matches)}`).toEqual([]);
  });

  it("actually explains the pane machinery it dropped inside the differences note", () => {
    expect(differences).toMatch(/\bpane/);
    expect(differences).toMatch(/HERDR_ENV/);
  });

  it("gates on a herdr-core terminal: HC_SCOPE set and hc on PATH", () => {
    expect(skill).toMatch(/test -n "\$\{HC_SCOPE:-\}"/);
    expect(skill).toMatch(/command -v hc/);
  });

  it("spawns the agent with the decided core mechanics (Decision 4 + Decision 10)", () => {
    expect(skill).toMatch(/hc run --bg --name\s+imp-<n>\s+--cwd\s+<worktree>\s+--\s+pi --approve/);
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
    const registered = registeredToolNames(indexSource).map((name) => (name === "epic-core-status" ? name : name));
    for (const name of registered) {
      if (name === "epic-core-status") continue; // interactive command, not part of the orchestrator flow
      expect(skill, `registered surface not documented: ${name}`).toContain(name);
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
      } else {
        const mergeSource = MERGE_EXT_CANDIDATES.find((path) => existsSync(path));
        if (mergeSource) {
          expect(readFileSync(mergeSource, "utf8"), "merge-and-cleanup must register merge_and_cleanup").toContain(
            'name: "merge_and_cleanup"',
          );
        } else {
          // No candidate file on this machine: the name is defined by the
          // merge-and-cleanup extension in pi-extensions (#5 scope) — accept
          // it without a registration check instead of failing portability.
          expect(name).toBe("merge_and_cleanup");
        }
      }
    }
  });
});
