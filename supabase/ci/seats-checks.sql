-- Functional checks for migration 107 (seat management).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/seats-checks.sql
BEGIN;

INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('a3000000-0000-4000-8000-000000000001', 'seat-owner@ci.test', '{"plan":"starter"}'::jsonb),
  ('b3000000-0000-4000-8000-000000000002', 'seat-member@ci.test', NULL),
  ('a3000000-0000-4000-8000-000000000003', 'seat-blocked@ci.test', '{"plan":"starter"}'::jsonb),
  ('b3000000-0000-4000-8000-000000000004', 'seat-blocked-joiner@ci.test', NULL),
  ('c3000000-0000-4000-8000-000000000005', 'seat-business@ci.test', '{"plan":"business"}'::jsonb),
  ('d3000000-0000-4000-8000-000000000006', 'seat-business-member@ci.test', NULL),
  ('e3000000-0000-4000-8000-000000000007', 'seat-free@ci.test', '{"plan":"free"}'::jsonb),
  ('f3000000-0000-4000-8000-000000000008', 'seat-blocked-extra@ci.test', NULL);

DO $$
DECLARE
  v_owner UUID;
  v_member UUID;
  v_blocked_owner UUID;
  v_blocked_joiner UUID;
  v_business_owner UUID;
  v_business_member UUID;
  v_free_owner UUID;
  v_extra UUID;
BEGIN
  SELECT account_id INTO v_owner FROM profiles
  WHERE user_id = 'a3000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_member FROM profiles
  WHERE user_id = 'b3000000-0000-4000-8000-000000000002';
  SELECT account_id INTO v_blocked_owner FROM profiles
  WHERE user_id = 'a3000000-0000-4000-8000-000000000003';
  SELECT account_id INTO v_blocked_joiner FROM profiles
  WHERE user_id = 'b3000000-0000-4000-8000-000000000004';
  SELECT account_id INTO v_business_owner FROM profiles
  WHERE user_id = 'c3000000-0000-4000-8000-000000000005';
  SELECT account_id INTO v_business_member FROM profiles
  WHERE user_id = 'd3000000-0000-4000-8000-000000000006';
  SELECT account_id INTO v_free_owner FROM profiles
  WHERE user_id = 'e3000000-0000-4000-8000-000000000007';
  SELECT account_id INTO v_extra FROM profiles
  WHERE user_id = 'f3000000-0000-4000-8000-000000000008';

  IF v_owner IS NULL OR v_business_owner IS NULL OR v_free_owner IS NULL THEN
    RAISE EXCEPTION '107 signup fixtures did not create accounts';
  END IF;

  PERFORM set_config('ci.owner', v_owner::text, true);
  PERFORM set_config('ci.member_account', v_member::text, true);
  PERFORM set_config('ci.blocked_owner', v_blocked_owner::text, true);
  PERFORM set_config('ci.blocked_joiner', v_blocked_joiner::text, true);
  PERFORM set_config('ci.business_owner', v_business_owner::text, true);
  PERFORM set_config('ci.business_member_account', v_business_member::text, true);
  PERFORM set_config('ci.free_owner', v_free_owner::text, true);
  PERFORM set_config('ci.extra', v_extra::text, true);
END;
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_owner UUID := current_setting('ci.owner')::uuid;
  v_business UUID := current_setting('ci.business_owner')::uuid;
  v_free UUID := current_setting('ci.free_owner')::uuid;
  v_seats INTEGER;
  v_limit INTEGER;
