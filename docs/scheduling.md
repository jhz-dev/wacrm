# Scheduling module — operations runbook (MVP S1–S4)

## Environment variables

| Variable | Required | Notes |
| --- | --- | --- |
| `SCHEDULING_ENABLED` | no (default on) | Global kill switch. `false`/`0` disables dashboard, AI tools, cron and portal writes. |
| `SCHEDULING_GOOGLE_SYNC_ENABLED` | no (default off) | S5 Google Calendar sync flag. |
| `SCHEDULING_DEPOSITS_ENABLED` | no (default off) | S6 Wompi deposits flag. |
| `SCHEDULING_PORTAL_SECRET` | yes for portal | Signs `/b/<token>` and `/api/portal/*` HMAC tokens. 32+ random bytes (`openssl rand -hex 32`). Missing/empty fails closed: no portal links are generated and portal APIs return 503. Rotating it invalidates previously sent links. |
| `SCHEDULING_CRON_SECRET` | yes for cron | Shared secret for `GET /api/scheduling/cron` via `x-cron-secret`. Falls back to `AUTOMATION_CRON_SECRET` when unset. |
| `NEXT_PUBLIC_SITE_URL` | yes for portal links | Canonical public origin used to build absolute `/b/<token>` links (via `canonicalUrl`). Without it messages/reminders omit the link rather than emit a broken URL. |

Never commit real values; `.env.example` only documents placeholders.

## Migrations

- `097_scheduling_core.sql` (S1): tables, exclusion constraint, RLS/grants, booking RPCs.
- `098_scheduling_reminders_portal.sql` (S4): widens `appointment_reminders.status` with terminal `failed` for exhausted reminder retries. Expand-only/idempotent, no new tables (portal tokens are stateless; portal actions audit in `appointment_events` with `actor_type='portal'`).
- S5 Google Calendar / S6 deposits will use later migration numbers.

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

1. Expires `held`/`pending_payment` appointments whose `hold_expires_at <= now` per account via `scheduling_expire_stale_holds`, and cancels their pending/sending reminders.
2. Requeues orphaned `sending` reminders older than 15 minutes (crashed worker).
3. Drains up to 50 due `pending` reminders with a conditional claim (`pending → sending`), so overlapping runs cannot double-send.
4. Delivery:
   - **Inside the 24h WhatsApp service window** (conversation `last_inbound_at` < 24h): freeform text with service, professional, local date/time, timezone, signed portal link when portal is enabled/configured, and reply prompt.
   - **Outside 24h**: only sends the account's configured `reminder_template_name` if a local `message_templates` row exists with `category='Utility'` and `status='APPROVED'`. Otherwise marks the reminder `skipped` with `error='no_template_outside_window'` and never attempts freeform.
5. Failures retry with bounded backoff (5 min, then 10 min; max 3 attempts). After the 3rd failure the row becomes `failed` with the sanitized error code and a `reminder_failed` event.

Logs include only account/appointment/reminder ids and error codes — never message text, notes, phone numbers or portal tokens.

## Reminder template setup

Create/approve a Utility template in Settings → Templates (Meta approval required) and set its name/language in Settings → Scheduling → Policies. Recommended body variables (positional): `{{1}}` contact name, `{{2}}` service, `{{3}}` local date/time, `{{4}}` portal URL (optional). Named variables such as `{{customer_name}}`, `{{service}}`, `{{date_time}}`, `{{portal_url}}` are mapped too. Reminder offsets default to 1440 and 120 minutes and are stored per appointment in `appointment_reminders`.

## Self-service portal

- Public page: `/b/<token>` (outside the dashboard auth guard; `noindex`, `Referrer-Policy: no-referrer`).
- Public APIs: `GET /api/portal/appointments/<token>`, `GET .../availability` (14-day horizon, same service/staff), `POST .../reschedule`, `POST .../cancel`.
- Tokens are HMAC-SHA256 base64url with payload `{v:1, aid, apid, exp, scope:'portal'}`. Expiry = `max(issued + 7d, min(starts_at + 48h, issued + 90d))`. Tokens are re-issued in confirmations/reminders; no token storage.
- Responses are `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`; rate limited per IP+token and per appointment (`portalView` 60/min, `portalAction` 10/min). Invalid tokens → 401, expired → 410, unknown/cross-tenant appointment → generic 404, missing secret → 503.
- Writes require the scheduling module/global flag and `portal_enabled`; reads remain available for a valid token when the plan lapses (so customers can still see their appointment). Writes use the booking RPCs with `actor_type='portal'`, respecting cancellation/reschedule windows and updating reminders transactionally.
- Audit: `appointment_events` rows with `actor_type='portal'` for reschedules/cancellations.

## Privacy / PHI

Appointment notes are never included in LLM prompts, WhatsApp messages, reminders, portal responses or logs. Portal summary exposes only business/service/staff/time/status/policy/price data — never contact name/phone, notes, account id or other appointments.
