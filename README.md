# pi-extensions

Monorepo for Pi extensions.

## Workspace layout

- `extensions/*` — extension packages
- `scripts/` — development helpers
- `docs/` — design and implementation docs

## Current extensions

- `implement-issue` — global `/implement-issue <issue-number>` workflow extension
- `epic-next` — tools (`epic_next_picks`, `epic_spawn`, `epic_check`, `epic_teardown`) + `/epic-check` command backing the `epic-next` orchestrator skill: live state sync, parallel-safe pick computation, living-plan-comment patching, visible herdr agent spawns with equal-width pane math, and post-merge teardown
- `epic-core` — the same four tools + `/epic-check` + `/epic-core-status` on **herdr-core** (`hc` / core terminals instead of the herdr TUI): same tool names and picks contract as `epic-next` (never load both in one pi); backs the `epic-core` skill so epic children run on a VPS core and are visible/answerable from the Herdr phone app

## Development

Install dependencies:

```bash
bun install
```

Run tests:

```bash
bun run test       # per-package vitest via the workspace filter
```

(Plain `bun test` fails at the root: the suites are vitest and use vitest-only APIs
like `vi.hoisted`.)

Run type checks:

```bash
bun run typecheck
```

## Linking an extension into Pi

```bash
./scripts/link-extension.sh implement-issue
pi
/reload
```