BEGIN
  -- start_trial persisted plan seats (107).
  SELECT seats INTO v_seats FROM subscriptions WHERE account_id = v_owner;
  IF v_seats <> 2 THEN RAISE EXCEPTION 'starter trial seats expected 2, got %', v_seats; END IF;
  SELECT seats INTO v_seats FROM subscriptions WHERE account_id = v_business;
  IF v_seats <> 2 THEN RAISE EXCEPTION 'business trial seats expected 2, got %', v_seats; END IF;
  SELECT seats INTO v_seats FROM subscriptions WHERE account_id = v_free;
  IF v_seats <> 1 THEN RAISE EXCEPTION 'free seats expected 1, got %', v_seats; END IF;

  IF public.account_seat_limit(v_owner) <> 2 THEN RAISE EXCEPTION 'starter limit != 2'; END IF;
  IF public.account_seat_limit(v_business) <> 2 THEN RAISE EXCEPTION 'business limit != 2'; END IF;
  IF public.account_seat_limit(v_free) <> 1 THEN RAISE EXCEPTION 'free limit != 1'; END IF;
  SELECT public.account_seat_limit(current_setting('ci.member_account')::uuid) INTO v_limit;
  IF v_limit IS NOT NULL THEN RAISE EXCEPTION 'legacy limit should be null, got %', v_limit; END IF;
END;
$$;

-- ------------------------------------------------------------
-- Fixed plan: state, pending reservation, expiry, reject, revoke
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a3000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

DO $$
DECLARE
  v_owner UUID := current_setting('ci.owner')::uuid;
  r RECORD;
BEGIN
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seat_limit <> 2 OR r.seats_used <> 1 OR r.members <> 1
     OR r.pending_invitations <> 0 OR r.per_seat IS NOT FALSE
     OR r.seats_purchased <> 2 OR r.plan_id <> 'starter' THEN
    RAISE EXCEPTION 'starter state wrong: %', row_to_json(r);
  END IF;

  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'first', now() + interval '7 days', 'hash-fixed-1'
  );
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seats_used <> 2 OR r.pending_invitations <> 1 THEN
    RAISE EXCEPTION 'pending invite did not reserve seat: %', row_to_json(r);
  END IF;

  -- Full (owner 1 + pending 1 = 2): second invite fails atomically.
  BEGIN
    PERFORM 1 FROM public.create_account_invitation(
      'agent'::account_role_enum, 'overflow', now() + interval '7 days', 'hash-fixed-2'
    );
    RAISE EXCEPTION 'second invite did not hit seat_limit_reached';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'seat_limit_reached%' THEN RAISE; END IF;
  END;
END;
$$;

RESET ROLE;
SET LOCAL ROLE service_role;
UPDATE account_invitations
SET expires_at = now() - interval '1 hour'
WHERE token_hash = 'hash-fixed-1';

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_owner UUID := current_setting('ci.owner')::uuid;
  r RECORD;
BEGIN
  -- Expired invitation no longer occupies a seat.
  SELECT * INTO r FROM public.account_seat_state();
  IF r.pending_invitations <> 0 OR r.seats_used <> 1 THEN
    RAISE EXCEPTION 'expired invite still reserved: %', row_to_json(r);
  END IF;

  -- Can invite again and then revoke; revoking frees the seat.
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'revokable', now() + interval '7 days', 'hash-fixed-3'
  );
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seats_used <> 2 THEN RAISE EXCEPTION 'revokable invite not counted'; END IF;

  DELETE FROM account_invitations WHERE token_hash = 'hash-fixed-3';
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seats_used <> 1 THEN RAISE EXCEPTION 'revoke did not free seat'; END IF;

  -- Legacy account (no live subscription) is unlimited.
  PERFORM set_config('ci.assert_owner', v_owner::text, true);
END;
$$;
RESET ROLE;

-- Legacy state as the member account (no subscription):
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b3000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  r RECORD;
BEGIN
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seat_limit IS NOT NULL OR r.seats_used <> 1 THEN
    RAISE EXCEPTION 'legacy account state wrong: %', row_to_json(r);
  END IF;
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- Redeem: allowed when a seat is free; blocked atomically when full
-- ------------------------------------------------------------
-- Free plan (limit 1) cannot invite: owner occupies the only seat.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"e3000000-0000-4000-8000-000000000007","role":"authenticated"}', true);
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.create_account_invitation(
      'agent'::account_role_enum, 'free invite', now() + interval '7 days', 'hash-free-1'
    );
    RAISE EXCEPTION 'free plan invite did not hit seat_limit_reached';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'seat_limit_reached%' THEN RAISE; END IF;
  END;
