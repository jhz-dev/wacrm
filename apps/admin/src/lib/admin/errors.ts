// Safe notice/error code mapping for admin pages and mutations.
// Query params only ever carry short codes; arbitrary user text is never echoed.

const NOTICES: Record<string, string> = {
  flag_updated: 'Flag updated.',
  rule_created: 'Targeting rule created.',
  rule_deleted: 'Targeting rule deleted.',
  override_saved: 'Account feature override saved.',
  override_deleted: 'Account feature override deleted.',
  admin_added: 'Platform admin added.',
  admin_updated: 'Platform admin updated.',
  admin_removed: 'Platform admin removed.',
};

const ERRORS: Record<string, string> = {
  forbidden: 'You do not have permission to perform this action.',
  forbidden_origin: 'Request rejected: origin mismatch.',
  unauthenticated: 'Your session expired. Sign in again.',
  not_admin: 'This account is not a platform admin.',
  unavailable:
    'Admin services are temporarily unavailable. Try again in a moment.',
  invalid_form: 'The form could not be read. Try again.',
  unexpected: 'Something went wrong. The change was not completed.',
  audit_failed:
    'The change was saved, but its audit entry could not be written. Check the audit log before retrying.',
  lookup_failed: 'Could not look up the requested record. Try again.',
  update_failed: 'Could not save the change. Try again.',
  create_failed: 'Could not create the record. Try again.',
  delete_failed: 'Could not delete the record. Try again.',
  invalid_flag: 'Invalid flag key.',
  invalid_flag_update: 'Invalid flag update.',
  invalid_default_enabled: 'Default value must be enabled or disabled.',
  invalid_status: 'Status must be active or archived.',
  flag_not_found: 'Flag not found.',
  invalid_subject_type:
    'Subject type must be global, user, account, plan or rollout.',
  invalid_subject_id: 'Subject id is invalid for the selected subject type.',
  subject_id_not_allowed: 'Global and rollout rules must not set a subject id.',
  subject_id_required: 'This subject type requires a subject id.',
  subject_not_found: 'The referenced user, account or plan was not found.',
  invalid_rollout_percentage:
    'Rollout percentage must be an integer between 0 and 100.',
  rollout_percentage_not_allowed:
    'Only rollout rules may set a rollout percentage.',
  invalid_enabled: 'Enabled value is invalid.',
  invalid_priority: 'Priority must be an integer.',
  invalid_starts_at: 'Start time must be a valid ISO 8601 timestamp.',
  invalid_ends_at: 'End time must be a valid ISO 8601 timestamp.',
  invalid_window: 'Start time must be before end time.',
  rule_not_found: 'Rule not found.',
  invalid_account_id: 'Account id must be a valid UUID.',
  invalid_feature_key: 'Feature key is invalid.',
  invalid_limit_value: 'Limit must be a non-negative integer.',
  invalid_reason: 'Reason must be 500 characters or fewer.',
  invalid_expires_at: 'Expiry must be a valid ISO 8601 timestamp.',
  feature_not_found: 'Feature was not found in the catalog.',
  account_not_found: 'Account was not found.',
  override_not_found: 'Account override not found.',
  invalid_id: 'Invalid record id.',
  invalid_email: 'Enter a valid email address.',
  invalid_role: 'Role must be superadmin, support or viewer.',
  invalid_notes: 'Notes must be 500 characters or fewer.',
  user_not_found: 'No auth user was found with that exact email.',
  already_admin: 'That user is already a platform admin.',
  admin_not_found: 'Platform admin not found.',
  last_superadmin: 'Cannot remove or demote the last superadmin.',
};

export function resolveNotice(code: string | null | undefined): string | null {
  if (!code) return null;
  return NOTICES[code] ?? null;
}

export function resolveError(code: string | null | undefined): string | null {
  if (!code) return null;
  return ERRORS[code] ?? 'Something went wrong. Try again.';
}

export function firstQueryValue(
  value: string | string[] | undefined
): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return typeof value[0] === 'string' ? value[0] : null;
  return null;
}
