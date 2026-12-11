// ============================================================
// mock-llm.mjs — servidor OpenAI-compatible para QA local (T6.1).
//
// Variante B del checklist scripts/qa/e2e-trial-loop.md (paso 0.2):
// el provider `openai_compatible` de la app agrega /chat/completions
// al base_url, así que este mock escucha en :4010 y responde ese POST.
//
// Comportamiento:
//   - Si el system prompt es el de CALIFICACIÓN de leads
//     (QUALIFICATION_PROMPT_ES contiene "calificación de leads"),
//     devuelve el JSON estricto que parseQualificationJson espera
//     (score 85 → lead_caliente → sugerencia crear_deal). Así el
//     paso 8b ejercita la capa 2 (IA asistida), no solo el fallback.
//   - Cualquier otro request (auto-reply, validación de credenciales
//     de /api/ai/config) → texto fijo de bienvenida en español.
//
// Uso: node scripts/qa/mock-llm.mjs   (puerto: PORT o 4010)
// ============================================================
import { createServer } from "node:http";

const PORT = Number(process.env.PORT || 4010);

const REPLY_TEXT =
  "¡Hola! Gracias por escribir. En breve una persona del equipo te comparte los planes y precios disponibles.";

const QUALIFICATION_REPLY = JSON.stringify({
  score: 85,
  razones: [
    "preguntó por precios o costos",
    "expresó intención de compra",
    "muestra urgencia",
  ],
  sugerencia: "crear_deal",
  tags: ["lead_caliente"],
});

function completion(content) {
  return JSON.stringify({
    id: "chatcmpl-qa-mock",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "mock",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  });
}

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body || "{}");
    } catch {
      /* noop */
    }
    const messages = parsed?.messages ?? [];
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n");
    const isQualification = /calificación de leads/i.test(system);
    const content = isQualification ? QUALIFICATION_REPLY : REPLY_TEXT;

    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        method: req.method,
        url: req.url,
        mode: isQualification ? "qualification-json" : "auto-reply-text",
        model: parsed?.model ?? null,
        tools: Array.isArray(parsed?.tools) ? parsed.tools.length : 0,
      }),
    );

    res.setHeader("content-type", "application/json");
    res.end(completion(content));
  });
}).listen(PORT, "127.0.0.1", () =>
  console.log(`[mock-llm] OpenAI-compatible mock en http://127.0.0.1:${PORT}`),
);
