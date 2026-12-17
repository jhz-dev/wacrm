# Scheduling module — operations runbook (MVP S1–S4)

## Environment variables

Feature flags are DB-backed (`feature_flags`/`feature_flag_rules`,
migration 112) — see [docs/feature-flags.md](./feature-flags.md) for
runtime behavior, fail-safe defaults and admin SQL:

- `scheduling_enabled` — global kill switch (registry default ON;
  production seeded ON). Gates dashboard scheduling APIs, portal writes
  and AI scheduling pipeline/tools.
- `scheduling_google_sync_enabled` — S5 Google Calendar sync kill switch
  (registry default OFF, fail-closed). Gates connect/callback/disconnect/
  webhook/status + cron calendar sync.
- `scheduling_deposits_enabled` — S6 Wompi BYOA deposits flag (registry
  default OFF, fail-closed; production seeded ON). Also requires the
  `collections` module and a connected Wompi BYOA account with private
  key; otherwise booking a deposit service returns `deposit_unavailable`
  without creating an appointment.

| Variable | Required | Notes |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | yes for Google sync | Google OAuth 2.0 Web client id. Empty placeholder in `.env.example`. |
| `GOOGLE_CLIENT_SECRET` | yes for Google sync | Google OAuth 2.0 Web client secret. Empty placeholder in `.env.example`. |
| `GOOGLE_OAUTH_REDIRECT_URI` | optional | Explicit OAuth callback URL. Defaults to `${NEXT_PUBLIC_SITE_URL}/api/scheduling/calendar/google/callback`. |
| `GOOGLE_CALENDAR_API_BASE` | optional | Calendar API base URL override (defaults to official `https://www.googleapis.com/calendar/v3`; tests/proxy only). |
| `SCHEDULING_PORTAL_SECRET` | yes for portal | Signs `/b/<token>` and `/api/portal/*` HMAC tokens. 32+ random bytes (`openssl rand -hex 32`). Missing/empty fails closed: no portal links are generated and portal APIs return 503. Rotating it invalidates previously sent links. |
| `SCHEDULING_CRON_SECRET` | yes for cron | Shared secret for `GET /api/scheduling/cron` via `x-cron-secret`. Falls back to `AUTOMATION_CRON_SECRET` when unset. |
| `NEXT_PUBLIC_SITE_URL` | yes for portal links | Canonical public origin used to build absolute `/b/<token>` links (via `canonicalUrl`). Without it messages/reminders omit the link rather than emit a broken URL. |

Never commit real values; `.env.example` only documents placeholders.

## Migrations

- `097_scheduling_core.sql` (S1): tables, exclusion constraint, RLS/grants, booking RPCs.
- `098_scheduling_reminders_portal.sql` (S4): widens `appointment_reminders.status` with terminal `failed` for exhausted reminder retries. Expand-only/idempotent, no new tables (portal tokens are stateless; portal actions audit in `appointment_events` with `actor_type='portal'`).
- `099_scheduling_google_calendar.sql` (S5): adds `calendar_integrations` (encrypted access/refresh tokens, status, calendar id, watch channel/resource/expiration + token hash, sync token, last sync/error) and `calendar_busy_blocks` (ranges only, unique per integration+event), same-account triggers, RLS/column-level grants (authenticated can read safe integration columns and busy ranges; tokens/sync/watch secrets are not selectable; writes service_role only), and redeclares `redeem_invitation` to guard both tables. Expand-only/idempotent.
- `100_scheduling_deposits.sql` (S6): adds `scheduling_settings.deposit_hold_minutes` (default 30, 5–1440), per-service deposit config (`deposit_required`, `deposit_type` fixed/percent, `deposit_value` with consistency CHECKs), appointment deposit snapshot/link/paid columns (`deposit_amount_cents`, `deposit_payment_link_id`, `deposit_paid_at`), additive `payment_links.appointment_id` correlation + index, same-account triggers for both new references, notification types `scheduling_deposit_paid`/`scheduling_deposit_late`, booking RPC handling `pending_payment` with deposit snapshot/expiry (no reminders until paid), and `deposit_timeout` expiry reason. Expand-only/idempotent.

## Cron pinger

Configure an external pinger (Render cron / system cron / etc.) every **5 minutes**:

