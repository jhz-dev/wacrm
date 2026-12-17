import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: {
      "@app-messages": new URL("./messages/en.json", import.meta.url).pathname,
    },
  },
  test: {
    environment: "node",
    include: [
      "app/**/*.test.ts",
      "app/**/*.test.tsx",
      "components/**/*.test.ts",
      "components/**/*.test.tsx",
      "i18n/**/*.test.ts",
      "lib/**/*.test.ts",
      "messages/**/*.test.ts",
    ],
    // NEXT_PUBLIC_APP_LOCALE pins the English catalogue for the suite,
    // mirroring the app's vitest.config.ts: string-level assertions are
    // written against messages/en.json (@app-messages above must match).
    // The Spanish DEFAULT is covered by i18n parity tests.
    env: {
      NEXT_PUBLIC_APP_LOCALE: "en",
    },
    clearMocks: true,
  },
});
