import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  requests: [] as Request[],
}));

const fakeResponse = new Response(JSON.stringify({ results: [] }), {
  status: 200,
  headers: { "Content-Type": "application/json" },
}) as unknown as import("next/server").NextResponse;

vi.mock("@/lib/whatsapp/template-catalog-submit", () => ({
  submitCatalogTemplates: vi.fn(async (request: Request) => {
    h.requests.push(request);
    return fakeResponse;
  }),
}));

import { POST } from "./route";

describe("POST /api/whatsapp/templates/catalog/submit", () => {
  it("delegates catalog submission to the shared handler", async () => {
    const request = new Request(
      "http://t/api/whatsapp/templates/catalog/submit",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locale: "es", slugs: ["payment_reminder"] }),
      },
    );

    const response = await POST(request);

    expect(response).toBe(fakeResponse);
    expect(h.requests).toEqual([request]);
  });
});
