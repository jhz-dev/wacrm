-- ============================================================
-- 097_scheduling_core.sql — scheduling module core (S1)
--
-- Expand-only / idempotent. Adds the in-house scheduling tables,
-- anti-double-booking exclusion constraint, RLS/grants, service-role
-- only booking RPCs and redeclares redeem_invitation to guard every
-- new account-scoped table. No existing table is altered.
--
-- Notes:
--  - All timestamps are timestamptz UTC; local rules are evaluated in
--    the staff IANA timezone with Postgres `AT TIME ZONE` (DST-safe).
--  - Appointment notes are PHI-limited: never copied into events,
--    calendar payloads or WhatsApp messages.
--  - `pending_payment` is reserved for the S6 deposits slice; the
--    exclusion constraint already covers it so 099 is additive.
-- ============================================================

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Pure helper used by the scheduling_settings CHECK: validates every
-- reminder offset is within 5..20160 minutes and at most 5 offsets.
CREATE OR REPLACE FUNCTION public.scheduling_valid_reminder_offsets(
  p_offsets integer[]
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT p_offsets IS NOT NULL
     AND cardinality(p_offsets) <= 5
     AND NOT EXISTS (
       SELECT 1 FROM unnest(p_offsets) AS v
       WHERE v IS NULL OR v < 5 OR v > 20160
     );
$$;

REVOKE ALL ON FUNCTION public.scheduling_valid_reminder_offsets(integer[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.scheduling_valid_reminder_offsets(integer[]) TO authenticated, service_role;

-- ============================================================
-- 1. Per-account policies
-- ============================================================
CREATE TABLE IF NOT EXISTS public.scheduling_settings (
  account_id                   uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  timezone                     text NOT NULL DEFAULT 'America/Bogota'
                               CHECK (char_length(btrim(timezone)) BETWEEN 1 AND 64),
  slot_interval_min            integer NOT NULL DEFAULT 15 CHECK (slot_interval_min BETWEEN 5 AND 60),
  min_notice_min               integer NOT NULL DEFAULT 60 CHECK (min_notice_min BETWEEN 0 AND 10080),
  max_future_days              integer NOT NULL DEFAULT 60 CHECK (max_future_days BETWEEN 1 AND 365),
  hold_ttl_min                 integer NOT NULL DEFAULT 10 CHECK (hold_ttl_min BETWEEN 1 AND 30),
  reminders_enabled            boolean NOT NULL DEFAULT true,
  reminder_offsets_min         integer[] NOT NULL DEFAULT '{1440,120}'
                               CHECK (public.scheduling_valid_reminder_offsets(reminder_offsets_min)),
  reminder_template_name       text,
  reminder_template_language   text,
  cancellation_window_hours    integer NOT NULL DEFAULT 2 CHECK (cancellation_window_hours BETWEEN 0 AND 168),
  reschedule_window_hours      integer NOT NULL DEFAULT 2 CHECK (reschedule_window_hours BETWEEN 0 AND 168),
  cancellation_policy_text     text CHECK (cancellation_policy_text IS NULL OR char_length(cancellation_policy_text) <= 1000),
  portal_enabled               boolean NOT NULL DEFAULT true,
  auto_confirm                 boolean NOT NULL DEFAULT true,
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS set_updated_at ON public.scheduling_settings;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.scheduling_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 2. Services catalog
-- ============================================================
CREATE TABLE IF NOT EXISTS public.scheduling_services (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name                 text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description          text CHECK (description IS NULL OR char_length(description) <= 1000),
  duration_min         integer NOT NULL CHECK (duration_min BETWEEN 5 AND 480),
  buffer_before_min    integer NOT NULL DEFAULT 0 CHECK (buffer_before_min BETWEEN 0 AND 120),
  buffer_after_min     integer NOT NULL DEFAULT 0 CHECK (buffer_after_min BETWEEN 0 AND 120),
  price_cents          integer CHECK (price_cents IS NULL OR price_cents >= 0),
  active               boolean NOT NULL DEFAULT true,
  location_mode        text NOT NULL DEFAULT 'in_person'
                       CHECK (location_mode IN ('in_person', 'virtual', 'phone', 'other')),
  location_text        text CHECK (location_text IS NULL OR char_length(location_text) <= 300),
  color                text CHECK (color IS NULL OR char_length(color) <= 32),
  sort_order           integer NOT NULL DEFAULT 0,
  capacity             integer NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 500),
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scheduling_services_account_active
  ON public.scheduling_services (account_id, active);

DROP TRIGGER IF EXISTS set_updated_at ON public.scheduling_services;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.scheduling_services
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 3. Staff / resources
-- ============================================================
CREATE TABLE IF NOT EXISTS public.scheduling_staff (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id      uuid REFERENCES profiles(user_id) ON DELETE SET NULL,
  name         text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  title        text CHECK (title IS NULL OR char_length(title) <= 120),
  timezone     text NOT NULL DEFAULT 'America/Bogota'
               CHECK (char_length(btrim(timezone)) BETWEEN 1 AND 64),
  color        text CHECK (color IS NULL OR char_length(color) <= 32),
  active       boolean NOT NULL DEFAULT true,
  sort_order   integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scheduling_staff_account_active
  ON public.scheduling_staff (account_id, active);

DROP TRIGGER IF EXISTS set_updated_at ON public.scheduling_staff;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.scheduling_staff
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- A staff row may optionally map to a member of the SAME account.
CREATE OR REPLACE FUNCTION public.scheduling_staff_enforce_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.user_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.user_id = NEW.user_id
        AND p.account_id = NEW.account_id
    ) THEN
      RAISE EXCEPTION 'scheduling_staff.user_id must belong to the same account'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS scheduling_staff_same_account ON public.scheduling_staff;
CREATE TRIGGER scheduling_staff_same_account
  BEFORE INSERT OR UPDATE OF user_id, account_id ON public.scheduling_staff
  FOR EACH ROW EXECUTE FUNCTION public.scheduling_staff_enforce_same_account();

-- ============================================================
-- 4. Service <-> staff assignment
-- ============================================================
CREATE TABLE IF NOT EXISTS public.scheduling_service_staff (
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  service_id   uuid NOT NULL REFERENCES scheduling_services(id) ON DELETE CASCADE,
  staff_id     uuid NOT NULL REFERENCES scheduling_staff(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (service_id, staff_id)
);

CREATE INDEX IF NOT EXISTS idx_scheduling_service_staff_account_staff
  ON public.scheduling_service_staff (account_id, staff_id);

CREATE OR REPLACE FUNCTION public.scheduling_service_staff_enforce_same_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM scheduling_services s
    WHERE s.id = NEW.service_id AND s.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'scheduling_service_staff.service_id does not belong to account'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM scheduling_staff st
    WHERE st.id = NEW.staff_id AND st.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'scheduling_service_staff.staff_id does not belong to account'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS scheduling_service_staff_same_account ON public.scheduling_service_staff;
CREATE TRIGGER scheduling_service_staff_same_account
  BEFORE INSERT OR UPDATE OF account_id, service_id, staff_id ON public.scheduling_service_staff
  FOR EACH ROW EXECUTE FUNCTION public.scheduling_service_staff_enforce_same_account();

-- ============================================================
-- 5. Weekly availability rules (0 = Sunday, JS convention)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.scheduling_availability_rules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  staff_id     uuid NOT NULL REFERENCES scheduling_staff(id) ON DELETE CASCADE,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_local  time NOT NULL,
  end_local    time NOT NULL,
  valid_from   date,
  valid_to     date,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scheduling_availability_rules_time_order CHECK (start_local < end_local),
  CONSTRAINT scheduling_availability_rules_date_order CHECK (
    valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from
  )
);

CREATE INDEX IF NOT EXISTS idx_scheduling_availability_rules_staff_weekday
  ON public.scheduling_availability_rules (staff_id, weekday);

-- ============================================================
-- 6. Time off blocks and one-off extra availability
-- ============================================================
CREATE TABLE IF NOT EXISTS public.scheduling_time_off (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  staff_id     uuid NOT NULL REFERENCES scheduling_staff(id) ON DELETE CASCADE,
  kind         text NOT NULL DEFAULT 'block' CHECK (kind IN ('block', 'extra')),
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  reason       text CHECK (reason IS NULL OR char_length(reason) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scheduling_time_off_ends_after_starts CHECK (ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS idx_scheduling_time_off_account_staff_start
  ON public.scheduling_time_off (account_id, staff_id, starts_at);

-- ============================================================
-- 7. Appointments
-- ============================================================
CREATE TABLE IF NOT EXISTS public.appointments (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id            uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  conversation_id       uuid REFERENCES conversations(id) ON DELETE SET NULL,
  service_id            uuid NOT NULL REFERENCES scheduling_services(id) ON DELETE RESTRICT,
  staff_id              uuid NOT NULL REFERENCES scheduling_staff(id) ON DELETE RESTRICT,
  starts_at             timestamptz NOT NULL,
  ends_at               timestamptz NOT NULL,
  blocked_starts_at     timestamptz NOT NULL,
  blocked_ends_at       timestamptz NOT NULL,
  timezone              text NOT NULL DEFAULT 'America/Bogota'
                        CHECK (char_length(btrim(timezone)) BETWEEN 1 AND 64),
  status                text NOT NULL
                        CHECK (status IN ('held', 'pending_payment', 'confirmed', 'completed', 'cancelled', 'no_show', 'expired')),
  source                text NOT NULL CHECK (source IN ('ai', 'human', 'portal')),
  notes                 text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  price_cents           integer CHECK (price_cents IS NULL OR price_cents >= 0),
  hold_expires_at       timestamptz,
  idempotency_key       uuid,
  reschedule_count      integer NOT NULL DEFAULT 0 CHECK (reschedule_count >= 0),
  cancelled_at          timestamptz,
  cancel_reason         text CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 200),
  cancelled_by          text CHECK (cancelled_by IS NULL OR cancelled_by IN ('ai', 'human', 'portal', 'system')),
  external_provider     text,
  external_event_id     text,
  calendar_sync_status  text NOT NULL DEFAULT 'not_applicable'
                        CHECK (calendar_sync_status IN ('not_applicable', 'pending', 'synced', 'failed')),
  calendar_sync_error   text,
  created_by            uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT appointments_time_order CHECK (ends_at > starts_at),
  CONSTRAINT appointments_blocked_range CHECK (
    blocked_starts_at <= starts_at AND blocked_ends_at >= ends_at
  ),
  CONSTRAINT appointments_hold_requires_expiry CHECK (
    status NOT IN ('held', 'pending_payment') OR hold_expires_at IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_appointments_account_idempotency
  ON public.appointments (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_appointments_account_starts
  ON public.appointments (account_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_account_staff_starts
  ON public.appointments (account_id, staff_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_account_contact_starts
  ON public.appointments (account_id, contact_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_holds_expiry
  ON public.appointments (account_id, status, hold_expires_at)
  WHERE status IN ('held', 'pending_payment');
CREATE INDEX IF NOT EXISTS idx_appointments_calendar_pending
  ON public.appointments (account_id, calendar_sync_status)
  WHERE calendar_sync_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_appointments_external_event
  ON public.appointments (account_id, external_provider, external_event_id);

-- Anti-double-booking authority. Holds/pending/confirmed block the
-- staff member's [blocked_starts_at, blocked_ends_at) (buffers included).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'appointments_no_overlap'
      AND conrelid = 'public.appointments'::regclass
  ) THEN
    ALTER TABLE public.appointments
      ADD CONSTRAINT appointments_no_overlap
      EXCLUDE USING gist (
        staff_id WITH =,
        tstzrange(blocked_starts_at, blocked_ends_at, '[)') WITH &&
      )
      WHERE (status IN ('held', 'pending_payment', 'confirmed'));
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS set_updated_at ON public.appointments;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.appointments
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 8. Appointment events (audit + calendar outbox)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.appointment_events (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id                uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  appointment_id            uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  event_type                text NOT NULL,
  actor_type                text NOT NULL CHECK (actor_type IN ('ai', 'user', 'portal', 'system')),
  actor_id                  uuid,
  payload                   jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key           uuid,
  calendar_processed_at     timestamptz,
  calendar_attempts         integer NOT NULL DEFAULT 0 CHECK (calendar_attempts >= 0),
  calendar_next_attempt_at  timestamptz,
  calendar_error            text,
  created_at                timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_appointment_events_account_idempotency
  ON public.appointment_events (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_appointment_events_calendar_outbox
  ON public.appointment_events (account_id, calendar_processed_at, calendar_next_attempt_at)
  WHERE calendar_processed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_appointment_events_appointment
  ON public.appointment_events (appointment_id, created_at);

-- ============================================================
-- 9. Appointment reminders
-- ============================================================
CREATE TABLE IF NOT EXISTS public.appointment_reminders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  appointment_id   uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  offset_minutes   integer NOT NULL CHECK (offset_minutes > 0),
  run_at           timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'cancelled')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  sent_at          timestamptz,
  message_id       text,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT appointment_reminders_appointment_offset_key
    UNIQUE (appointment_id, offset_minutes)
);

CREATE INDEX IF NOT EXISTS idx_appointment_reminders_drain
  ON public.appointment_reminders (account_id, status, run_at);

DROP TRIGGER IF EXISTS set_updated_at ON public.appointment_reminders;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.appointment_reminders
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 10. RLS + grants
-- ============================================================
-- Catalog/config tables: members read, admins write.
ALTER TABLE public.scheduling_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduling_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduling_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduling_service_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduling_availability_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduling_time_off ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_table text;
  v_catalog_tables text[] := ARRAY[
    'scheduling_settings', 'scheduling_services', 'scheduling_staff',
    'scheduling_service_staff', 'scheduling_availability_rules', 'scheduling_time_off'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_catalog_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_select', v_table);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT USING (is_account_member(account_id))',
      v_table || '_select', v_table
    );
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_insert', v_table);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT WITH CHECK (is_account_member(account_id, ''admin''))',
      v_table || '_insert', v_table
    );
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_update', v_table);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR UPDATE USING (is_account_member(account_id, ''admin'')) WITH CHECK (is_account_member(account_id, ''admin''))',
      v_table || '_update', v_table
    );
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_delete', v_table);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR DELETE USING (is_account_member(account_id, ''admin''))',
      v_table || '_delete', v_table
    );
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_table);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated', v_table);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_table);
  END LOOP;
END;
$$;

-- Transaction tables: members read only; writes exclusively service_role.
ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointment_reminders ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_table text;
  v_tx_tables text[] := ARRAY['appointments', 'appointment_events', 'appointment_reminders'];
BEGIN
  FOREACH v_table IN ARRAY v_tx_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_select', v_table);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT USING (is_account_member(account_id))',
      v_table || '_select', v_table
    );
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_table);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated', v_table);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_table);
  END LOOP;
END;
$$;

-- ============================================================
-- 11. Internal helpers (callable only by owner/service RPCs)
-- ============================================================
-- Calendar tables arrive in S5 (098). These helpers stay dynamic so
-- 097 is forward-compatible and fail-closed once they exist.
CREATE OR REPLACE FUNCTION public.scheduling_staff_calendar_blocked(
  p_account_id uuid,
  p_staff_id   uuid,
  p_now        timestamptz
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_blocked boolean := false;
BEGIN
  IF to_regclass('public.calendar_integrations') IS NULL THEN
    RETURN false;
  END IF;
  EXECUTE $q$
    SELECT EXISTS (
      SELECT 1 FROM public.calendar_integrations ci
      WHERE ci.account_id = $1
        AND ci.staff_id = $2
        AND (
          ci.status IN ('needs_reauth', 'error')
          OR (
            ci.status = 'connected'
            AND (ci.last_synced_at IS NULL OR ci.last_synced_at < $3)
          )
        )
    )
  $q$
  INTO v_blocked
  USING p_account_id, p_staff_id, p_now - interval '15 minutes';
  RETURN COALESCE(v_blocked, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.scheduling_staff_has_connected_calendar(
  p_account_id uuid,
  p_staff_id   uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_has boolean := false;
BEGIN
  IF to_regclass('public.calendar_integrations') IS NULL THEN
    RETURN false;
  END IF;
  EXECUTE $q$
    SELECT EXISTS (
      SELECT 1 FROM public.calendar_integrations ci
      WHERE ci.account_id = $1 AND ci.staff_id = $2 AND ci.status = 'connected'
    )
  $q$
  INTO v_has
  USING p_account_id, p_staff_id;
  RETURN COALESCE(v_has, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.scheduling_busy_block_conflict(
  p_account_id uuid,
  p_staff_id   uuid,
  p_starts_at  timestamptz,
  p_ends_at    timestamptz
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conflict boolean := false;
BEGIN
  IF to_regclass('public.calendar_busy_blocks') IS NULL
     OR to_regclass('public.calendar_integrations') IS NULL THEN
    RETURN false;
  END IF;
  EXECUTE $q$
    SELECT EXISTS (
      SELECT 1
      FROM public.calendar_busy_blocks b
      JOIN public.calendar_integrations ci ON ci.id = b.integration_id
      WHERE ci.account_id = $1
        AND ci.staff_id = $2
        AND tstzrange(b.starts_at, b.ends_at, '[)')
            && tstzrange($3, $4, '[)')
    )
  $q$
  INTO v_conflict
  USING p_account_id, p_staff_id, p_starts_at, p_ends_at;
  RETURN COALESCE(v_conflict, false);
END;
$$;

-- Validates tenancy, service/staff association, calendar fail-closed,
-- min notice / max future, weekly rules + extra windows, time-off
-- blocks, calendar busy blocks. Returns error_code = NULL on success
-- plus the computed ranges/timezone/price snapshot.
CREATE OR REPLACE FUNCTION public.scheduling_validate_slot(
  p_account_id       uuid,
  p_service_id       uuid,
  p_staff_id         uuid,
  p_starts_at        timestamptz,
  p_contact_id       uuid,
  p_conversation_id  uuid,
  p_check_contact    boolean,
  p_now              timestamptz
) RETURNS TABLE (
  error_code          text,
  ends_at             timestamptz,
  blocked_starts_at   timestamptz,
  blocked_ends_at     timestamptz,
  timezone            text,
  price_cents         integer,
  service_name        text,
  staff_name          text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now             timestamptz := COALESCE(p_now, now());
  v_service         scheduling_services%ROWTYPE;
  v_staff           scheduling_staff%ROWTYPE;
  v_settings        scheduling_settings%ROWTYPE;
  v_tz              text;
  v_min_notice      integer;
  v_max_future_days integer;
  v_ends            timestamptz;
  v_blocked_starts  timestamptz;
  v_blocked_ends    timestamptz;
  v_local_start     timestamp;
  v_local_end       timestamp;
  v_rule_ok         boolean := false;
  v_extra_ok        boolean := false;
BEGIN
  IF p_starts_at IS NULL THEN
    RETURN QUERY SELECT 'invalid_slot'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO v_service
  FROM scheduling_services s
  WHERE s.id = p_service_id AND s.account_id = p_account_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'service_not_found'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF NOT v_service.active THEN
    RETURN QUERY SELECT 'service_inactive'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_service.capacity > 1 THEN
    RETURN QUERY SELECT 'classes_not_supported'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO v_staff
  FROM scheduling_staff st
  WHERE st.id = p_staff_id AND st.account_id = p_account_id AND st.active;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'staff_not_found'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM scheduling_service_staff ss
    WHERE ss.account_id = p_account_id
      AND ss.service_id = p_service_id
      AND ss.staff_id = p_staff_id
  ) THEN
    RETURN QUERY SELECT 'staff_not_assigned'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF p_check_contact THEN
    IF p_contact_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM contacts c
      WHERE c.id = p_contact_id AND c.account_id = p_account_id
    ) THEN
      RETURN QUERY SELECT 'contact_not_found'::text, NULL::timestamptz, NULL::timestamptz,
        NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
      RETURN;
    END IF;
    IF p_conversation_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM conversations cv
      WHERE cv.id = p_conversation_id
        AND cv.account_id = p_account_id
        AND cv.contact_id = p_contact_id
    ) THEN
      RETURN QUERY SELECT 'conversation_not_found'::text, NULL::timestamptz, NULL::timestamptz,
        NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
      RETURN;
    END IF;
  END IF;

  IF scheduling_staff_calendar_blocked(p_account_id, p_staff_id, v_now) THEN
    RETURN QUERY SELECT 'calendar_unavailable'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO v_settings FROM scheduling_settings s WHERE s.account_id = p_account_id;
  v_tz := COALESCE(NULLIF(btrim(v_staff.timezone), ''), NULLIF(btrim(v_settings.timezone), ''), 'America/Bogota');
  v_min_notice := COALESCE(v_settings.min_notice_min, 60);
  v_max_future_days := COALESCE(v_settings.max_future_days, 60);

  v_ends := p_starts_at + make_interval(mins => v_service.duration_min);
  v_blocked_starts := p_starts_at - make_interval(mins => v_service.buffer_before_min);
  v_blocked_ends := v_ends + make_interval(mins => v_service.buffer_after_min);

  IF p_starts_at < v_now + make_interval(mins => v_min_notice) THEN
    RETURN QUERY SELECT 'min_notice'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF p_starts_at > v_now + make_interval(days => v_max_future_days) THEN
    RETURN QUERY SELECT 'max_future'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  v_local_start := p_starts_at AT TIME ZONE v_tz;
  v_local_end := v_ends AT TIME ZONE v_tz;

  SELECT EXISTS (
    SELECT 1 FROM scheduling_availability_rules r
    WHERE r.account_id = p_account_id
      AND r.staff_id = p_staff_id
      AND r.weekday = EXTRACT(DOW FROM v_local_start)::smallint
      AND v_local_start::date = v_local_end::date
      AND v_local_start::time >= r.start_local
      AND v_local_end::time <= r.end_local
      AND (r.valid_from IS NULL OR v_local_start::date >= r.valid_from)
      AND (r.valid_to IS NULL OR v_local_start::date <= r.valid_to)
  ) INTO v_rule_ok;

  IF NOT v_rule_ok THEN
    SELECT EXISTS (
      SELECT 1 FROM scheduling_time_off t
      WHERE t.account_id = p_account_id
        AND t.staff_id = p_staff_id
        AND t.kind = 'extra'
        AND t.starts_at <= p_starts_at
        AND t.ends_at >= v_ends
    ) INTO v_extra_ok;
  END IF;

  IF NOT v_rule_ok AND NOT v_extra_ok THEN
    RETURN QUERY SELECT 'outside_availability'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM scheduling_time_off t
    WHERE t.account_id = p_account_id
      AND t.staff_id = p_staff_id
      AND t.kind = 'block'
      AND tstzrange(t.starts_at, t.ends_at, '[)')
          && tstzrange(v_blocked_starts, v_blocked_ends, '[)')
  ) THEN
    RETURN QUERY SELECT 'time_off'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF scheduling_busy_block_conflict(p_account_id, p_staff_id, v_blocked_starts, v_blocked_ends) THEN
    RETURN QUERY SELECT 'slot_taken'::text, NULL::timestamptz, NULL::timestamptz,
      NULL::timestamptz, NULL::text, NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT NULL::text, v_ends, v_blocked_starts, v_blocked_ends,
    v_tz, v_service.price_cents, v_service.name, v_staff.name;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_staff_calendar_blocked(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.scheduling_staff_has_connected_calendar(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.scheduling_busy_block_conflict(uuid, uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.scheduling_validate_slot(uuid, uuid, uuid, timestamptz, uuid, uuid, boolean, timestamptz) FROM PUBLIC, anon, authenticated;

-- ============================================================
-- 12. Expire stale holds (opportunistic in writes + cron)
-- ============================================================
CREATE OR REPLACE FUNCTION public.scheduling_expire_stale_holds(
  p_account_id uuid,
  p_staff_id   uuid DEFAULT NULL,
  p_now        timestamptz DEFAULT now()
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now   timestamptz := COALESCE(p_now, now());
  v_count integer := 0;
BEGIN
  WITH expired AS (
    UPDATE appointments a
    SET status = 'expired',
        hold_expires_at = NULL
    WHERE a.account_id = p_account_id
      AND a.status IN ('held', 'pending_payment')
      AND a.hold_expires_at IS NOT NULL
      AND a.hold_expires_at <= v_now
      AND (p_staff_id IS NULL OR a.staff_id = p_staff_id)
    RETURNING a.id, a.account_id
  )
  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, payload
  )
  SELECT e.account_id, e.id, 'expired', 'system',
         jsonb_build_object('reason', 'hold_expired')
  FROM expired e;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_expire_stale_holds(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scheduling_expire_stale_holds(uuid, uuid, timestamptz) TO service_role;

-- ============================================================
-- 13. Create hold
-- ============================================================
CREATE OR REPLACE FUNCTION public.scheduling_create_hold(
  p_account_id       uuid,
  p_service_id       uuid,
  p_staff_id         uuid,
  p_starts_at        timestamptz,
  p_contact_id       uuid,
  p_conversation_id  uuid,
  p_source           text,
  p_idempotency_key  uuid,
  p_now              timestamptz DEFAULT now()
) RETURNS TABLE (
  ok              boolean,
  error_code      text,
  appointment_id  uuid,
  expires_at      timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now          timestamptz := COALESCE(p_now, now());
  v_existing     appointments%ROWTYPE;
  v_err          text;
  v_ends         timestamptz;
  v_blocked_from timestamptz;
  v_blocked_to   timestamptz;
  v_tz           text;
  v_price        integer;
  v_service_name text;
  v_staff_name   text;
  v_hold_ttl     integer := 10;
  v_expires      timestamptz;
  v_appt_id      uuid;
  v_actor_type   text;
BEGIN
  IF p_source NOT IN ('ai', 'human', 'portal') THEN
    RETURN QUERY SELECT false, 'invalid_source'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM appointments a
    WHERE a.account_id = p_account_id AND a.idempotency_key = p_idempotency_key;
    IF FOUND THEN
      IF v_existing.status IN ('held', 'pending_payment', 'confirmed') THEN
        RETURN QUERY SELECT true, NULL::text, v_existing.id,
          COALESCE(v_existing.hold_expires_at, v_existing.ends_at);
      ELSE
        RETURN QUERY SELECT false, 'idempotency_conflict'::text, NULL::uuid, NULL::timestamptz;
      END IF;
      RETURN;
    END IF;
  END IF;

  SELECT v1.error_code, v1.ends_at, v1.blocked_starts_at, v1.blocked_ends_at,
         v1.timezone, v1.price_cents, v1.service_name, v1.staff_name
    INTO v_err, v_ends, v_blocked_from, v_blocked_to,
         v_tz, v_price, v_service_name, v_staff_name
  FROM scheduling_validate_slot(
    p_account_id, p_service_id, p_staff_id, p_starts_at,
    p_contact_id, p_conversation_id, true, v_now
  ) v1;

  IF v_err IS NOT NULL THEN
    RETURN QUERY SELECT false, v_err, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT COALESCE(s.hold_ttl_min, 10) INTO v_hold_ttl
  FROM scheduling_settings s
  WHERE s.account_id = p_account_id;
  v_hold_ttl := COALESCE(v_hold_ttl, 10);
  v_expires := v_now + make_interval(mins => v_hold_ttl);

  PERFORM scheduling_expire_stale_holds(p_account_id, p_staff_id, v_now);

  BEGIN
    INSERT INTO appointments (
      account_id, contact_id, conversation_id, service_id, staff_id,
      starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone,
      status, source, price_cents, hold_expires_at, idempotency_key,
      calendar_sync_status
    )
    VALUES (
      p_account_id, p_contact_id, p_conversation_id, p_service_id, p_staff_id,
      p_starts_at, v_ends, v_blocked_from, v_blocked_to, v_tz,
      'held', p_source, v_price, v_expires, p_idempotency_key,
      CASE WHEN scheduling_staff_has_connected_calendar(p_account_id, p_staff_id)
           THEN 'pending' ELSE 'not_applicable' END
    )
    RETURNING id INTO v_appt_id;
  EXCEPTION
    WHEN exclusion_violation THEN
      RETURN QUERY SELECT false, 'slot_taken'::text, NULL::uuid, NULL::timestamptz;
      RETURN;
    WHEN unique_violation THEN
      IF p_idempotency_key IS NOT NULL THEN
        SELECT * INTO v_existing
        FROM appointments a
        WHERE a.account_id = p_account_id AND a.idempotency_key = p_idempotency_key;
        IF FOUND AND v_existing.status IN ('held', 'pending_payment', 'confirmed') THEN
          RETURN QUERY SELECT true, NULL::text, v_existing.id,
            COALESCE(v_existing.hold_expires_at, v_existing.ends_at);
          RETURN;
        END IF;
      END IF;
      RETURN QUERY SELECT false, 'idempotency_conflict'::text, NULL::uuid, NULL::timestamptz;
      RETURN;
  END;

  v_actor_type := CASE p_source WHEN 'ai' THEN 'ai' WHEN 'portal' THEN 'portal' ELSE 'user' END;
  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, payload
  )
  VALUES (
    p_account_id, v_appt_id, 'hold_created', v_actor_type,
    jsonb_build_object(
      'starts_at', p_starts_at, 'ends_at', v_ends,
      'staff_id', p_staff_id, 'service_id', p_service_id,
      'source', p_source, 'expires_at', v_expires
    )
  );

  RETURN QUERY SELECT true, NULL::text, v_appt_id, v_expires;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_create_hold(uuid, uuid, uuid, timestamptz, uuid, uuid, text, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scheduling_create_hold(uuid, uuid, uuid, timestamptz, uuid, uuid, text, uuid, timestamptz)
  TO service_role;

-- ============================================================
-- 14. Book appointment (from valid hold or atomically direct)
-- ============================================================
CREATE OR REPLACE FUNCTION public.scheduling_book_appointment(
  p_account_id       uuid,
  p_contact_id       uuid,
  p_conversation_id  uuid,
  p_service_id       uuid,
  p_staff_id         uuid,
  p_starts_at        timestamptz,
  p_hold_id          uuid DEFAULT NULL,
  p_source           text DEFAULT 'ai',
  p_notes            text DEFAULT NULL,
  p_idempotency_key  uuid DEFAULT NULL,
  p_now              timestamptz DEFAULT now()
) RETURNS TABLE (
  ok              boolean,
  error_code      text,
  appointment_id  uuid,
  status          text,
  expires_at      timestamptz,
  starts_at       timestamptz,
  ends_at         timestamptz,
  timezone        text,
  service_id      uuid,
  staff_id        uuid,
  price_cents     integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_now           timestamptz := COALESCE(p_now, now());
  v_existing      appointments%ROWTYPE;
  v_hold          appointments%ROWTYPE;
  v_err           text;
  v_ends          timestamptz;
  v_blocked_from  timestamptz;
  v_blocked_to    timestamptz;
  v_tz            text;
  v_price         integer;
  v_service_name  text;
  v_staff_name    text;
  v_hold_ttl      integer;
  v_appt_id       uuid;
  v_actor_type    text;
  v_settings      scheduling_settings%ROWTYPE;
  v_rem_enabled   boolean;
  v_rem_offsets   integer[];
  v_cal_status    text;
  v_validate_now  timestamptz;
BEGIN
  IF p_source NOT IN ('ai', 'human', 'portal') THEN
    RETURN QUERY SELECT false, 'invalid_source'::text, NULL::uuid, NULL::text,
      NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::uuid, NULL::uuid, NULL::integer;
    RETURN;
  END IF;

  IF p_notes IS NOT NULL AND char_length(p_notes) > 1000 THEN
    RETURN QUERY SELECT false, 'invalid_notes'::text, NULL::uuid, NULL::text,
      NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::uuid, NULL::uuid, NULL::integer;
    RETURN;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM appointments a
    WHERE a.account_id = p_account_id AND a.idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN QUERY SELECT true, NULL::text, v_existing.id, v_existing.status,
        v_existing.hold_expires_at, v_existing.starts_at, v_existing.ends_at,
        v_existing.timezone, v_existing.service_id, v_existing.staff_id,
        v_existing.price_cents;
      RETURN;
    END IF;
  END IF;

  IF p_hold_id IS NOT NULL THEN
    PERFORM scheduling_expire_stale_holds(p_account_id, p_staff_id, v_now);

    SELECT * INTO v_hold
    FROM appointments a
    WHERE a.id = p_hold_id AND a.account_id = p_account_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT false, 'hold_not_found'::text, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer;
      RETURN;
    END IF;

    IF v_hold.status = 'confirmed'
       AND p_idempotency_key IS NOT NULL
       AND v_hold.idempotency_key = p_idempotency_key THEN
      RETURN QUERY SELECT true, NULL::text, v_hold.id, v_hold.status,
        v_hold.hold_expires_at, v_hold.starts_at, v_hold.ends_at,
        v_hold.timezone, v_hold.service_id, v_hold.staff_id,
        v_hold.price_cents;
      RETURN;
    END IF;

    IF v_hold.status <> 'held'
       OR v_hold.hold_expires_at IS NULL
       OR v_hold.hold_expires_at <= v_now THEN
      RETURN QUERY SELECT false, 'hold_expired'::text, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer;
      RETURN;
    END IF;

    IF v_hold.contact_id <> p_contact_id
       OR v_hold.service_id <> p_service_id
       OR v_hold.staff_id <> p_staff_id
       OR v_hold.starts_at <> p_starts_at THEN
      RETURN QUERY SELECT false, 'hold_mismatch'::text, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer;
      RETURN;
    END IF;

    -- Re-validate catalog/time rules as of the hold creation instant so
    -- a slot right on the min-notice boundary remains bookable while the
    -- hold is alive. Added time-off / calendar issues still reject.
    v_validate_now := LEAST(v_now, v_hold.created_at);

    SELECT v1.error_code, v1.ends_at, v1.blocked_starts_at, v1.blocked_ends_at,
           v1.timezone, v1.price_cents, v1.service_name, v1.staff_name
      INTO v_err, v_ends, v_blocked_from, v_blocked_to,
           v_tz, v_price, v_service_name, v_staff_name
    FROM scheduling_validate_slot(
      p_account_id, p_service_id, p_staff_id, p_starts_at,
      p_contact_id, p_conversation_id, true, v_validate_now
    ) v1;

    IF v_err IS NOT NULL THEN
      RETURN QUERY SELECT false, v_err, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer;
      RETURN;
    END IF;

    v_cal_status := CASE
      WHEN scheduling_staff_has_connected_calendar(p_account_id, p_staff_id)
      THEN 'pending' ELSE v_hold.calendar_sync_status END;

    BEGIN
      UPDATE appointments a
      SET status = 'confirmed',
          hold_expires_at = NULL,
          conversation_id = COALESCE(p_conversation_id, a.conversation_id),
          notes = p_notes,
          price_cents = COALESCE(a.price_cents, v_price),
          idempotency_key = COALESCE(p_idempotency_key, a.idempotency_key),
          calendar_sync_status = v_cal_status,
          updated_at = now()
      WHERE a.id = v_hold.id AND a.account_id = p_account_id
      RETURNING a.id INTO v_appt_id;
    EXCEPTION
      WHEN exclusion_violation THEN
        RETURN QUERY SELECT false, 'slot_taken'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer;
        RETURN;
      WHEN unique_violation THEN
        RETURN QUERY SELECT false, 'idempotency_conflict'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer;
        RETURN;
    END;
    v_appt_id := COALESCE(v_appt_id, v_hold.id);
  ELSE
    SELECT v1.error_code, v1.ends_at, v1.blocked_starts_at, v1.blocked_ends_at,
           v1.timezone, v1.price_cents, v1.service_name, v1.staff_name
      INTO v_err, v_ends, v_blocked_from, v_blocked_to,
           v_tz, v_price, v_service_name, v_staff_name
    FROM scheduling_validate_slot(
      p_account_id, p_service_id, p_staff_id, p_starts_at,
      p_contact_id, p_conversation_id, true, v_now
    ) v1;

    IF v_err IS NOT NULL THEN
      RETURN QUERY SELECT false, v_err, NULL::uuid, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::uuid, NULL::uuid, NULL::integer;
      RETURN;
    END IF;

    PERFORM scheduling_expire_stale_holds(p_account_id, p_staff_id, v_now);

    v_cal_status := CASE
      WHEN scheduling_staff_has_connected_calendar(p_account_id, p_staff_id)
      THEN 'pending' ELSE 'not_applicable' END;

    BEGIN
      INSERT INTO appointments (
        account_id, contact_id, conversation_id, service_id, staff_id,
        starts_at, ends_at, blocked_starts_at, blocked_ends_at, timezone,
        status, source, notes, price_cents, hold_expires_at, idempotency_key,
        calendar_sync_status
      )
      VALUES (
        p_account_id, p_contact_id, p_conversation_id, p_service_id, p_staff_id,
        p_starts_at, v_ends, v_blocked_from, v_blocked_to, v_tz,
        'confirmed', p_source, p_notes, v_price, NULL, p_idempotency_key,
        v_cal_status
      )
      RETURNING id INTO v_appt_id;
    EXCEPTION
      WHEN exclusion_violation THEN
        RETURN QUERY SELECT false, 'slot_taken'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer;
        RETURN;
      WHEN unique_violation THEN
        IF p_idempotency_key IS NOT NULL THEN
          SELECT * INTO v_existing
          FROM appointments a
          WHERE a.account_id = p_account_id AND a.idempotency_key = p_idempotency_key;
          IF FOUND THEN
            RETURN QUERY SELECT true, NULL::text, v_existing.id, v_existing.status,
              v_existing.hold_expires_at, v_existing.starts_at, v_existing.ends_at,
              v_existing.timezone, v_existing.service_id, v_existing.staff_id,
              v_existing.price_cents;
            RETURN;
          END IF;
        END IF;
        RETURN QUERY SELECT false, 'idempotency_conflict'::text, NULL::uuid, NULL::text,
          NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text,
          NULL::uuid, NULL::uuid, NULL::integer;
        RETURN;
    END;
  END IF;

  -- Reminders per configured offsets (skip past/non-future runs). The
  -- (appointment_id, offset_minutes) unique key dedupes replays.
  SELECT * INTO v_settings FROM scheduling_settings s WHERE s.account_id = p_account_id;
  v_rem_enabled := COALESCE(v_settings.reminders_enabled, true);
  v_rem_offsets := COALESCE(v_settings.reminder_offsets_min, ARRAY[1440, 120]);

  IF v_rem_enabled THEN
    INSERT INTO appointment_reminders (account_id, appointment_id, offset_minutes, run_at)
    SELECT p_account_id, v_appt_id, off,
           p_starts_at - make_interval(mins => off)
    FROM unnest(v_rem_offsets) AS off
    WHERE p_starts_at - make_interval(mins => off) > v_now
    ON CONFLICT (appointment_id, offset_minutes) DO NOTHING;
  END IF;

  v_actor_type := CASE p_source WHEN 'ai' THEN 'ai' WHEN 'portal' THEN 'portal' ELSE 'user' END;
  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, payload
  )
  VALUES (
    p_account_id, v_appt_id, 'booked', v_actor_type,
    jsonb_build_object(
      'starts_at', p_starts_at, 'ends_at', v_ends,
      'staff_id', p_staff_id, 'service_id', p_service_id,
      'source', p_source, 'hold_id', p_hold_id
    )
  );

  RETURN QUERY SELECT true, NULL::text, v_appt_id, 'confirmed'::text,
    NULL::timestamptz, p_starts_at, v_ends, v_tz,
    p_service_id, p_staff_id, v_price;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_book_appointment(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, text, text, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scheduling_book_appointment(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, text, text, uuid, timestamptz)
  TO service_role;

-- ============================================================
-- 15. Reschedule appointment (in place, policy window for ai/portal)
-- ============================================================
CREATE OR REPLACE FUNCTION public.scheduling_reschedule_appointment(
  p_account_id       uuid,
  p_appointment_id   uuid,
  p_new_staff_id     uuid,
  p_starts_at        timestamptz,
  p_actor_type       text,
  p_actor_id         uuid,
  p_idempotency_key  uuid,
  p_now              timestamptz DEFAULT now()
) RETURNS TABLE (
  ok                boolean,
  error_code        text,
  appointment_id    uuid,
  starts_at         timestamptz,
  ends_at           timestamptz,
  staff_id          uuid,
  timezone          text,
  reschedule_count  integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_now           timestamptz := COALESCE(p_now, now());
  v_event         appointment_events%ROWTYPE;
  v_appt          appointments%ROWTYPE;
  v_settings      scheduling_settings%ROWTYPE;
  v_err           text;
  v_ends          timestamptz;
  v_blocked_from  timestamptz;
  v_blocked_to    timestamptz;
  v_tz            text;
  v_price         integer;
  v_service_name  text;
  v_staff_name    text;
  v_new_staff_id  uuid;
  v_window_hours  integer;
  v_new_count     integer;
  v_event_actor   text;
  v_rem_enabled   boolean;
  v_rem_offsets   integer[];
  v_cal_status    text;
BEGIN
  IF p_actor_type NOT IN ('ai', 'human', 'portal') THEN
    RETURN QUERY SELECT false, 'invalid_actor'::text, NULL::uuid, NULL::timestamptz,
      NULL::timestamptz, NULL::uuid, NULL::text, NULL::integer;
    RETURN;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_event
    FROM appointment_events e
    WHERE e.account_id = p_account_id
      AND e.idempotency_key = p_idempotency_key
      AND e.event_type = 'rescheduled'
    LIMIT 1;
    IF FOUND THEN
      SELECT * INTO v_appt FROM appointments a
      WHERE a.id = v_event.appointment_id AND a.account_id = p_account_id;
      IF FOUND THEN
        RETURN QUERY SELECT true, NULL::text, v_appt.id, v_appt.starts_at, v_appt.ends_at,
          v_appt.staff_id, v_appt.timezone, v_appt.reschedule_count;
        RETURN;
      END IF;
    END IF;
  END IF;

  SELECT * INTO v_appt
  FROM appointments a
  WHERE a.id = p_appointment_id AND a.account_id = p_account_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'not_found'::text, NULL::uuid, NULL::timestamptz,
      NULL::timestamptz, NULL::uuid, NULL::text, NULL::integer;
    RETURN;
  END IF;
  IF v_appt.status <> 'confirmed' THEN
    RETURN QUERY SELECT false, 'invalid_status'::text, NULL::uuid, NULL::timestamptz,
      NULL::timestamptz, NULL::uuid, NULL::text, NULL::integer;
    RETURN;
  END IF;

  SELECT * INTO v_settings FROM scheduling_settings s WHERE s.account_id = p_account_id;
  v_window_hours := COALESCE(v_settings.reschedule_window_hours, 2);
  IF p_actor_type IN ('ai', 'portal')
     AND v_now > v_appt.starts_at - make_interval(hours => v_window_hours) THEN
    RETURN QUERY SELECT false, 'policy_window'::text, NULL::uuid, NULL::timestamptz,
      NULL::timestamptz, NULL::uuid, NULL::text, NULL::integer;
    RETURN;
  END IF;

  v_new_staff_id := COALESCE(p_new_staff_id, v_appt.staff_id);
  SELECT v1.error_code, v1.ends_at, v1.blocked_starts_at, v1.blocked_ends_at,
         v1.timezone, v1.price_cents, v1.service_name, v1.staff_name
    INTO v_err, v_ends, v_blocked_from, v_blocked_to,
         v_tz, v_price, v_service_name, v_staff_name
  FROM scheduling_validate_slot(
    p_account_id, v_appt.service_id, v_new_staff_id, p_starts_at,
    NULL, NULL, false, v_now
  ) v1;

  IF v_err IS NOT NULL THEN
    RETURN QUERY SELECT false, v_err, NULL::uuid, NULL::timestamptz,
      NULL::timestamptz, NULL::uuid, NULL::text, NULL::integer;
    RETURN;
  END IF;

  v_cal_status := CASE
    WHEN scheduling_staff_has_connected_calendar(p_account_id, v_new_staff_id)
    THEN 'pending' ELSE v_appt.calendar_sync_status END;

  BEGIN
    UPDATE appointments a
    SET starts_at = p_starts_at,
        ends_at = v_ends,
        blocked_starts_at = v_blocked_from,
        blocked_ends_at = v_blocked_to,
        staff_id = v_new_staff_id,
        timezone = v_tz,
        price_cents = COALESCE(a.price_cents, v_price),
        reschedule_count = a.reschedule_count + 1,
        calendar_sync_status = v_cal_status,
        updated_at = now()
    WHERE a.id = p_appointment_id AND a.account_id = p_account_id
    RETURNING a.reschedule_count INTO v_new_count;
  EXCEPTION
    WHEN exclusion_violation THEN
      RETURN QUERY SELECT false, 'slot_taken'::text, NULL::uuid, NULL::timestamptz,
        NULL::timestamptz, NULL::uuid, NULL::text, NULL::integer;
      RETURN;
  END;

  UPDATE appointment_reminders r
  SET status = 'cancelled', updated_at = now()
  WHERE r.appointment_id = p_appointment_id
    AND r.account_id = p_account_id
    AND r.status IN ('pending', 'sending');

  v_rem_enabled := COALESCE(v_settings.reminders_enabled, true);
  v_rem_offsets := COALESCE(v_settings.reminder_offsets_min, ARRAY[1440, 120]);
  IF v_rem_enabled THEN
    INSERT INTO appointment_reminders (account_id, appointment_id, offset_minutes, run_at)
    SELECT p_account_id, p_appointment_id, off,
           p_starts_at - make_interval(mins => off)
    FROM unnest(v_rem_offsets) AS off
    WHERE p_starts_at - make_interval(mins => off) > v_now
    ON CONFLICT (appointment_id, offset_minutes) DO UPDATE
      SET run_at = EXCLUDED.run_at,
          status = 'pending',
          attempts = 0,
          sent_at = NULL,
          message_id = NULL,
          error = NULL,
          updated_at = now();
  END IF;

  v_event_actor := CASE p_actor_type WHEN 'ai' THEN 'ai' WHEN 'portal' THEN 'portal' ELSE 'user' END;
  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, actor_id,
    payload, idempotency_key
  )
  VALUES (
    p_account_id, p_appointment_id, 'rescheduled', v_event_actor, p_actor_id,
    jsonb_build_object(
      'old_starts_at', v_appt.starts_at,
      'old_ends_at', v_appt.ends_at,
      'new_starts_at', p_starts_at,
      'new_ends_at', v_ends,
      'old_staff_id', v_appt.staff_id,
      'new_staff_id', v_new_staff_id,
      'old_timezone', v_appt.timezone,
      'new_timezone', v_tz
    ),
    p_idempotency_key
  );

  RETURN QUERY SELECT true, NULL::text, p_appointment_id, p_starts_at, v_ends,
    v_new_staff_id, v_tz, v_new_count;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_reschedule_appointment(uuid, uuid, uuid, timestamptz, text, uuid, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scheduling_reschedule_appointment(uuid, uuid, uuid, timestamptz, text, uuid, uuid, timestamptz)
  TO service_role;

-- ============================================================
-- 16. Cancel appointment (idempotent; policy window for ai/portal)
-- ============================================================
CREATE OR REPLACE FUNCTION public.scheduling_cancel_appointment(
  p_account_id       uuid,
  p_appointment_id   uuid,
  p_actor_type       text,
  p_actor_id         uuid,
  p_reason           text DEFAULT NULL,
  p_idempotency_key  uuid DEFAULT NULL,
  p_now              timestamptz DEFAULT now()
) RETURNS TABLE (
  ok                boolean,
  error_code        text,
  appointment_id    uuid,
  status            text,
  already_cancelled boolean,
  cancelled_at      timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now           timestamptz := COALESCE(p_now, now());
  v_event         appointment_events%ROWTYPE;
  v_appt          appointments%ROWTYPE;
  v_settings      scheduling_settings%ROWTYPE;
  v_window_hours  integer;
  v_cancelled_by  text;
  v_event_actor   text;
  v_cal_status    text;
  v_event_id      uuid;
BEGIN
  IF p_actor_type NOT IN ('ai', 'human', 'portal') THEN
    RETURN QUERY SELECT false, 'invalid_actor'::text, NULL::uuid, NULL::text,
      false, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_reason IS NOT NULL AND char_length(p_reason) > 200 THEN
    RETURN QUERY SELECT false, 'invalid_reason'::text, NULL::uuid, NULL::text,
      false, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_event
    FROM appointment_events e
    WHERE e.account_id = p_account_id
      AND e.idempotency_key = p_idempotency_key
      AND e.event_type = 'cancelled'
    LIMIT 1;
    IF FOUND THEN
      SELECT * INTO v_appt FROM appointments a
      WHERE a.id = v_event.appointment_id AND a.account_id = p_account_id;
      IF FOUND THEN
        RETURN QUERY SELECT true, NULL::text, v_appt.id, v_appt.status, true,
          v_appt.cancelled_at;
        RETURN;
      END IF;
    END IF;
  END IF;

  SELECT * INTO v_appt
  FROM appointments a
  WHERE a.id = p_appointment_id AND a.account_id = p_account_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'not_found'::text, NULL::uuid, NULL::text,
      false, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_appt.status = 'cancelled' THEN
    RETURN QUERY SELECT true, NULL::text, v_appt.id, v_appt.status, true,
      v_appt.cancelled_at;
    RETURN;
  END IF;
  IF v_appt.status NOT IN ('held', 'pending_payment', 'confirmed') THEN
    RETURN QUERY SELECT false, 'invalid_status'::text, NULL::uuid, NULL::text,
      false, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_settings FROM scheduling_settings s WHERE s.account_id = p_account_id;
  v_window_hours := COALESCE(v_settings.cancellation_window_hours, 2);
  IF p_actor_type IN ('ai', 'portal')
     AND v_now > v_appt.starts_at - make_interval(hours => v_window_hours) THEN
    RETURN QUERY SELECT false, 'policy_window'::text, NULL::uuid, NULL::text,
      false, NULL::timestamptz;
    RETURN;
  END IF;

  v_cancelled_by := p_actor_type;
  v_event_actor := CASE p_actor_type WHEN 'ai' THEN 'ai' WHEN 'portal' THEN 'portal' ELSE 'user' END;
  v_cal_status := CASE
    WHEN scheduling_staff_has_connected_calendar(p_account_id, v_appt.staff_id)
    THEN 'pending' ELSE v_appt.calendar_sync_status END;

  UPDATE appointments a
  SET status = 'cancelled',
      cancelled_at = v_now,
      cancelled_by = v_cancelled_by,
      cancel_reason = p_reason,
      hold_expires_at = NULL,
      calendar_sync_status = v_cal_status,
      updated_at = now()
  WHERE a.id = p_appointment_id AND a.account_id = p_account_id;

  UPDATE appointment_reminders r
  SET status = 'cancelled', updated_at = now()
  WHERE r.appointment_id = p_appointment_id
    AND r.account_id = p_account_id
    AND r.status IN ('pending', 'sending');

  INSERT INTO appointment_events (
    account_id, appointment_id, event_type, actor_type, actor_id,
    payload, idempotency_key
  )
  VALUES (
    p_account_id, p_appointment_id, 'cancelled', v_event_actor, p_actor_id,
    jsonb_build_object(
      'old_status', v_appt.status,
      'starts_at', v_appt.starts_at,
      'ends_at', v_appt.ends_at,
      'staff_id', v_appt.staff_id,
      'service_id', v_appt.service_id,
      'reason', p_reason,
      'cancelled_by', v_cancelled_by
    ),
    p_idempotency_key
  )
  RETURNING id INTO v_event_id;

  RETURN QUERY SELECT true, NULL::text, p_appointment_id, 'cancelled'::text,
    false, v_now;
END;
$$;

REVOKE ALL ON FUNCTION public.scheduling_cancel_appointment(uuid, uuid, text, uuid, text, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scheduling_cancel_appointment(uuid, uuid, text, uuid, text, uuid, timestamptz)
  TO service_role;

-- ============================================================
-- 17. redeem_invitation — data-guard includes every new table
-- (redeclared verbatim from 094, adding the 9 scheduling tables).
-- ============================================================
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM subscriptions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM usage_counters WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM billing_invoices WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM wompi_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM payment_links WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_conversation_usage WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversation_quota_usage WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_addon_purchases WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_services WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_staff WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_service_staff WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_availability_rules WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduling_time_off WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointments WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointment_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointment_reminders WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
