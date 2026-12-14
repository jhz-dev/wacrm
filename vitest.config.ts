import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: { "@app-messages": new URL("./messages/en.json", import.meta.url).pathname },
  },
  test: {
    environment: "node",
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "packages/emails/**/*.test.ts",
      "packages/emails/**/*.test.tsx",
    ],
    // Dummy secrets — encryption.ts / webhook-signature.ts read these
    // at module load. Tests never hit a real Meta/Supabase service, so
    // any 32-byte hex / non-empty string will do; keep them lexically
    // identical to the CI build env so behaviour matches.
    //
    // NEXT_PUBLIC_APP_LOCALE pins the supported English OVERRIDE for the
    // suite: the ~100 string-level assertions across the repo are written
    // against messages/en.json (the @app-messages alias above must match
    // this env — getT reads messages from the alias, locale from the env).
    // The Spanish DEFAULT (partrio is Colombia-first) is covered
    // behaviourally by src/i18n/locale.test.ts + src/i18n/request.test.ts.
    env: {
      ENCRYPTION_KEY:
        "0000000000000000000000000000000000000000000000000000000000000000",
      META_APP_SECRET: "test-meta-app-secret",
      NEXT_PUBLIC_APP_LOCALE: "en",
    },
    clearMocks: true,
  },
});
