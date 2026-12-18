// ============================================================
// meta-mock-proxy.mjs — proxy CONNECT MITM de graph.facebook.com
// para la corrida E2E local (QA T6.1).
//
// Por qué existe: src/lib/whatsapp/meta-api.ts tiene la base de Meta
// HARDCODEADA (https://graph.facebook.com/v21.0) y el ciclo saliente
// (auto-reply de IA, envío del link de pago, confirmación al pagador)
// persiste el mensaje SOLO si Meta responde OK (send-message.ts /
// flows/meta-send.ts). Sin número real de WhatsApp, la única forma de
// recorrer el loop completo local es terminar el TLS de Meta acá.
//
// Mecanismo (todo estándar, sin tocar src/):
//   - El dev server arranca con NODE_USE_ENV_PROXY=1 y
//     HTTPS_PROXY=http://127.0.0.1:4030 (Node >= 24 rutea fetch por el
//     proxy; NO_PROXY deja el tráfico local directo).
//   - NODE_EXTRA_CA_CERTS apunta al certificado self-signed de este
//     mock (CN/SAN graph.facebook.com), generado por start-qa-mocks.sh.
//   - Cada CONNECT se responde con un socket TLS propio y un servidor
//     HTTP minimal encima que imita las respuestas que la app consume.
//
// Respuestas:
//   POST /v21.0/{phoneId}/messages
//     - body con status:'read' / typing_indicator → {"success":true}
//     - resto (texto/media/interactive)           → {"messages":[{"id":"wamid.MOCKQA…"}]}
//   GET  /v21.0/{phoneId}?fields=…                → phone info plausible
//   default                                       → {"data":[]}
//
// Uso: META_MOCK_CERT=… META_MOCK_KEY=… node scripts/qa/meta-mock-proxy.mjs
// ============================================================
import http from "node:http";
import tls from "node:tls";
import fs from "node:fs";

const PORT = Number(process.env.PORT || 4030);
const CERT = process.env.META_MOCK_CERT;
const KEY = process.env.META_MOCK_KEY;
if (!CERT || !KEY) {
  console.error("META_MOCK_CERT y META_MOCK_KEY son obligatorios");
  process.exit(1);
}

let wamidSeq = 0;
const nextWamid = () => `wamid.MOCKQA${String(++wamidSeq).padStart(6, "0")}`;

function log(entry) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
}

function reply(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

// Servidor HTTP que atiende DENTRO de los túneles TLS.
const https = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url, "https://graph.facebook.com");
    const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    let parsed = null;
    try {
      parsed = body ? JSON.parse(body) : null;
    } catch {
      /* noop */
    }

    log({
      method: req.method,
      path: url.pathname,
      query: url.search || undefined,
      // No loguear tokens (ni prefijos) ni contenido de mensajes.
      hasAuth: Boolean(auth),
      bodyType: parsed?.type ?? parsed?.status ?? undefined,
    });

    const messagesMatch = url.pathname.match(/^\/v21\.0\/([^/]+)\/messages$/);
    if (req.method === "POST" && messagesMatch) {
      // Read-receipt / typing indicator → success simple.
      if (parsed?.status === "read" || parsed?.typing_indicator) {
        return reply(res, 200, { success: true });
      }
      return reply(res, 200, {
        messaging_product: "whatsapp",
        contacts: { input: parsed?.to ?? "", wa_id: parsed?.to ?? "" },
        messages: [{ id: nextWamid() }],
      });
    }

    // GET de info del número (phone-health / settings).
    const phoneMatch = url.pathname.match(/^\/v21\.0\/([^/]+)$/);
    if (req.method === "GET" && phoneMatch) {
      return reply(res, 200, {
        id: phoneMatch[1],
        display_phone_number: "15550001111",
        verified_name: "QA Mock Business",
        quality_rating: "GREEN",
        whatsapp_business_manager_messaging_limit: {
          daily_messaging_limit: "1K",
          current_limit: "1K",
          next_limit: "10K",
        },
      });
    }

    return reply(res, 200, { data: [] });
  });
});

// Servidor proxy: un http.Server emite el evento 'connect' ante un
// request CONNECT (net.Server NO lo hace — solo tiene 'connection').
const proxy = http.createServer((req, res) => {
  reply(res, 405, { error: "qa mock: solo se aceptan requests CONNECT" });
});
proxy.on("connect", (req, clientSocket, head) => {
  const [host] = (req.url || "").split(":");
  if (host !== "graph.facebook.com") {
    log({ event: "connect.rejected", host });
    clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    clientSocket.end();
    return;
  }
  log({ event: "connect.accepted", host: req.url });
  clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  const tlsSocket = new tls.TLSSocket(clientSocket, {
    isServer: true,
    key: fs.readFileSync(KEY),
    cert: fs.readFileSync(CERT),
  });
  if (head && head.length) tlsSocket.unshift(head);
  https.emit("connection", tlsSocket);
});

proxy.listen(PORT, "127.0.0.1", () =>
  console.log(`[meta-mock] MITM proxy de graph.facebook.com en 127.0.0.1:${PORT}`),
);
