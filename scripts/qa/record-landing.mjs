/**
 * QA demo recorder — Wave 1, cadena B (landing + pricing).
 *
 * Graba un video Playwright del flujo público_anónimo: landing → pricing,
 * verificando de paso el copy en español y el formato COP es-CO.
 * Uso: node scripts/qa/record-landing.mjs [baseUrl] [outDir]
 * Requiere el dev server corriendo (pnpm dev) y chromium de Playwright.
 */
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const baseUrl = process.argv[2] ?? "http://localhost:3000";
const outDir = process.argv[3] ?? "demos/w1";
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({
  // El CDN de browsers de Playwright está inestable en esta red; el Chrome
  // del sistema graba igual de bien. Override: DEMO_CHANNEL=chromium.
  channel: process.env.DEMO_CHANNEL || "chrome",
});
const context = await browser.newContext({
  recordVideo: { dir: outDir, size: { width: 1280, height: 800 } },
  locale: "es-CO",
  viewport: { width: 1280, height: 800 },
});
const page = await context.newPage();

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push(`✓ ${name}`);
  } catch (err) {
    checks.push(`✗ ${name}: ${err.message.split("\n")[0]}`);
  }
}

await page.goto(baseUrl, { waitUntil: "networkidle" });
await check("landing en español (hero visible)", () =>
  page.getByText(/del primer mensaje al dinero/i).first().waitFor({ timeout: 10_000 }),
);
await check("CTA trial 15 días", () =>
  page.getByRole("link", { name: /prueba gratis 15 días/i }).first().waitFor({ timeout: 5_000 }),
);
await page.mouse.wheel(0, 600);
await page.waitForTimeout(600);

await page.goto(`${baseUrl}/pricing`, { waitUntil: "networkidle" });
await check("pricing COP es-CO ($90.000)", () =>
  page.getByText("$90.000").first().waitFor({ timeout: 10_000 }),
);
await check("tiers con trial por tier (15/20)", async () => {
  await page.getByText(/15 días/).first().waitFor({ timeout: 5_000 });
  await page.getByText(/20 días/).first().waitFor({ timeout: 5_000 });
});
await page.mouse.wheel(0, 500);
await page.waitForTimeout(600);

const video = page.video();
await context.close();
await browser.close();

const path = await video?.path();
console.log(checks.join("\n"));
console.log(`VIDEO: ${path}`);
if (checks.some((c) => c.startsWith("✗"))) process.exitCode = 1;
