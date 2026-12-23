import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * spawn + teardown shell-call tests. Per the issue's amendment: fixture-based
 * records (from test/core.test.ts's captured fixtures) plus a small mock
 * harness around shell.ts that records argv sequences — no real git/hc/gh is
 * ever invoked. vitest mocks the resolved src/shell.ts module, so every
 * importer (core.ts, spawn.ts, check.ts, git commands) routes through the
 * harness.
 */
const harness = vi.hoisted(() => {
  type Reply = { stdout: string; stderr: string; exitCode: number };
  type Responder = { match: (cmd: string[]) => boolean; reply: (cmd: string[]) => Reply };
  type Call = { cmd: string[]; cwd: string | undefined };

  const calls: Call[] = [];
  let responders: Responder[] = [];

  function reset(): void {
    calls.length = 0;
    responders = [];
  }

  function respond(match: Responder["match"], reply: Responder["reply"]): void {
    responders.push({ match, reply });
  }

  function run(cmd: string[], cwd: string | undefined): Reply {
    calls.push({ cmd, cwd });
    for (const responder of responders) {
      if (responder.match(cmd)) return responder.reply(cmd);
    }
    return { stdout: "", stderr: `unmatched command: ${cmd.join(" ")}`, exitCode: 1 };
  }

  return {
    calls,
    respond,
    reset,
    run,
    ok: (stdout = ""): Reply => ({ stdout, stderr: "", exitCode: 0 }),
    fail: (stderr = "boom"): Reply => ({ stdout: "", stderr, exitCode: 1 }),
  };
});

vi.mock("../src/shell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shell")>();
  return {
    ...actual,
    shell: (cmd: string[], cwd?: string) => harness.run(cmd, cwd),
    shellOrThrow: (cmd: string[], cwd?: string) => {
      const result = harness.run(cmd, cwd);
      if (result.exitCode !== 0) {
        throw new Error(`Command failed: ${cmd.join(" ")}\n${result.stderr || result.stdout}`);
      }
      return result.stdout;
    },
  };
});

const REPO_ROOT = "/repo";
const savedHcScope = process.env.HC_SCOPE;

beforeEach(() => {
  harness.reset();
  // The test core env: HC_SCOPE set + hc answers --version (isCoreEnv's gate).
  process.env.HC_SCOPE = "test-core";
  harness.respond((cmd) => cmd[0] === "hc" && cmd[1] === "--version", () => harness.ok("hc 0.1.23"));
});

afterEach(() => {
  if (savedHcScope === undefined) {
    delete process.env.HC_SCOPE;
  } else {
    process.env.HC_SCOPE = savedHcScope;
  }
});

import { spawnPick } from "../src/spawn";

describe("spawnPick — env gate (Decision 7 as amended: refuse outside a core terminal)", () => {
  it("refuses when HC_SCOPE is unset instead of silently driving a core", async () => {
    delete process.env.HC_SCOPE;
    await expect(spawnPick({ issue: 7, cwd: REPO_ROOT })).rejects.toThrow(
      /requires running inside a herdr core terminal/i,
    );
  });
});