END;
$$;
RESET ROLE;

-- Owner (starter) creates a redeemable invite while seat is free.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a3000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
BEGIN
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'join me', now() + interval '7 days', 'hash-redeem-1'
  );
END;
$$;
RESET ROLE;

-- Member redeems the starter invite (1 member + 0 other pending < 2).
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b3000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_owner UUID := current_setting('ci.owner')::uuid;
  v_returned UUID;
BEGIN
  v_returned := public.redeem_invitation('hash-redeem-1');
  IF v_returned <> v_owner THEN
    RAISE EXCEPTION 'redeem returned wrong account %', v_returned;
  END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_owner UUID := current_setting('ci.owner')::uuid;
  v_accepted TIMESTAMPTZ;
  v_member_account UUID;
BEGIN
  SELECT accepted_at INTO v_accepted FROM account_invitations WHERE token_hash = 'hash-redeem-1';
  IF v_accepted IS NULL THEN RAISE EXCEPTION 'redeem did not mark accepted'; END IF;
  SELECT account_id INTO v_member_account FROM profiles
  WHERE user_id = 'b3000000-0000-4000-8000-000000000002';
  IF v_member_account <> v_owner THEN RAISE EXCEPTION 'member profile not moved'; END IF;
END;
$$;
RESET ROLE;

-- Blocked redeem: full account when invite was already pending.
-- blocked_owner (starter) invites joiner while free, then we attach an
-- extra member directly so the account is over capacity; joiner can't redeem.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a3000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
DO $$
BEGIN
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'blocked join', now() + interval '7 days', 'hash-redeem-blocked'
  );
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
UPDATE profiles
SET account_id = current_setting('ci.blocked_owner')::uuid,
    account_role = 'agent'
WHERE user_id = 'f3000000-0000-4000-8000-000000000008';
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"b3000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.redeem_invitation('hash-redeem-blocked');
    RAISE EXCEPTION 'redeem on full account did not raise';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'seat_limit_reached%' THEN RAISE; END IF;
  END;
END;
$$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_accepted TIMESTAMPTZ;
  v_account UUID;
BEGIN
  SELECT accepted_at INTO v_accepted FROM account_invitations WHERE token_hash = 'hash-redeem-blocked';
  IF v_accepted IS NOT NULL THEN
    RAISE EXCEPTION 'blocked redeem marked invitation accepted';
  END IF;
  SELECT account_id INTO v_account FROM profiles WHERE user_id = 'b3000000-0000-4000-8000-000000000004';
  IF v_account = current_setting('ci.blocked_owner')::uuid THEN
    RAISE EXCEPTION 'blocked redeem moved candidate profile';
  END IF;
END;
$$;
RESET ROLE;

-- Removing a member frees a seat.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a3000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  r RECORD;
BEGIN
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seats_used <> 2 OR r.members <> 2 THEN
    RAISE EXCEPTION 'expected full starter account, got %', row_to_json(r);
  END IF;
  PERFORM public.remove_account_member('b3000000-0000-4000-8000-000000000002');
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seats_used <> 1 OR r.members <> 1 THEN
    RAISE EXCEPTION 'remove member did not free seat: %', row_to_json(r);
  END IF;
  -- Seat available again after removal.
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'after remove', now() + interval '7 days', 'hash-after-remove'
  );
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- Business hybrid: seats 2..100, occupancy constraints, errors
-- ------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"c3000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
DO $$
DECLARE
  v_business UUID := current_setting('ci.business_owner')::uuid;
  r RECORD;
  v_seats INTEGER;
