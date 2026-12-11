/**
 * Regression guard (S1 follow-up): SSR-rendered pages must not format COP
 * with the runtime-locale-dependent `formatCurrency`.
 *
 * The signup page shipped `formatCurrency(price, "COP")` once: the Node
 * server (en-US) rendered "COP 90,000" while an es-CO browser rendered
 * "$ 90.000" for the same node, aborting hydration on every load. The
 * deterministic formatter for customer-facing COP is `formatCop`
 * (pinned es-CO locale, NBSP trimmed).
 *
 * This scan fails if any server-rendered page (auth, marketing, dashboard
 * pages) calls formatCurrency with a COP argument. Lib code and tests are
 * out of scope: the guard is about what reaches the HTML payload.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = join(process.cwd(), "src");

/** Pages that React server-renders (and therefore hydrate). */
const PAGE_GLOB_DIRS = ["app"];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else if (/\.tsx?$/.test(entry) && !entry.includes(".test.")) out.push(full);
  }
  return out;
}

const COP_FORMAT_CALL =
  /formatCurrency\(\s*[^)]*,\s*["']COP["']\s*\)/;

describe("SSR pages format COP with the locale-pinned formatter", () => {
  const offenders: string[] = [];
  for (const base of PAGE_GLOB_DIRS) {
    for (const file of walk(join(srcDir, base))) {
      if (!/(^|\/)(page|layout)\.tsx?$/.test(file)) continue;
      const source = readFileSync(file, "utf8");
      if (COP_FORMAT_CALL.test(source)) {
        offenders.push(relative(srcDir, file));
      }
    }
  }

  it("no page renders COP through locale-dependent formatCurrency", () => {
    expect(offenders).toEqual([]);
  });
});
