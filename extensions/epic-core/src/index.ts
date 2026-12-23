import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { coreLs, isCoreEnv } from "./core";

/**
 * Minimal epic-core extension surface (issue #2): only a `/epic-core-status`
 * command printing the core-env detection and the live terminal count, so the
 * extension loads on the VPS pi for fixture capture. The four tools
 * (epic_next_picks / epic_spawn / epic_check / epic_teardown on herdr-core)
 * arrive in Children B and C.
 */
export default function epicCoreApplication(pi: ExtensionAPI) {
  pi.registerCommand("epic-core-status", {
    description: "Show herdr-core (hc) status: env detection + live terminal count",
    handler: async (_args, ctx) => {
      const lines: string[] = [];
      if (!isCoreEnv()) {
        // Decision 7 as amended: HC_SCOPE must be present — a session outside
        // a core terminal is refused, never silently driven against a remote core.
        lines.push("core env: no — HC_SCOPE unset or hc missing; not driving a core.");
      } else {
        lines.push("core env: yes (HC_SCOPE set, hc responds)");
        try {
          const terminals = coreLs();
          const live = terminals.filter((t) => t.state === "live").length;
          lines.push(`terminals: ${live} live, ${terminals.length} total (--all)`);
        } catch (error) {
          lines.push(`terminals: read failed — ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