BEGIN
  SELECT * INTO r FROM public.account_seat_state();
  IF r.per_seat IS NOT TRUE OR r.seat_limit <> 2 OR r.seats_purchased <> 2
     OR r.included_seats <> 2 OR r.plan_id <> 'business'
     OR r.extra_seat_price_cop_monthly <> 69000
     OR r.extra_seat_price_cop_yearly <> 690000 THEN
    RAISE EXCEPTION 'business state wrong: %', row_to_json(r);
  END IF;

  -- Below included seats (min 2).
  BEGIN
    PERFORM public.set_business_seats(1);
    RAISE EXCEPTION 'below included seats did not raise';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'seats_below_included%' THEN RAISE; END IF;
  END;

  -- Invalid range.
  BEGIN
    PERFORM public.set_business_seats(101);
    RAISE EXCEPTION 'seats > 100 did not raise';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'invalid_seats%' THEN RAISE; END IF;
  END;

  -- Increase in trial: free, immediate.
  v_seats := public.set_business_seats(3);
  IF v_seats <> 3 THEN RAISE EXCEPTION 'set_business_seats returned %', v_seats; END IF;
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seat_limit <> 3 OR r.seats_purchased <> 3 THEN
    RAISE EXCEPTION 'business seats not persisted: %', row_to_json(r);
  END IF;

  -- Occupy 3 seats (owner + 2 pending) then try to reduce to 2.
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'b1', now() + interval '7 days', 'hash-biz-1'
  );
  PERFORM 1 FROM public.create_account_invitation(
    'agent'::account_role_enum, 'b2', now() + interval '7 days', 'hash-biz-2'
  );
  BEGIN
    PERFORM public.set_business_seats(2);
    RAISE EXCEPTION 'reduce below usage did not raise';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'seats_below_usage%' THEN RAISE; END IF;
  END;

  -- Delete one pending -> used 2; reduce to 2 succeeds; then restore 3.
  DELETE FROM account_invitations WHERE token_hash = 'hash-biz-2';
  PERFORM public.set_business_seats(2);
  SELECT * INTO r FROM public.account_seat_state();
  IF r.seat_limit <> 2 THEN RAISE EXCEPTION 'reduce to 2 did not apply'; END IF;
  DELETE FROM account_invitations WHERE token_hash = 'hash-biz-1';
  PERFORM public.set_business_seats(3);
END;
$$;
RESET ROLE;

-- Fixed plan rejects set_business_seats.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"a3000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.set_business_seats(3);
    RAISE EXCEPTION 'fixed plan allowed set_business_seats';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'not_per_seat_plan%' THEN RAISE; END IF;
  END;
END;
$$;
RESET ROLE;

-- Expired trial / past_due: seat changes not allowed.
SET LOCAL ROLE service_role;
UPDATE subscriptions
SET trial_ends_at = now() - interval '1 day'
WHERE account_id = current_setting('ci.business_owner')::uuid;
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"c3000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.set_business_seats(3);
    RAISE EXCEPTION 'expired trial allowed set_business_seats';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'seat_change_not_allowed%' THEN RAISE; END IF;
  END;
END;
$$;
RESET ROLE;
SET LOCAL ROLE service_role;
UPDATE subscriptions
SET trial_ends_at = now() + interval '10 days'
WHERE account_id = current_setting('ci.business_owner')::uuid;
RESET ROLE;

-- ------------------------------------------------------------
-- Downgrade to Free: owner-only schedule/cancel/apply
-- ------------------------------------------------------------
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_business UUID := current_setting('ci.business_owner')::uuid;
  v_member_old_account UUID;
