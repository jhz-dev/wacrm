// ============================================================
// POST /api/dian/webhook — public provider callback.
//
// Signature verification (HMAC over raw bytes) + dedupe happen before
// any effect; unknown subaccounts are a generic 200 no-op and invalid
// signatures/secrets are an indistinguishable 401. State application
// runs in after() so the provider gets a fast 2xx.
// ============================================================

import { after, NextResponse } from "next/server";

import { handleDianWebhook } from "@/lib/dian/webhook";

export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const result = await handleDianWebhook(request);
    if (result.process) {
      const process = result.process;
      after(async () => {
        await process();
      });
    }
    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : err instanceof Error
          ? err.name
          : "unknown";
    console.error("[dian webhook] request failed:", JSON.stringify({ code }));
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}