```bash
curl -fsS -H "x-cron-secret: $SCHEDULING_CRON_SECRET" https://<your-domain>/api/scheduling/cron
```

The endpoint has no user session, compares the secret timing-safe (`401` if wrong, `503` if no secret configured), and returns counters:

```json
{
  "expired_holds": 0,
  "reminders_sent": 2,
  "reminders_skipped": 0,
  "reminders_failed": 0,
  "reminders_retried": 0,
  "reminders_requeued": 0,
  "calendar_synced": 0,
  "calendar_failed": 0,
  "watch_renewed": 0,
  "deposits_expired": 0
}
```

Each run is idempotent/concurrent-safe:

1. Expires `held`/`pending_payment` appointments whose `hold_expires_at <= now` per account via `scheduling_expire_stale_holds` (`pending_payment` records `cancel_reason='deposit_timeout'` and event reason `deposit_timeout`; held keeps `hold_expired`), and cancels their pending/sending reminders. `deposits_expired` counts expired pending-payment holds.
2. Requeues orphaned `sending` reminders older than 15 minutes (crashed worker).
3. Drains up to 50 due `pending` reminders with a conditional claim (`pending → sending`), so overlapping runs cannot double-send.
4. Delivery:
   - **Inside the 24h WhatsApp service window** (conversation `last_inbound_at` < 24h): freeform text with service, professional, local date/time, timezone, signed portal link when portal is enabled/configured, and reply prompt.
   - **Outside 24h**: only sends the account's configured `reminder_template_name` if a local `message_templates` row exists with `category='Utility'` and `status='APPROVED'`. Otherwise marks the reminder `skipped` with `error='no_template_outside_window'` and never attempts freeform.
5. Failures retry with bounded backoff (5 min, then 10 min; max 3 attempts). After the 3rd failure the row becomes `failed` with the sanitized error code and a `reminder_failed` event.

When the `scheduling_google_sync_enabled` DB flag is on, each cron run also:

6. Processes due `appointment_events` outbox rows (`booked`/`rescheduled`/`cancelled`) with an atomic claim/lease: creates, patches or deletes the Google event, stores `external_event_id`, marks `calendar_synced` or retries with exponential backoff (1m, 2m, 4m, 8m; max 5 attempts → `failed`). Auth failures mark the integration `needs_reauth`. Google failures never revert the appointment. `calendar_synced`/`calendar_failed` count successful/failed calendar operations (outbox pushes + busy pulls).
7. Pulls busy blocks for connected integrations that were never synced, have `sync_requested_at` (webhook push signal), or are older than 5 minutes. Incremental `events.list` uses `syncToken`; `410 Gone` triggers a full bounded resync (±1/90 days). Own mirror events (`extendedProperties.private.chatteoAppointmentId`/`chatteoAccountId` or known external event ids) and transparent/cancelled events are excluded. Only time ranges are stored (never titles/descriptions/attendees).
8. Renews Google watch channels expiring within 24h when `NEXT_PUBLIC_SITE_URL` provides a public webhook URL.

Fail-closed: an integration in `needs_reauth`/`error`, or `connected` with `last_synced_at` null/stale (>15 min), blocks availability and RPC slot validation with `calendar_unavailable`. `revoked`/`disconnected` integrations don't block and are ignored. Without any integration the staff operates normally.

Logs include only account/appointment/reminder ids and error codes — never message text, notes, phone numbers or portal tokens.

## Google Calendar sync (S5)

Feature flag `scheduling_google_sync_enabled` (DB) defaults **off** (fail-closed) until the Google OAuth app is verified. While off, connect/callback/disconnect/webhook return an error and the settings Calendars tab shows a disabled notice; cron calendar work is skipped.

### OAuth app setup
1. In Google Cloud Console create an OAuth 2.0 Client ID (Web application) and enable the Google Calendar API.
2. Add the authorized redirect URI `${NEXT_PUBLIC_SITE_URL}/api/scheduling/calendar/google/callback` (or the explicit `GOOGLE_OAUTH_REDIRECT_URI`).
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, a strong `ENCRYPTION_KEY` (used for AES-256-GCM token encryption and OAuth state HMAC), and `NEXT_PUBLIC_SITE_URL`.
4. Because `calendar.events`/`calendar.freebusy` are sensitive scopes, complete Google OAuth verification (privacy policy, demo, verified domain; 1–3 weeks lead time). Until verified, only test users (cap ~100) can connect.
5. Enable the `scheduling_google_sync_enabled` DB flag (SQL in `docs/feature-flags.md`) when ready.