BEGIN
  -- Add a non-owner member (profile moved into business account; its
  -- old personal account is removed, mirroring redeem_invitation, so
  -- detach_member_to_personal_account can create a fresh personal one).
  SELECT account_id INTO v_member_old_account FROM profiles
  WHERE user_id = 'd3000000-0000-4000-8000-000000000006';
  UPDATE profiles
  SET account_id = v_business, account_role = 'admin'
  WHERE user_id = 'd3000000-0000-4000-8000-000000000006';
  DELETE FROM accounts WHERE id = v_member_old_account;
  UPDATE accounts SET name = 'Downgrade Keep Co' WHERE id = v_business;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (v_business, 'c3000000-0000-4000-8000-000000000005', '+573000000001', 'Kept Contact');
  INSERT INTO billing_invoices (
    id, account_id, subscription_id, number, amount_cop, status,
    period_start, period_end, due_date, plan_id, seats
  )
  SELECT 'c3000000-0000-4000-8000-0000000000aa', v_business, s.id,
         'SUB-107-OPEN', 318000, 'open',
         current_date, current_date + 30, current_date + 5, 'business', 3
  FROM subscriptions s WHERE s.account_id = v_business;
END;
$$;
RESET ROLE;

-- Non-owner (admin member) cannot schedule downgrade.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"d3000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.schedule_free_downgrade();
    RAISE EXCEPTION 'admin member scheduled downgrade';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
RESET ROLE;

-- Owner schedules from trial: pending_at == trial_ends_at; cancel works;
-- then schedule on active period and apply after due.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"c3000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
DO $$
DECLARE
  v_at TIMESTAMPTZ;
  v_canceled BOOLEAN;
  v_trial_end TIMESTAMPTZ;
  v_business UUID := current_setting('ci.business_owner')::uuid;
BEGIN
  SELECT trial_ends_at INTO v_trial_end
  FROM subscriptions WHERE account_id = v_business;
  v_at := public.schedule_free_downgrade();
  IF abs(extract(epoch FROM (v_at - v_trial_end))) > 1 THEN
    RAISE EXCEPTION 'trial downgrade date % != trial end %', v_at, v_trial_end;
  END IF;
  v_canceled := public.cancel_pending_free_downgrade();
  IF v_canceled IS NOT TRUE THEN RAISE EXCEPTION 'cancel downgrade returned false'; END IF;
  v_canceled := public.cancel_pending_free_downgrade();
  IF v_canceled IS NOT FALSE THEN RAISE EXCEPTION 'second cancel should return false'; END IF;
END;
$$;
RESET ROLE;

-- Switch to active period for the final scheduled downgrade.
SET LOCAL ROLE service_role;
UPDATE subscriptions
SET status = 'active', trial_ends_at = NULL,
    current_period_start = now() - interval '5 days',
    current_period_end = now() + interval '10 days',
    gateway_source_token = 'src-secret-token'
WHERE account_id = current_setting('ci.business_owner')::uuid;
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"c3000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
DO $$
DECLARE
  v_at TIMESTAMPTZ;
  v_period_end TIMESTAMPTZ;
  v_business UUID := current_setting('ci.business_owner')::uuid;
BEGIN
  SELECT current_period_end INTO v_period_end
  FROM subscriptions WHERE account_id = v_business;
  v_at := public.schedule_free_downgrade();
  IF abs(extract(epoch FROM (v_at - v_period_end))) > 1 THEN
    RAISE EXCEPTION 'active downgrade date % != period end %', v_at, v_period_end;
  END IF;
END;
$$;
RESET ROLE;

-- Apply before due must fail; after due must apply.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_business UUID := current_setting('ci.business_owner')::uuid;
  v_sub UUID;
  v_applied UUID;
BEGIN
  SELECT id INTO v_sub FROM subscriptions WHERE account_id = v_business;
  BEGIN
    PERFORM public.apply_scheduled_downgrade(v_sub);
    RAISE EXCEPTION 'apply before due did not raise';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'downgrade_not_due%' THEN RAISE; END IF;
  END;

  UPDATE subscriptions
  SET pending_plan_at = now() - interval '1 minute'
  WHERE id = v_sub;

  v_applied := public.apply_scheduled_downgrade(v_sub);
  IF v_applied <> v_business THEN RAISE EXCEPTION 'apply returned wrong account'; END IF;
END;
$$;

