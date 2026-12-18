// ============================================================
// wompi-mock.mjs — mock local del API REST de Wompi (QA T6.1).
//
// Sustituto del sandbox real (prv_test_/pub_test_ de Jonathan) para
// la corrida E2E local. LIMITACIÓN DOCUMENTADA: esto NO es el
// sandbox de Wompi; imita las formas de respuesta que la app consume
// (src/lib/wompi/client.ts, docs/wompi.md) para poder recorrer el
// ciclo de dinero sin claves reales ni red externa.
//
// Endpoints mínimos (base /v1):
//   GET  /v1/merchants/:publicKey   → contratos de aceptación prefirmados
//   POST /v1/payment_sources        → fuente tokenizada (default AVAILABLE)
//   GET  /v1/payment_sources/:id
//   POST /v1/transactions           → cobro (default APPROVED)
//   GET  /v1/transactions/:id
//   GET  /v1/payment_links?limit=N  → ping de credenciales BYOA
//   POST /v1/payment_links          → link de pago BYOA
//   GET  /v1/me                     → identidad del merchant (smoke)
//
// Auth: exige Bearer prv_*/pub_* (como el real); cualquier otra cosa
// → 401 { error }. Así la corrida prueba que la app manda las claves.
//
// Toggles (env):
//   WOMPI_MOCK_SOURCE_STATUS  default 'AVAILABLE' (docs/wompi.md:
//                             AVAILABLE→available en gateway.ts)
//   WOMPI_MOCK_TXN_STATUS     default 'APPROVED'
//   PORT                      default 4020
//
// Uso: node scripts/qa/wompi-mock.mjs
// ============================================================
import { createServer } from "node:http";

const PORT = Number(process.env.PORT || 4020);
const SOURCE_STATUS = process.env.WOMPI_MOCK_SOURCE_STATUS || "AVAILABLE";
const TXN_STATUS = process.env.WOMPI_MOCK_TXN_STATUS || "APPROVED";

const links = new Map(); // id → link
const sources = new Map(); // id → source
const txns = new Map(); // id → transaction
let seq = 0;
const nextId = (prefix) => `${prefix}-qa-mock-${++seq}`;

function log(entry) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
}

function json(res, status, payload) {
  res.setHeader("content-type", "application/json");
  res.writeHead(status);
  res.end(JSON.stringify(payload));
}

function checkAuth(req, res) {
  const auth = req.headers.authorization || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const ok = /^prv_(test|prod)_|^pub_(test|prod)_/.test(token);
  log({
    method: req.method,
    url: req.url,
    // No loguear tokens (ni prefijos).
    authorized: ok,
  });
  if (!ok) {
    json(res, 401, {
      error: { message: "Invalid credentials (qa mock)", status: "ERROR" },
    });
  }
  return ok;
}

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://mock");
    const path = url.pathname;
    const method = req.method;

    if (!checkAuth(req, res)) return;

    let payload = null;
    try {
      payload = body ? JSON.parse(body) : null;
    } catch {
      /* noop */
    }

    // GET /v1/me — smoke de identidad.
    if (method === "GET" && path === "/v1/me") {
      return json(res, 200, {
        data: { id: "merchant-qa-mock", name: "QA Mock Merchant (partrio)" },
      });
    }

    // GET /v1/merchants/:publicKey — contratos de aceptación.
    const merchants = path.match(/^\/v1\/merchants\/(.+)$/);
    if (method === "GET" && merchants) {
      return json(res, 200, {
        data: {
          presigned_acceptance: {
            contracts: [
              {
                type: "END_USER_POLICY",
                permalink: "http://127.0.0.1:4020/qa/terms.pdf",
                acceptance_token: "qa-mock-acceptance-terms-token",
              },
              {
                type: "PERSONAL_DATA_AUTH",
                permalink: "http://127.0.0.1:4020/qa/habeas.pdf",
                acceptance_token: "qa-mock-acceptance-habeas-token",
              },
            ],
          },
        },
      });
    }

    // POST /v1/payment_sources — tokenización de tarjeta.
    if (method === "POST" && path === "/v1/payment_sources") {
      const id = ++seq;
      const source = {
        id,
        type: payload?.type || "CARD",
        status: SOURCE_STATUS,
        customer_email: payload?.customer_email || null,
        public_data: { bin: "424242", last_four: "4242", exp_month: "12", exp_year: "30" },
        extra: null,
      };
      sources.set(String(id), source);
      log({
        event: "payment_source.created",
        id,
        status: SOURCE_STATUS,
        type: source.type,
      });
      return json(res, 201, { data: source });
    }

    // GET /v1/payment_sources/:id
    const sourceGet = path.match(/^\/v1\/payment_sources\/([^/]+)$/);
    if (method === "GET" && sourceGet) {
      const src = sources.get(sourceGet[1]);
      if (!src) return json(res, 404, { error: { message: "not found (qa mock)" } });
      return json(res, 200, { data: src });
    }

    // POST /v1/transactions — cobro.
    if (method === "POST" && path === "/v1/transactions") {
      const id = nextId("txn");
      const txn = {
        id,
        reference: payload?.reference || null,
        status: TXN_STATUS,
        status_message: null,
        amount_in_cents: payload?.amount_in_cents ?? 0,
        currency: payload?.currency || "COP",
        customer_email: payload?.customer_email || null,
        payment_method_type: "CARD",
        payment_source_id: payload?.payment_source_id ?? null,
        created_at: new Date().toISOString(),
        finalized_at: TXN_STATUS === "APPROVED" ? new Date().toISOString() : null,
      };
      txns.set(id, txn);
      log({
        event: "transaction.created",
        id,
        status: TXN_STATUS,
        amount_in_cents: txn.amount_in_cents,
        currency: txn.currency,
      });
      return json(res, 201, { data: txn });
    }

    // GET /v1/transactions/:id
    const txnGet = path.match(/^\/v1\/transactions\/([^/]+)$/);
    if (method === "GET" && txnGet) {
      const txn = txns.get(txnGet[1]);
      if (!txn) return json(res, 404, { error: { message: "not found (qa mock)" } });
      return json(res, 200, { data: txn });
    }

    // GET /v1/payment_links?limit=N — ping BYOA (config/test).
    if (method === "GET" && path === "/v1/payment_links") {
      return json(res, 200, { data: [...links.values()].slice(0, 10) });
    }

    // POST /v1/payment_links — link BYOA.
    if (method === "POST" && path === "/v1/payment_links") {
      const id = nextId("link");
      const link = {
        id,
        name: payload?.name || null,
        description: payload?.description || null,
        single_use: payload?.single_use ?? true,
        amount_in_cents: payload?.amount_in_cents ?? null,
        currency: payload?.currency || "COP",
        sku: payload?.sku || null,
      };
      links.set(id, link);
      log({
        event: "payment_link.created",
        id,
        amount_in_cents: link.amount_in_cents,
        currency: link.currency,
      });
      return json(res, 201, { data: link });
    }

    log({ event: "unhandled", method, path });
    return json(res, 404, { error: { message: `qa mock: sin ruta ${method} ${path}` } });
  });
}).listen(PORT, "127.0.0.1", () =>
  console.log(`[wompi-mock] Wompi REST mock en http://127.0.0.1:${PORT}/v1`),
);
