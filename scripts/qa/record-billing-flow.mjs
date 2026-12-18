// ============================================================
// record-billing-flow.mjs — demo visual (wave 2) del ciclo de
// dinero + trial, sobre la cuenta de la corrida E2E (phase1):
//   1. /settings/payments → conectar claves mock (BYOA) + "Probar
//      conexión" OK contra el wompi-mock (:4020).
//   2. /dashboard → banner de trial con días + CTA.
//   3. /inbox → panel "Cobrar" → crear link de pago (mock) →
//      "Link de pago creado".
//   4. /settings/billing → "N días de prueba restantes".
//
// Salida: demos/w2/billing-flow.webm
// Uso: QA_PASSWORD='…' node scripts/qa/record-billing-flow.mjs [base]
// Lee el email/ids desde demos/w2/.state/e2e.env (run-e2e-steps.sh phase1).
// La contraseña NO se guarda en disco: sale de QA_PASSWORD/E2E_PASSWORD.
// ============================================================
import { readFileSync, copyFileSync, mkdirSync } from "node:fs";
import { chromium } from "playwright";

const base = process.argv[2] ?? "http://localhost:3000";
const outDir = "demos/w2";
const tmpDir = `${outDir}/.video-tmp`;
mkdirSync(tmpDir, { recursive: true });

const state = Object.fromEntries(
  readFileSync(`${outDir}/.state/e2e.env`, "utf8")
    .split("\n")
    .filter((l) => l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const { EMAIL: email } = state;
const password = process.env.QA_PASSWORD || process.env.E2E_PASSWORD;
if (!email || !password) {
  console.error(
    "falta EMAIL en demos/w2/.state/e2e.env o QA_PASSWORD/E2E_PASSWORD en el entorno",
  );
  process.exit(2);
}

const browser = await chromium.launch({ channel: process.env.DEMO_CHANNEL || "chrome" });
const context = await browser.newContext({
  recordVideo: { dir: tmpDir, size: { width: 1280, height: 800 } },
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
    process.exitCode = 1;
  }
}
const visible = (text, timeout = 15000) =>
  page.getByText(text, { exact: false }).first().waitFor({ timeout });

// ---------- 1. Login ----------
await page.goto(`${base}/login`, { waitUntil: "networkidle" });
await page.fill("#email", email);
await page.fill("#password", password);
await page.locator("button[type=submit]").click();
await page.waitForURL(/\/(dashboard|onboarding|inbox)/, { timeout: 20000 });

// ---------- 2. Settings → Pagos: claves mock + test de conexión ----------
await page.goto(`${base}/settings/payments`, { waitUntil: "networkidle" });
await check("página 'Pagos con Wompi' carga", () => visible("Pagos con Wompi"));
await page.fill("#wompi-private-key", "prv_test_qa_demo_billing");
await page.fill("#wompi-public-key", "pub_test_qa_demo_billing");
await page.fill("#wompi-webhook-secret", "wompi_events_qa_demo");
await page.getByRole("button", { name: "Guardar claves" }).click();
await check("guardado: 'Claves guardadas. Tu cuenta quedó conectada.'", () =>
  visible("Claves guardadas"),
);
await page.waitForTimeout(600);
await page.getByRole("button", { name: "Probar conexión" }).click();
await check("test de conexión OK: '¡Listo! Wompi aceptó tus claves.' (mock :4020)", () =>
  visible("Wompi aceptó tus claves"),
);
await page.waitForTimeout(1200);

// ---------- 3. Dashboard: banner de trial ----------
await page.goto(`${base}/dashboard`, { waitUntil: "networkidle" });
await check("banner de trial con días en /dashboard", async () => {
  await visible("días de trial Pro");
  await visible("Suscríbete ahora", 5000);
});
await page.waitForTimeout(1200);

// ---------- 4. Inbox: panel Cobrar → link creado ----------
await page.goto(`${base}/inbox`, { waitUntil: "networkidle" });
await check("conversación del cliente E2E visible", () => visible("Cliente E2E"));
await page.getByText("Cliente E2E").first().click();
await page.waitForTimeout(1200);
await page.getByRole("button", { name: "Cobrar" }).first().click();
await check("panel 'Cobrar' abierto", () => visible("Monto (COP)", 8000));
await page.getByPlaceholder("90.000").fill("200000");
await page.getByPlaceholder("Ej.: Abono de diciembre").fill("Cobro demo QA");
await page.waitForTimeout(400);
await page.getByRole("button", { name: "Crear link y enviar" }).click();
await check("link creado (toast 'Enviamos el link al chat…' + URL del mock en el panel)", async () => {
  // Con sent:true el toast es sentToChat; el panel además muestra la URL.
  await visible("Enviamos el link al chat", 20000);
  await visible("127.0.0.1:4020/l/", 10000);
});
await page.waitForTimeout(1500);

// ---------- 5. Settings → Facturación: días de prueba ----------
await page.goto(`${base}/settings/billing`, { waitUntil: "networkidle" });
await check("plan actual + 'días de prueba restantes' en /settings/billing", () =>
  visible("días de prueba restantes"),
);
await page.waitForTimeout(1500);

const video = page.video();
await context.close();
await browser.close();
const src = await video?.path();
if (src) {
  copyFileSync(src, `${outDir}/billing-flow.webm`);
  console.log(`VIDEO: ${outDir}/billing-flow.webm`);
}
console.log(checks.join("\n"));