DO $$
DECLARE
  v_business UUID := current_setting('ci.business_owner')::uuid;
  v_member_account UUID;
  r RECORD;
  v_status TEXT;
  v_plan TEXT;
  v_seats INTEGER;
  v_pending TEXT;
  v_pending_at TIMESTAMPTZ;
  v_trial TIMESTAMPTZ;
  v_source TEXT;
  v_owner_role TEXT;
  v_invoice_status TEXT;
  v_name TEXT;
  v_contacts INTEGER;
  v_invites INTEGER;
BEGIN
  SELECT plan_id, status, seats, pending_plan_id, pending_plan_at, trial_ends_at,
         gateway_source_token
    INTO v_plan, v_status, v_seats, v_pending, v_pending_at, v_trial, v_source
  FROM subscriptions WHERE account_id = v_business;

  IF v_plan <> 'free' OR v_status <> 'active' OR v_seats <> 1
     OR v_pending IS NOT NULL OR v_pending_at IS NOT NULL OR v_trial IS NOT NULL
     OR v_source IS NOT NULL THEN
    RAISE EXCEPTION 'downgrade subscription wrong: %/% seats=%; pending=% trial=% source=%',
      v_plan, v_status, v_seats, v_pending, v_trial, v_source;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM subscriptions
    WHERE account_id = v_business
      AND current_period_end > now() + interval '27 days'
  ) THEN
    RAISE EXCEPTION 'downgrade did not open rolling free period';
  END IF;

  SELECT account_role INTO v_owner_role FROM profiles
  WHERE user_id = 'c3000000-0000-4000-8000-000000000005';
  IF v_owner_role <> 'owner' THEN RAISE EXCEPTION 'owner role changed: %', v_owner_role; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM profiles
    WHERE user_id = 'c3000000-0000-4000-8000-000000000005'
      AND account_id = v_business
  ) THEN
    RAISE EXCEPTION 'owner lost account';
  END IF;

  -- Non-owner member detached to a personal account (still exists in auth.users).
  SELECT account_id INTO v_member_account FROM profiles
  WHERE user_id = 'd3000000-0000-4000-8000-000000000006';
  IF v_member_account = v_business OR v_member_account IS NULL THEN
    RAISE EXCEPTION 'non-owner member was not detached';
  END IF;

  -- Owner data kept; open invoice voided; pending invites removed.
  SELECT name INTO v_name FROM accounts WHERE id = v_business;
  IF v_name <> 'Downgrade Keep Co' THEN RAISE EXCEPTION 'account data changed'; END IF;
  SELECT count(*) INTO v_contacts FROM contacts WHERE account_id = v_business;
  IF v_contacts <> 1 THEN RAISE EXCEPTION 'account contacts lost after downgrade'; END IF;
  SELECT status INTO v_invoice_status FROM billing_invoices
  WHERE id = 'c3000000-0000-4000-8000-0000000000aa';
  IF v_invoice_status <> 'void' THEN RAISE EXCEPTION 'open invoice not voided: %', v_invoice_status; END IF;
  SELECT count(*) INTO v_invites FROM account_invitations
  WHERE account_id = v_business AND accepted_at IS NULL;
  IF v_invites <> 0 THEN RAISE EXCEPTION 'pending invitations not removed'; END IF;

  -- State reflects Free 1/1 with only owner.
  SELECT * INTO r FROM public.account_seat_state(v_business);
  IF r.seat_limit <> 1 OR r.seats_used <> 1 OR r.plan_id <> 'free' THEN
    RAISE EXCEPTION 'post-downgrade state wrong: %', row_to_json(r);
  END IF;
END;
$$;

-- apply_scheduled_downgrade is service_role only.
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM public.apply_scheduled_downgrade(current_setting('ci.business_owner')::uuid);
    RAISE EXCEPTION 'authenticated executed apply_scheduled_downgrade';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
RESET ROLE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM auth.users WHERE id = 'd3000000-0000-4000-8000-000000000006'
  ) THEN
    RAISE EXCEPTION 'downgrade deleted auth.users row';
  END IF;
END;
$$;

ROLLBACK;