### Flow and endpoints
- UI: Admin → Settings → Scheduling → **Calendars** tab (feature-flag + module gated) shows one card per staff member: status (`connected`, `needs_reauth`, `error`, `revoked`), account email, last sync/error, connect/reconnect link and disconnect button. `needs_reauth`/`error` shows a warning.
- `GET /api/scheduling/calendar/google/connect?staff_id=<uuid>[&calendar_id=primary]` (admin + module + flag + rate limit): validates staff belongs to the session account, signs a 10-minute HMAC OAuth state bound to account+staff+user (+ optional calendar id), creates a PKCE S256 verifier in an HttpOnly SameSite=Lax cookie, redirects to Google with `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`, minimal scopes (`calendar.events`, `calendar.freebusy`, `openid`, `email`).
- `GET /api/scheduling/calendar/google/callback` (admin + module + flag + rate limit): unauthenticated browsers are safely redirected to login; invalid/tampered/expired state → 400; cross-account/cross-user state → 403; provider denial/missing code/verifier/exchange failure → safe redirect to `/settings/scheduling?calendar=error&reason=...`. On success exchanges code+PKCE, encrypts access/refresh tokens with AES-256-GCM, upserts `calendar_integrations` (preserving the existing refresh token when Google omits it on reconnect), runs an initial busy sync and watch creation best-effort, clears the PKCE cookie and redirects with `?calendar=connected`. Tokens never appear in responses or logs.
- `POST /api/scheduling/calendar/google/disconnect` `{staff_id}` (admin + module + flag + rate limit): revokes tokens at Google, stops the watch channel (best-effort), deletes `calendar_busy_blocks` for the integration, clears encrypted tokens/sync/watch fields and sets `status='revoked'`.
- `GET /api/scheduling/calendar/google/status` (admin + module + rate limit): returns `{ enabled, configured, integrations: CalendarIntegrationSafe[] }`; never includes tokens, sync tokens or watch secrets.
- `POST /api/scheduling/calendar/google/webhook` (public, channel-authenticated): fail-closed when flag off; validates `x-goog-channel-id`, `x-goog-resource-id` and `x-goog-channel-token` against the stored channel id/resource id and SHA-256 token hash (timing-safe), then only flags `sync_requested_at` and returns 200 quickly. The cron worker performs the incremental sync.
- Cron `/api/scheduling/cron` pushes outbox events, pulls busy blocks, and renews watch channels (see above).

### Tradeoff / v1.1 notes
- Watch channels require a publicly reachable HTTPS webhook (`NEXT_PUBLIC_SITE_URL`). If not configured or watch creation fails, busy sync still runs via cron polling every 5 minutes (cron pinger every 5 min keeps `last_synced_at` fresh under the 15-minute fail-closed threshold). Watch channels expire (~7 days) and are renewed 24h before expiry by the cron.
- Own mirror events use deterministic base32hex event ids + `extendedProperties.private.chatteoAppointmentId/chatteoAccountId` so retries converge idempotently (409 conflict → patch). Appointment notes are never sent to Google.
- Complete/no-show leave the Google event in place (processed outbox events only cover booked/rescheduled/cancelled); notes/PHI never leave the app.
- If the OAuth refresh token is revoked or Google returns 401/`invalid_grant`, the integration becomes `needs_reauth` and availability fails closed until an admin reconnects from the Calendars tab.

## Reminder template setup

Create/approve a Utility template in Settings → Templates (Meta approval required) and set its name/language in Settings → Scheduling → Policies. Recommended body variables (positional): `{{1}}` contact name, `{{2}}` service, `{{3}}` local date/time, `{{4}}` portal URL (optional). Named variables such as `{{customer_name}}`, `{{service}}`, `{{date_time}}`, `{{portal_url}}` are mapped too. Reminder offsets default to 1440 and 120 minutes and are stored per appointment in `appointment_reminders`.

