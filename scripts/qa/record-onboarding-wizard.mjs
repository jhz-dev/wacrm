// ============================================================
// record-onboarding-wizard.mjs — demo visual (wave 2):
// signup nuevo → /onboarding → wizard 3 pasos con checkmarks →
// confirm vertical → "¡Todo listo!".
//
// La detección de los pasos 1-2 es EN VIVO (visibilitychange), así
// que el script conecta WhatsApp (psql + encrypt() del repo) y Wompi
// (POST /api/wompi/config con claves mock) con el wizard abierto y
// los checkmarks aparecen solos — igual que para un usuario real que
// configura en otra pestaña y vuelve.
//
// Salida: demos/w2/onboarding-wizard.webm
// Uso: QA_PASSWORD='…' QA_WOMPI_WEBHOOK_SECRET='…' \
//        node scripts/qa/record-onboarding-wizard.mjs [base]
// ============================================================
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { chromium } from "playwright";

const base = process.argv[2] ?? "http://localhost:3000";
const outDir = "demos/w2";
const tmpDir = `${outDir}/.video-tmp`;
mkdirSync(tmpDir, { recursive: true });

const ts = Date.now();
const email = `qa-e2e-wizard-${ts}@partrio.test`;
const password = process.env.QA_PASSWORD;
const wompiWebhookSecret = process.env.QA_WOMPI_WEBHOOK_SECRET;
if (!password || !wompiWebhookSecret) {
  console.error(
    "Faltan QA_PASSWORD y/o QA_WOMPI_WEBHOOK_SECRET en el entorno (ver scripts/qa/e2e-trial-loop.md)",
  );
  process.exit(2);
}
const fullName = "Gimnasio Demo W2";
const phoneId = `PIDWIZ${ts}`;

// psql recibe el SQL por stdin; los valores van como variables de psql
// (`-v nombre=valor` → `:'nombre'`), nunca interpolados en la query.
const psqlq = (sql, vars = {}) => {
  const args = [
    "exec",
    "-i",
    "supabase_db_wacrm",
    "psql",
    "-U",
    "postgres",
    "-d",
    "postgres",
    "-tA",
    "-v",
    "ON_ERROR_STOP=1",
  ];
  for (const [key, value] of Object.entries(vars)) {
    args.push("-v", `${key}=${value}`);
  }
  return execFileSync("docker", args, {
    input: `${sql}\n`,
    encoding: "utf8",
  }).trim();
};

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

// El wizard AUTO-AVANZA al próximo paso pendiente cuando la detección
// en vivo marca el actual como hecho (visibleIndex = primer pendiente).
// "Continuar" es solo para saltear sin conectar: se usa como fallback.
async function advanceTo(stepTitle) {
  try {
    await visible(stepTitle, 8000);
    return;
  } catch {
    await page.getByRole("button", { name: "Continuar" }).click({ timeout: 5000 });
    await visible(stepTitle, 8000);
  }
}

// ---------- 1. Signup nuevo (tier Pro) ----------
await page.goto(`${base}/signup`, { waitUntil: "networkidle" });
await page.fill("#fullName", fullName);
await page.fill("#email", email);
await page.fill("#password", password);
await page.fill("#confirmPassword", password);
await page.locator("button[aria-pressed]", { hasText: "Pro" }).first().click();
await page.locator("button[type=submit]").click();
await page.waitForTimeout(2000);
// Stack local con GOTRUE_MAILER_AUTOCONFIRM=true → sesión inmediata.
await page.goto(`${base}/onboarding`, { waitUntil: "networkidle" });

await check("wizard visible: 'Configura tu cuenta' + 'Paso 1 de 3'", async () => {
  await visible("Configura tu cuenta");
  await visible("Paso 1 de 3", 5000);
});
await check("paso 1 activo: 'Conecta tu WhatsApp' + 'Omitir por ahora'", async () => {
  await visible("Conecta tu WhatsApp");
  await visible("Omitir por ahora", 5000);
});
await page.waitForTimeout(1200);

