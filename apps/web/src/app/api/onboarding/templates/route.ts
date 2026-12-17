import type { NextResponse } from 'next/server'

import { submitCatalogTemplates } from '@/lib/whatsapp/template-catalog-submit'

/**
 * Legacy onboarding endpoint kept for backwards compatibility.
 * Prefer POST /api/whatsapp/templates/catalog/submit (same handler).
 */
export async function POST(request: Request): Promise<NextResponse> {
  return submitCatalogTemplates(request)
}
