import { basename, dirname, resolve } from 'node:path';

/**
 * Repo root resolver for tests that read files outside the app workspace
 * (`supabase/*`, `docs/*`). Vitest runs with cwd `apps/admin` in the
 * monorepo; from the repo root the cwd already points at the root.
 */
export function repoRoot(cwd: string = process.cwd()): string {
  if (basename(cwd) === 'admin' && basename(dirname(cwd)) === 'apps') {
    return resolve(cwd, '../..');
  }
  return cwd;
}