// ---------- 2. Conectar WhatsApp "en otra pestaña" (psql + encrypt del repo) ----------
const accId = psqlq(
  "SELECT account_id FROM profiles WHERE email=:'email';",
  { email },
);
const owner = psqlq(
  "SELECT owner_user_id FROM accounts WHERE id=:'acc_id';",
  { acc_id: accId },
);
const encToken = execFileSync(
  "node",
  ["scripts/qa/encrypt-token.mjs"],
  {
    encoding: "utf8",
    input: `EAAMockWizardToken${ts}\n`,
    stdio: ["pipe", "pipe", "ignore"],
  },
).trim();
psqlq(
  "INSERT INTO whatsapp_config (id, user_id, account_id, phone_number_id, waba_id, access_token, status, connected_at) VALUES (gen_random_uuid(), :'owner', :'acc_id', :'phone_id', :'waba_id', :'enc_token', 'connected', now());",
  {
    owner,
    acc_id: accId,
    phone_id: phoneId,
    waba_id: "WABA_WIZ_DEMO",
    enc_token: encToken,
  },
);
// El wizard revalida con visibilitychange (detección en vivo, no flag).
await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await check("checkmark paso 1: 'WhatsApp conectado' (detección en vivo)", () =>
  visible("WhatsApp conectado"),
);
await page.waitForTimeout(800);
await check("wizard avanza al paso 2 ('Conecta Wompi')", () => advanceTo("Conecta Wompi"));
await page.evaluate(async (keys) => {
  const res = await fetch("/api/wompi/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(keys),
  });
  if (!res.ok) throw new Error(`wompi config ${res.status}`);
}, {
  privateKey: `prv_test_qa_wiz_${ts}`,
  publicKey: `pub_test_qa_wiz_${ts}`,
  webhookSecret: wompiWebhookSecret,
});
await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await check("checkmark paso 2: 'Wompi conectado' (detección en vivo)", () =>
  visible("Wompi conectado"),
);
await page.waitForTimeout(800);
await advanceTo("Elige tu tipo de negocio");

// ---------- 4. Vertical Gimnasio → confirmar ----------
await check("paso 3: 'Elige tu tipo de negocio' con cards", async () => {
  await visible("Elige tu tipo de negocio");
  await visible("Gimnasio", 5000);
  await visible("Clases y cursos", 5000);
});
await page.waitForTimeout(600);
await page.locator("button[aria-pressed]", { hasText: "Gimnasio" }).first().click();
await page.waitForTimeout(600);
await page.getByRole("button", { name: "Confirmar y terminar" }).click();
await check("cierre del wizard: '¡Todo listo!' + 'Ir al dashboard'", async () => {
  await visible("¡Todo listo!");
  await visible("Ir al dashboard", 10000);
});
await page.waitForTimeout(1500);

// ---------- 5. Persistencia (071) + KB sembrada ----------
await check("onboarding_state persistido con vertical gym", () => {
  const state = psqlq(
    "SELECT onboarding_state->>'vertical' FROM accounts WHERE id=:'acc_id';",
    { acc_id: accId },
  );
  if (state !== "gym") throw new Error(`vertical=${state}`);
});
await check("KB vertical:gym sembrada (4 docs)", () => {
  const n = psqlq(
    "SELECT count(*) FROM ai_knowledge_documents WHERE account_id=:'acc_id' AND title LIKE 'vertical:gym:%';",
    { acc_id: accId },
  );
  if (n !== "4") throw new Error(`docs=${n}`);
});

const video = page.video();
await context.close();
await browser.close();
const src = await video?.path();
if (src) {
  copyFileSync(src, `${outDir}/onboarding-wizard.webm`);
  console.log(`VIDEO: ${outDir}/onboarding-wizard.webm`);
}
console.log(checks.join("\n"));
console.log(`RESULT ${JSON.stringify({ email, accId, ok: process.exitCode !== 1 })}`);
