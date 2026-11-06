/**
 * Resolve the project root an epic-tool call should operate on.
 *
 * The tools default to the session's working directory, but a session may be
 * started outside the repo being coordinated (e.g. herdr launched from home).
 * Every tool therefore accepts an optional `project_dir` override that is
 * passed straight to the underlying gh/git/herdr shell calls.
 */
export type ProjectDirParams = { project_dir?: string };

export function resolveProjectDir(params: ProjectDirParams, defaultCwd: string): string {
  const dir = params.project_dir?.trim();
  return dir ? dir : defaultCwd;
}
