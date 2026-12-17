import type { NextResponse } from 'next/server'

import { submitCatalogTemplates } from '@/lib/whatsapp/template-catalog-submit'

/**
 * POST /api/whatsapp/templates/catalog/submit
 *
 * Canonical endpoint for creating selected starter-catalog templates in
 * Meta, shared by Settings -> Templates and onboarding.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return submitCatalogTemplates(request)
}