## Self-service portal

- Public page: `/b/<token>` (outside the dashboard auth guard; `noindex`, `Referrer-Policy: no-referrer`).
- Public APIs: `GET /api/portal/appointments/<token>`, `GET .../availability` (14-day horizon, same service/staff), `POST .../reschedule`, `POST .../cancel`.
- Tokens are HMAC-SHA256 base64url with payload `{v:1, aid, apid, exp, scope:'portal'}`. Expiry = `max(issued + 7d, min(starts_at + 48h, issued + 90d))`. Tokens are re-issued in confirmations/reminders; no token storage.
- Responses are `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`; rate limited per IP+token and per appointment (`portalView` 60/min, `portalAction` 10/min). Invalid tokens → 401, expired → 410, unknown/cross-tenant appointment → generic 404, missing secret → 503.
- Writes require the scheduling module/global flag and `portal_enabled`; reads remain available for a valid token when the plan lapses (so customers can still see their appointment). Writes use the booking RPCs with `actor_type='portal'`, respecting cancellation/reschedule windows and updating reminders transactionally.
- Audit: `appointment_events` rows with `actor_type='portal'` for reschedules/cancellations.

## Deposits via Wompi BYOA (S6)

Feature flag `scheduling_deposits_enabled` (DB, registry default **off**/fail-closed) is seeded ON in production. When a service requires a deposit, booking is gated on the flag, the `collections` module and a connected Wompi BYOA account with private key (same BYOA collections integration used by `/api/wompi/payment-links`; Chatteo plan billing Wompi is untouched). If the gate fails, book returns `deposit_unavailable` and no appointment/link is created.

- **Per-service rule** (Settings → Scheduling → Services): `Requiere abono` + fixed COP amount or percent of service price (floor, 1–100; service must have a price > 0 for percent). Booking snapshots `deposit_amount_cents` on the appointment and sets status `pending_payment` with `hold_expires_at = now + scheduling_settings.deposit_hold_minutes` (default 30). The exclusive slot constraint covers `pending_payment`; customers/API/portal see pending status and no reminders are scheduled yet.
- **Payment link**: booking core creates the link through `createCollectionLink` with a deterministic `request_id = sha256(appointment_id)` and `payment_links.appointment_id` set (no deal, no deal collection reminders), sends it to the conversation (`sendToChat: true`), links `appointments.deposit_payment_link_id` and audits `deposit_link_created`. If link creation fails, the pending appointment is expired (`cancel_reason='deposit_link_failed'`), freeing the slot, and the caller gets `deposit_link_failed`.
- **Webhook reconciliation** (`/api/wompi/webhook` BYOA branch): signature validation and ledger idempotency are unchanged. On winning `open → paid` for a link with `appointment_id`, the appointment transitions conditionally `pending_payment → confirmed` (sets `deposit_paid_at`, `hold_expires_at=NULL`, enqueues calendar via `deposit_paid` outbox event), inserts `deposit_paid`, schedules reminders, increments `appointments` usage, sends the canonical WhatsApp confirmation with portal link and alerts the owner (`scheduling_deposit_paid`). Generic collection effects (deal won, generic payer confirmation, `payment_links` metering) are skipped for appointment links. Non-APPROVED statuses keep the appointment `pending_payment` until expiry so the customer can retry with the same link.
- **Late payments**: if payment arrives after expiry/cancel, the link is marked paid (money is real) but the appointment is **not** reactivated or auto-refunded. Log marker `SCHEDULING_DEPOSIT_LATE` with account/appointment/link/txn ids (no PII), insert `deposit_late_paid` audit event and notify the owner (`scheduling_deposit_late`). Runbook: check the payment in the client's Wompi dashboard and decide manual refund or reopening; refunds are manual in v1.
- **Cron expiry**: pending-payment appointments past `hold_expires_at` become `expired` with `cancel_reason='deposit_timeout'`, event reason `deposit_timeout`, pending reminders cancelled and slot freed.

## Privacy / PHI

Appointment notes are never included in LLM prompts, WhatsApp messages, reminders, portal responses or logs. Portal summary exposes only business/service/staff/time/status/policy/price data — never contact name/phone, notes, account id or other appointments.
