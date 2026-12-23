import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export type GitWorktree = {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  detached: boolean;
};

export function parseGitWorktreeList(output: string): GitWorktree[] {
  const normalized = output.trim();
  if (!normalized) {
    return [];
  }

  const blocks = normalized
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean);

  return blocks.map((block) => {
    const entry: GitWorktree = {
      path: "",
      head: "",
      branch: null,
      bare: false,
      detached: false,
    };

    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        entry.path = line.slice("worktree ".length);
        continue;
      }
      if (line.startsWith("HEAD ")) {
        entry.head = line.slice("HEAD ".length);
        continue;
      }
      if (line.startsWith("branch refs/heads/")) {
        entry.branch = line.slice("branch refs/heads/".length);
        continue;
      }
      if (line === "bare") {
        entry.bare = true;
        continue;
      }
      if (line === "detached") {
        entry.detached = true;
      }
    }

    return entry;
  });
}

/**
 * Parse `owner/repo` from a git remote URL (ssh or https, with or without .git).
 * Returns null when the URL does not look like a GitHub remote.
 */
export function parseOwnerRepo(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return null;
  }
  const match = trimmed.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/);
  if (!match) {
    return null;
  }
  const [, owner, repo] = match;
  if (!owner || !repo || owner === "git@github.com") {
    return null;
  }
  return `${owner}/${repo}`;
}

/**
 * Extract an issue number from a branch name like `markky/issue-866`,
 * `issue-866`, or `issue-866-slug`. `issue-<n>` must start a branch segment
 * so names like `feature/anti-issue-42` are NOT matched.
 */
