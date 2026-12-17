/**
 * Capturas del landing estático (split/landing-app) — mismas vistas
 * que demos/design-landing: landing (/) y pricing (/pricing) en
 * desktop 1440x900 y mobile 390x844, full-page, canal chrome.
 *
 * Uso: node capture-split.mjs [baseUrl] [outDir]
 * Requiere `npx serve apps/landing/out` corriendo.
 */
import { mkdirSync } from "node:fs";
import { chromium, devices } from "playwright";

const baseUrl = process.argv[2] ?? "http://localhost:4321";
const outDir = process.argv[3] ?? "demos/split";

const browser = await chromium.launch({
  channel: process.env.DEMO_CHANNEL || "chrome",
});

const views = [
  { name: "landing", path: "/" },
  { name: "pricing", path: "/pricing" },
];

const contexts = [
  {
    label: "1440x900",
    options: { viewport: { width: 1440, height: 900 }, locale: "es-CO" },
  },
  {
    label: "390x844",
    options: {
      viewport: { width: 390, height: 844 },
      locale: "es-CO",
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    },
  },
];

const checks = [];
for (const ctxDef of contexts) {
  const context = await browser.newContext(ctxDef.options);
  const page = await context.newPage();
  for (const view of views) {
    await page.goto(`${baseUrl}${view.path}`, { waitUntil: "networkidle" });
    // La coreografía del chat mock termina a los ~2.1s; esperar de más
    // para que el full-page salga con todo visible.
    await page.waitForTimeout(2600);
    const dir = `${outDir}/${view.name}`;
    mkdirSync(dir, { recursive: true });
    const file = `${dir}/${ctxDef.label}-full.png`;
    await page.screenshot({ path: file, fullPage: true });
    checks.push(`✓ ${file}`);

    // Verificaciones de copy/reglas duras sobre el HTML servido.
    const html = await page.content();
    if (view.name === "landing") {
      checks.push(
        html.includes("Del primer mensaje al dinero")
          ? "✓ copy ES hero"
          : "✗ copy ES hero",
        html.includes("localhost:3000/signup") || html.includes("chatteo.co")
          ? "✓ CTA signup absoluto"
          : "✗ CTA signup absoluto",
        !html.includes("#25D366") ? "✓ sin verde WhatsApp" : "✗ #25D366 presente",
      );
    }
    if (view.name === "pricing" && ctxDef.label === "1440x900") {
      checks.push(
        html.includes("$90.000") && html.includes("$150.000") && html.includes("$249.000")
          ? "✓ precios COP del catálogo"
          : "✗ precios COP",
        html.includes("15 días") && html.includes("20 días")
          ? "✓ trials por tier"
          : "✗ trials por tier",
      );
    }
  }
  await context.close();
}

await browser.close();
console.log(checks.join("\n"));
if (checks.some((c) => c.startsWith("✗"))) process.exitCode = 1;
