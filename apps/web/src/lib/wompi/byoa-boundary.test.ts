/**
 * Server-only boundary of `byoa-config` (getWompiSecrets).
 *
 * The repo does NOT use the `server-only` package: the convention
 * (src/lib/auth/account.ts) is a documented boundary plus Next.js's
 * build-time failure for modules that pull `next/headers`. But
 * byoa-config imports no `next/headers` — it talks to the service-role
 * client and can hand back DECRYPTED secrets (getWompiSecrets), so
 * nothing breaks the build if a client component imports it. This
 * static scan (mold: byoa-migration.test.ts) IS the boundary check.
 *
 * Rule: no file under `src/app` or `src/components` may import
 * byoa-config. The module belongs to server internals (src/lib,
 * engines). UI/routes consume the safe view through an API route that
 * re-exposes only WompiConfigView, never WompiSecrets.
 *
 * ALLOWLIST: Next.js route handlers (src/app/**\/route.ts — server by
 * definition), and only after review confirms the handler never
 * serializes getWompiSecrets() output. Test files (*.test.ts[x])
 * are excluded from the scan: they mock the module and never ship in
 * a bundle.
 *
 * Reviewed entries:
 *   - app/api/wompi/config/route.ts (T3B.2): re-exposes only the
 *     4-field WompiConfigView of getWompiConfig/setWompiConfig.
 *   - app/api/wompi/config/test/route.ts (T3B.2): uses the secrets
 *     in-memory to build the ping client; responds {ok}/{ok:false,
 *     reason} — never the secrets object.
 *   - app/api/wompi/payment-links/route.ts (M4/E3B): passes the
 *     decrypted keys only to createWompiClient; the response carries
 *     {id, url, gatewayLinkId, sent} — never the secrets object.
 *   - app/api/wompi/webhook/route.ts (T3B.4): uses webhookSecret
 *     in-memory ONLY as the HMAC input of verifyEventSignature for
 *     the BYOA branch; responses are {received:true}/{error} —
 *     never the secrets object.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = join(process.cwd(), "src");
const SCAN_ROOTS = ["app", "components"];
// Route handlers revisados: config/route.ts devuelve solo la
// WompiConfigView de 4 campos; config/test/route.ts usa getWompiSecrets
// únicamente para construir el WompiClient in-memory del ping;
// payment-links/route.ts pasa las claves descifradas solo a
// createWompiClient; webhook/route.ts usa el webhookSecret solo como
// input de verifyEventSignature (rama BYOA, T3B.4). Ninguno serializa
// secretos.
const ALLOWLIST: string[] = [
  "app/api/wompi/config/route.ts",
  "app/api/wompi/config/test/route.ts",
  "app/api/wompi/payment-links/route.ts",
  "app/api/wompi/webhook/route.ts",
];

/** Any module reference to byoa-config: static import / export-from
 *  (`from "…"`), side-effect import (`import "…"`), dynamic
 *  `import("…")` or `require("…")`. */
const IMPORT_RE =
  /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'][^"']*byoa-config[^"']*["']/;

function collectSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return collectSourceFiles(full);
    if (!/\.tsx?$/.test(entry)) return [];
    if (/\.test\.tsx?$/.test(entry)) return [];
    return [full];
  });
}

describe("byoa-config server-only boundary", () => {
  it("is never imported from src/app or src/components", () => {
    const scanned = SCAN_ROOTS.flatMap((root) =>
      collectSourceFiles(join(srcDir, root)),
    );
    expect(scanned.length).toBeGreaterThan(0); // el scan no puede vaciarse

    const offenders = scanned
      .filter((file) => IMPORT_RE.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file))
      .filter((rel) => !ALLOWLIST.includes(rel));

    expect(
      offenders,
      "byoa-config expone secretos descifrados (getWompiSecrets) y usa el " +
        "service-role client: solo código server-side (src/lib, route " +
        "handlers revisados) puede importarlo. Offenders: " +
        JSON.stringify(offenders),
    ).toEqual([]);
  });
});
