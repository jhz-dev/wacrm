// ============================================================
// signup-and-cookies.mjs — registro E2E real por la UI (/signup),
// confirmación del email vía inbucket local y export de cookies
// para los pasos curl del checklist (T6.1, pasos 1-2).
//
// Flujo idéntico al de un usuario real:
//   1. POST implícito de supabase-js signUp desde /signup (tier en
//      data.plan → trigger 062 abre el trial).
//   2. El link de confirmación se saca del mailbox local (inbucket
//      :54324) y se abre EN EL MISMO browser (el intercambio PKCE
//      necesita la cookie code-verifier de esa sesión).
//   3. /auth/callback canjea el code → sesión → redirect a
//      /onboarding (T5.2: el signup NO cae al dashboard).
//   4. Las cookies de localhost:3000 se guardan en un archivo para
//      reutilizarlas con curl (-H "Cookie: …").
//
// Uso (preferido: la contraseña va por entorno, nunca en argv/logs):
//   E2E_PASSWORD='<pass>' node scripts/qa/signup-and-cookies.mjs \
//     --email e2e-pro@partrio.test --password-env E2E_PASSWORD \
//     --name 'E2E Pro' --plan pro \
//     --cookie-out demos/w2/.cookies/e2e-pro.cookie \
//     [--video-dir demos/w2] [--base http://localhost:3000]
// `--password '<pass>'` sigue aceptándose por compatibilidad, pero expone
// el valor en la lista de procesos y en logs; usar `--password-env`.
// Imprime en la última línea: RESULT {json}
// ============================================================
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((acc, cur, i, arr) => {
      if (cur.startsWith("--")) acc.push([cur.slice(2), arr[i + 1]]);
      return acc;
    }, [])
    .map(([k, v]) => [k, v && !v.startsWith("--") ? v : true]),
);

const base = args.base || "http://localhost:3000";
const email = args.email;
const passwordEnv =
  typeof args["password-env"] === "string" ? args["password-env"] : "E2E_PASSWORD";
const password = args.password || process.env[passwordEnv];
const fullName = args.name || "E2E QA";
const plan = args.plan || "pro";
const cookieOut = args["cookie-out"];
const videoDir = args["video-dir"];
const INBUCKET = "http://127.0.0.1:54324";

if (!email || !password || !cookieOut) {
  console.error(
    "faltan --email, contraseña (--password-env o --password) y --cookie-out",
  );
  process.exit(2);
}
mkdirSync(new URL("./", new URL(`file://${process.cwd()}/${cookieOut}`)).pathname, {
  recursive: true,
  mode: 0o700,
});

const browser = await chromium.launch({
  channel: process.env.DEMO_CHANNEL || "chrome",
});
const context = await browser.newContext({
  locale: "es-CO",
  viewport: { width: 1280, height: 800 },
  ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } } : {}),
});
const page = await context.newPage();

const checks = [];
function check(name, ok) {
  checks.push(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) process.exitCode = 1;
}

// ---------- 1. Formulario de signup ----------
await page.goto(`${base}/signup`, { waitUntil: "networkidle" });
await page.fill("#fullName", fullName);
await page.fill("#email", email);
await page.fill("#password", password);
await page.fill("#confirmPassword", password);
// Elección de tier (botones con aria-pressed): Pro/Starter/Business.
const planButton = page.locator("button[aria-pressed]", { hasText: plan === "pro" ? "Pro" : plan === "business" ? "Business" : "Starter" }).first();
await planButton.click();
const pressed = await planButton.getAttribute("aria-pressed");
check(`tier ${plan} seleccionado (aria-pressed=${pressed})`, pressed === "true");
await page.locator("button[type=submit]").click();

// El signup exitoso muestra instrucciones de confirmación (no dashboard).
await page.waitForTimeout(2500);
const afterSignupUrl = page.url();
check("signup no aterrizó directo en /dashboard (T5.2)", !afterSignupUrl.includes("/dashboard"));

// ---------- 2. Confirmación del email ----------
// El stack local de Supabase CLI corre con GOTRUE_MAILER_AUTOCONFIRM=true:
// signUp devuelve sesión directa y NO se envía email. Igual sondeamos
// inbucket unos segundos (por si el stack cambiara a confirmación real)
// y si no hay mensaje, navegamos directo a /onboarding con la sesión
// ya establecida en las cookies (@supabase/ssr browser client).
const mailbox = email.split("@")[0];
let confirmUrl = null;
for (let i = 0; i < 5 && !confirmUrl; i++) {
  try {
    const list = await fetch(`${INBUCKET}/api/v1/mailbox/${mailbox}`).then((r) => (r.ok ? r.json() : []));
    if (Array.isArray(list) && list.length > 0) {
      const msg = await fetch(`${INBUCKET}/api/v1/message/${mailbox}/${list[0].id}`).then((r) => r.json());
      const text = `${msg?.body?.text ?? ""}\n${msg?.body?.html ?? ""}`;
      const m = text.match(/https?:\/\/[^\s"'<>]+(?:token_hash|code|token)=[^\s"'<>]+/);
      if (m) confirmUrl = m[0].replace(/&amp;/g, "&");
    }
  } catch {
    /* inbucket aún sin mensaje */
  }
  if (!confirmUrl) await page.waitForTimeout(1000);
}

// ---------- 3. Sesión: link de confirmación (si hubo email) o autoconfirm ----------
if (confirmUrl) {
  check("email de confirmación encontrado en inbucket", true);
  await page.goto(confirmUrl, { waitUntil: "networkidle", timeout: 30000 });
} else {
  check("autoconfirm local (GOTRUE_MAILER_AUTOCONFIRM=true): sin email, sesión directa", true);
  await page.goto(`${base}/onboarding`, { waitUntil: "networkidle", timeout: 30000 });
}
await page.waitForTimeout(2500);
const landed = page.url();
check(`aterrizaje post-signup en /onboarding (${landed})`, landed.includes("/onboarding"));

// ---------- 4. Export de cookies ----------
const cookies = await context.cookies();
const relevant = cookies.filter((c) =>
  ["localhost", "127.0.0.1"].some((d) => c.domain === d || c.domain.endsWith(`.${d}`)),
);
const cookieHeader = relevant.map((c) => `${c.name}=${c.value}`).join("; ");
writeFileSync(cookieOut, cookieHeader, { mode: 0o600 });
chmodSync(cookieOut, 0o600);
check(`cookies exportadas a ${cookieOut} (${relevant.length} cookies)`, relevant.length > 0);

let videoPath = null;
if (videoDir) {
  const video = page.video();
  await context.close();
  videoPath = await video?.path();
} else {
  await context.close();
}
await browser.close();

console.log(checks.join("\n"));
console.log(
  `RESULT ${JSON.stringify({ ok: process.exitCode !== 1, email, plan, cookieOut, videoPath, checks })}`,
);