export function issueFromBranch(branch: string): number | null {
  const match = branch.match(/(?:^|\/)issue-(\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * Extract an issue number from a worktree path like `../markky-issue-866`.
 * Paths use the `<repo>-issue-<n>` shape, so a leading `-` is accepted here.
 */
export function issueFromWorktreePath(path: string): number | null {
  const match = path.match(/(?:^|\/|-)issue-(\d+)/);
  return match ? Number(match[1]) : null;
}

/** Issue branch name per the epic-next skill: `<repo>/issue-<n>`. */
export function buildIssueBranch(repoName: string, issue: number): string {
  return `${repoName}/issue-${issue}`;
}

/**
 * Issue worktree path per the epic-next skill: sibling `<repo>-issue-<n>` of
 * the repo root — RESOLVED (no `..` segment) so it compares equal to the
 * paths herdr and `git worktree list` report.
 */
export function buildIssueWorktreePath(repoRoot: string, repoName: string, issue: number): string {
  return resolve(repoRoot, "..", `${repoName}-issue-${issue}`);
}

/** Repository name from its root path. */
export function repoNameFromRoot(repoRoot: string): string {
  return basename(repoRoot);
}

/**
 * The MAIN repo's root from `git rev-parse --git-common-dir`. A shared core
 * serves every worktree, so an orchestrator sitting in an issue worktree
 * still resolves its repo's sibling `<repo>-issue-<n>` layout — which is
 * keyed off the main root, not the worktree it happens to be in.
 * For a normal repo `git-common-dir` resolves to `<root>/.git`; for a linked
 * worktree it resolves to `<mainRoot>/.git`; a bare repo's common dir IS the
 * repo directory, returned as-is (no orchestrators run there). Limitation:
 * a repo with a separate git dir (`--separate-git-dir`) is not normalized —
 * its common dir is not `<root>/.git`, so the bare branch would return the
 * git dir; no supported flow runs an orchestrator in such a checkout.
 * (`git rev-parse` runs with `cwd` as its working directory — the path it
 * prints is relative to that same cwd, so resolving against `cwd` is exact
 * for every output form: `.git`, `../../.git`, or absolute.)
 */
/**
 * Whether a terminal's cwd IS the worktree (or a subdirectory of it, modulo
 * a trailing slash or physical/logical aliasing) — the ONE predicate both
 * attribution (issueFromTerminalCwd) and teardown's stop guard use, so
 * "attributable in the check" and "stoppable in teardown" can never disagree
 * about a live agent's worktree (round 5 MAJOR).
 */
export function cwdIsWorktree(cwd: string, worktree: string): boolean {
  const trimmed = cwd.replace(/\/+$/, "");
  const expected = worktree.replace(/\/+$/, "");
  if (trimmed === "") {
    return false;
  }
  if (trimmed === expected) {
    return true;
  }
  if (trimmed.startsWith(`${expected}/`)) {
    return true;
  }
  try {
    // Aliasing AND a subdirectory can combine (macOS: a physical cwd under a
    // logical worktree) — the same dir-or-subdir rule applies to the real
    // paths.
    const physicalCwd = realpathSync(trimmed);
    const physicalWorktree = realpathSync(expected);
    if (physicalCwd === physicalWorktree || physicalCwd.startsWith(`${physicalWorktree}/`)) {
      return true;
    }
  } catch {
    // One side does not exist (or realpath failed) — the string comparisons
    // above are the verdict.
  }
  return false;
}

export function mainRepoRootFromCommonDir(commonDir: string, cwd: string): string {
  const resolved = resolve(cwd, commonDir);
  return basename(resolved) === ".git" ? dirname(resolved) : resolved;
}

/**
 * One main-root resolution shared by create (spawn), attribute (check +
 * pipeline) and destroy (teardown) — the three must never disagree about
 * where `<repo>-issue-<n>` worktrees live, or an orchestrator sitting in an
 * issue worktree would spawn into a location the checker cannot attribute
 * (a "free" issue that is actually in flight → double spawn).
 */
export function mainRepoRoot(shell: (cmd: string[]) => string, cwd: string): string {
  return mainRepoRootFromCommonDir(shell(["git", "rev-parse", "--git-common-dir"]), cwd);
}

/**
 * Which of THIS repo's issues (if any) a core terminal at `cwd` belongs to.
 * `hc ls --all` spans every machine AND every project, so a terminal is only
 * attributed to an issue when its cwd IS this repo's issue worktree — the
 * exact path `buildIssueWorktreePath` resolves (`spawn` runs every agent
 * there, and teardown's guard keys on it). A foreign repo's `imp-<n>`
 * terminal, or one whose cwd is unreportable, is never attributed (fail
 * closed — a false "in flight" silently suppresses a pick).
 */
export function issueFromTerminalCwd(cwd: string, mainRoot: string, repoName: string): number | null {
  const root = mainRoot.replace(/\/+$/, "");
  if (cwd === "" || cwd.replace(/\/+$/, "") === root) {
    return null;
  }
  // Round 7/8 extraction: the FIRST path segment of the terminal's cwd under
  // the root's PARENT — the sibling-worktree slot spawn writes into. A parent
  // directory named `issue-<n>` elsewhere on the path cannot hijack the
  // number, and a worktree subdirectory ("markky-4/src") extracts from its
  // first segment. The main root and hc's reported cwd can be in different
  // forms (physical vs logical — `git` resolves symlinks, `hc` reports what
  // it was launched with), so both are tried; every candidate is confirmed
  // with cwdIsWorktree, so a foreign layout still fails closed.
  const trimmed = cwd.replace(/\/+$/, "");
  // Both path forms of each side (realpath resolves symlinks; the reported
  // form is what hc/git were given). Every candidate is confirmed with
  // cwdIsWorktree, so a foreign layout still fails closed.
  const candidateRoots = [root];
  try {
    const real = realpathSync(root);
    // Widen to the physical root only when the root's PARENT aliases (like
    // /var → /private/var) — realpathSync(dirname(root)) must equal dirname(real).
    // A symlinked FINAL component redirects dirname(real) into another tree,
    // where `<repoName>-issue-<n>` slots are foreign (spawn never created them)
    // and mining them would attribute false "in flight" state (round 9).
    if (real !== root && realpathSync(dirname(root)) === dirname(real)) {
      candidateRoots.push(real);
    }
  } catch {
    // The root is not resolvable on this machine — the logical form only.
  }
  const candidateCwds = [trimmed];
  try {
    const real = realpathSync(trimmed);
    if (real !== trimmed) {
      candidateCwds.push(real);
    }
  } catch {
    // The cwd does not exist (worktree pruned mid-check) — the logical form.
  }
  for (const candidateRoot of candidateRoots) {
    const parent = dirname(candidateRoot).replace(/\/+$/, "");
    const prefix = parent === "/" ? "" : parent; // filesystem root: avoid a "//" prefix
    for (const candidateCwd of candidateCwds) {
      const rel = candidateCwd.startsWith(`${prefix}/`)
        ? candidateCwd.slice(prefix.length + 1)
        : null;
      if (rel === null) {
        continue;
      }
      const issue = issueFromWorktreePath(rel.split("/")[0]);
      if (issue === null) {
        continue;
      }
      const expected = buildIssueWorktreePath(candidateRoot, repoName, issue);
      if (cwdIsWorktree(cwd, expected)) {
        return issue;
      }
    }
  }
  return null;
}
