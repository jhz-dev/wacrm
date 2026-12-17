-- Functional checks for migration 111 (annual billing, 11x monthly).
-- Runs inside a transaction and rolls back: no fixture persists.
-- Invoke with:
--   docker exec -i "$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n1)" \
--     psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/annual-billing-checks.sql
BEGIN;

INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('a4000000-0000-4000-8000-000000000001', 'annual-starter@ci.test', '{"plan":"starter"}'::jsonb),
  ('b4000000-0000-4000-8000-000000000002', 'annual-business@ci.test', '{"plan":"business"}'::jsonb);

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_starter UUID;
  v_business UUID;
  v_interval TEXT;
  v_sub_id UUID;
  v_amount INTEGER;
BEGIN
  -- Yearly prices = 11x monthly; monthly prices unchanged.
  IF NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'starter' AND price_cop_monthly = 90000 AND price_cop_yearly = 990000
  ) OR NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'pro' AND price_cop_monthly = 150000 AND price_cop_yearly = 1650000
  ) OR NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'business'
      AND price_cop_monthly = 249000
      AND price_cop_yearly = 2739000
      AND extra_seat_price_cop_monthly = 69000
      AND extra_seat_price_cop_yearly = 759000
  ) OR NOT EXISTS (
    SELECT 1 FROM plans WHERE id = 'free' AND price_cop_monthly = 0 AND price_cop_yearly = 0
  ) THEN
    RAISE EXCEPTION 'annual billing prices are wrong';
  END IF;

  SELECT account_id INTO v_starter FROM profiles
  WHERE user_id = 'a4000000-0000-4000-8000-000000000001';
  SELECT account_id INTO v_business FROM profiles
  WHERE user_id = 'b4000000-0000-4000-8000-000000000002';
  IF v_starter IS NULL OR v_business IS NULL THEN
    RAISE EXCEPTION '111 fixtures missing accounts';
  END IF;

  -- start_trial defaults to monthly.
  SELECT id, billing_interval INTO v_sub_id, v_interval
  FROM subscriptions WHERE account_id = v_starter;
  IF v_interval <> 'monthly' THEN
    RAISE EXCEPTION 'start_trial did not default billing_interval to monthly: %', v_interval;
  END IF;

  -- Business can persist yearly in subscriptions/checkout_sessions/billing_invoices.
  UPDATE subscriptions SET billing_interval = 'yearly' WHERE account_id = v_business;
  IF (SELECT billing_interval FROM subscriptions WHERE account_id = v_business) <> 'yearly' THEN
    RAISE EXCEPTION 'business subscription did not persist yearly';
  END IF;

  BEGIN
    UPDATE subscriptions SET billing_interval = 'weekly' WHERE account_id = v_business;
    RAISE EXCEPTION 'billing_interval check rejected an invalid value';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO checkout_sessions (account_id, plan_id, payment_source_id, billing_interval)
  VALUES (v_business, 'business', 'src-annual', 'yearly')
  RETURNING id INTO v_sub_id;
  IF (SELECT billing_interval FROM checkout_sessions WHERE id = v_sub_id) <> 'yearly' THEN
    RAISE EXCEPTION 'checkout_session did not persist yearly';
  END IF;

  INSERT INTO billing_invoices (
    account_id, subscription_id, number, amount_cop, seats, billing_interval,
    status, period_start, period_end, due_date
  ) VALUES (
    v_business, NULL, 'SUB-111-TEST-1', 2739000, 2, 'yearly',
    'open', current_date, current_date + 365, current_date + 5
  )
  RETURNING id INTO v_sub_id;
  SELECT amount_cop INTO v_amount FROM billing_invoices WHERE id = v_sub_id;
  IF v_amount <> 2739000 THEN
    RAISE EXCEPTION 'annual invoice amount did not persist: %', v_amount;
  END IF;
  IF (SELECT billing_interval FROM billing_invoices WHERE id = v_sub_id) <> 'yearly' THEN
    RAISE EXCEPTION 'invoice did not persist yearly billing_interval';
  END IF;

  -- Downgrade to Free resets billing_interval to monthly.
  UPDATE subscriptions
  SET pending_plan_id = 'free',
      pending_plan_at = now() - interval '1 minute',
      current_period_end = now() - interval '1 minute'
  WHERE account_id = v_business;
  PERFORM public.apply_scheduled_downgrade(
    (SELECT id FROM subscriptions WHERE account_id = v_business)
  );
  SELECT billing_interval INTO v_interval FROM subscriptions WHERE account_id = v_business;
  IF v_interval <> 'monthly' THEN
    RAISE EXCEPTION 'downgrade did not reset billing_interval to monthly: %', v_interval;
  END IF;
END;
$$;

RESET ROLE;

ROLLBACK;
