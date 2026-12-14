export type AuthEmailType =
  | 'signup'
  | 'recovery'
  | 'invite'
  | 'magiclink'
  | 'email_change'
  | 'email_change_current'
  | 'reauthentication';

export interface RenderAuthEmailInput {
  type: AuthEmailType;
  locale?: string;
  /** Absolute URL for the CTA (signup/recovery/invite/magiclink/email_change) */
  url?: string;
  /** OTP code — reauthentication only */
  code?: string;
  /** Optional recipient name for the personalized greeting */
  name?: string;
}

export interface RenderedAuthEmail {
  subject: string;
  html: string;
  text: string;
}
