-- ============================================================
-- 111_annual_billing.sql — annual billing (pay 11 months, 12th free)
--
-- Expand-only / idempotent:
--  - Catalog yearly prices (11x monthly; monthly prices unchanged):
--      * starter  price_cop_yearly = 990000   (90000 x 11)
--      * pro      price_cop_yearly = 1650000  (150000 x 11)
--      * business price_cop_yearly = 2739000  (249000 x 11)
--                 extra_seat_price_cop_yearly = 759000 (69000 x 11)
--      * free     stays 0
--  - Persist the billing interval per subscription, 3DS session and invoice:
--      * subscriptions.billing_interval      DEFAULT 'monthly'
--      * checkout_sessions.billing_interval  DEFAULT 'monthly'
--      * billing_invoices.billing_interval   DEFAULT 'monthly'
--    Existing rows are backfilled to 'monthly' by the NOT NULL DEFAULT
--    (plus the explicit idempotent UPDATEs below). CHECK constraints
--    restrict values to ('monthly', 'yearly').
--  - apply_scheduled_downgrade (redeclared from 107): a downgrade to
--    Free resets billing_interval to 'monthly' (Free is a 1-month rolling
--    subscription; no annual Free).
--
-- No new tables: redeem_invitation's data-guard is unaffected.
-- ============================================================

-- ============================================================
-- 1. Catalog: yearly prices (pay 11 months, 12th free)
-- ============================================================
UPDATE plans SET price_cop_yearly = 990000
WHERE id = 'starter';

UPDATE plans SET price_cop_yearly = 1650000
WHERE id = 'pro';

UPDATE plans SET price_cop_yearly = 2739000,
                 extra_seat_price_cop_yearly = 759000
WHERE id = 'business';

UPDATE plans SET price_cop_yearly = 0
WHERE id = 'free';

-- ============================================================
-- 2. Billing interval persistence + constraint + backfill
-- ============================================================
ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS billing_interval text NOT NULL DEFAULT 'monthly';
ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_billing_interval_check;
ALTER TABLE public.subscriptions ADD CONSTRAINT subscriptions_billing_interval_check
  CHECK (billing_interval IN ('monthly', 'yearly'));
UPDATE public.subscriptions SET billing_interval = 'monthly' WHERE billing_interval IS NULL;

ALTER TABLE public.checkout_sessions
  ADD COLUMN IF NOT EXISTS billing_interval text NOT NULL DEFAULT 'monthly';
ALTER TABLE public.checkout_sessions DROP CONSTRAINT IF EXISTS checkout_sessions_billing_interval_check;
ALTER TABLE public.checkout_sessions ADD CONSTRAINT checkout_sessions_billing_interval_check
  CHECK (billing_interval IN ('monthly', 'yearly'));
UPDATE public.checkout_sessions SET billing_interval = 'monthly' WHERE billing_interval IS NULL;

ALTER TABLE public.billing_invoices
  ADD COLUMN IF NOT EXISTS billing_interval text NOT NULL DEFAULT 'monthly';
ALTER TABLE public.billing_invoices DROP CONSTRAINT IF EXISTS billing_invoices_billing_interval_check;
ALTER TABLE public.billing_invoices ADD CONSTRAINT billing_invoices_billing_interval_check
  CHECK (billing_interval IN ('monthly', 'yearly'));
UPDATE public.billing_invoices SET billing_interval = 'monthly' WHERE billing_interval IS NULL;

-- ============================================================
-- 3. apply_scheduled_downgrade — reset billing interval to monthly
--    (redeclared from 107; same body + billing_interval = 'monthly')
-- ============================================================
CREATE OR REPLACE FUNCTION public.apply_scheduled_downgrade(p_subscription_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_owner_user_id UUID;
  v_member RECORD;
BEGIN
  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.id = p_subscription_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription not found' USING ERRCODE = '22023';
  END IF;
  IF v_sub.pending_plan_id IS NULL THEN
    RAISE EXCEPTION 'no_pending_downgrade' USING ERRCODE = 'P0001';
  END IF;
  IF v_sub.pending_plan_id <> 'free' THEN
    RAISE EXCEPTION 'unsupported_pending_plan' USING ERRCODE = 'P0001';
  END IF;
  IF v_sub.pending_plan_at IS NOT NULL AND v_sub.pending_plan_at > now() THEN
    RAISE EXCEPTION 'downgrade_not_due' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_sub.account_id FOR UPDATE;

  SELECT a.owner_user_id INTO v_owner_user_id
  FROM public.accounts a
  WHERE a.id = v_sub.account_id;

  IF v_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'Account owner not found' USING ERRCODE = '22023';
  END IF;

  FOR v_member IN
    SELECT p.user_id
    FROM public.profiles p
    WHERE p.account_id = v_sub.account_id
      AND p.user_id <> v_owner_user_id
    ORDER BY p.user_id
  LOOP
    PERFORM public.detach_member_to_personal_account(v_member.user_id, v_sub.account_id);
  END LOOP;

  UPDATE public.profiles
  SET account_role = 'owner'
  WHERE account_id = v_sub.account_id
    AND user_id = v_owner_user_id;

  DELETE FROM public.account_invitations
  WHERE account_id = v_sub.account_id
    AND accepted_at IS NULL;

  UPDATE public.billing_invoices
  SET status = 'void',
      failure_code = 'VOIDED: downgraded to free'
  WHERE account_id = v_sub.account_id
    AND status = 'open';

  UPDATE public.subscriptions
  SET plan_id = 'free',
      status = 'active',
      seats = 1,
      billing_interval = 'monthly',
      trial_ends_at = NULL,
      current_period_start = now(),
      current_period_end = now() + interval '1 month',
      cancel_at_period_end = false,
      pending_plan_id = NULL,
      pending_plan_at = NULL,
      gateway_source_token = NULL
  WHERE id = v_sub.id;

  RETURN v_sub.account_id;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_scheduled_downgrade(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_scheduled_downgrade(UUID) TO service_role;
