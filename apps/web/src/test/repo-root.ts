import { basename, dirname, resolve } from "node:path";

/**
 * Repo root resolver for tests that read files outside the app
 * workspace (supabase migrations/checks). Vitest runs with cwd
 * `apps/web` in the monorepo, while the SQL lives at `<repo>/supabase`.
 * When the suite is run from the repo root (legacy/local), it already
 * points at the root.
 */
export function repoRoot(cwd: string = process.cwd()): string {
  if (basename(cwd) === "web" && basename(dirname(cwd)) === "apps") {
    return resolve(cwd, "../..");
  }
  return cwd;
}
