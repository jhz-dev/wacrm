import type { AuthEmailType } from './types';

export type EmailLocale = 'es' | 'en';

export interface EmailCopy {
  subject: string;
  preheader: string;
  heading: string;
  greeting: string;
  body: string;
  cta?: string;
  fallback?: string;
  footerNote: string;
}

const EN_FALLBACK_LOCALES = new Set(['en', 'ko', 'pt']);

/**
 * Email locales are `es` and `en`. Other UI locales we ship (ko, pt) fall
 * back to `en`; missing or unknown values fall back to `es` (the app
 * default, Colombia-first). Match is exact, like src/i18n/locale.ts.
 */
export function resolveEmailLocale(locale?: string): EmailLocale {
  if (locale === 'es') return 'es';
  if (locale && EN_FALLBACK_LOCALES.has(locale)) return 'en';
  return 'es';
}

export function resolveGreeting(greeting: string, name?: string): string {
  const trimmed = name?.trim();
  if (!trimmed) return greeting;
  return `${greeting.replace(/:$/, '')}, ${trimmed}:`;
}

export const EMAIL_COPY: Record<
  EmailLocale,
  Record<AuthEmailType, EmailCopy>
> = {
  es: {
    signup: {
      subject: 'Confirma tu correo en Chatteo',
      preheader:
        'Confirma tu correo para activar tu cuenta en Chatteo y entrar a tu panel.',
      heading: 'Confirma tu correo',
      greeting: 'Hola:',
      body: 'Gracias por crear tu cuenta en Chatteo. Confirma tu correo para activar tu cuenta y entrar a tu panel.',
      cta: 'Confirmar correo',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en Chatteo.',
    },
    recovery: {
      subject: 'Restablece tu contraseña de Chatteo',
      preheader:
        'Restablece la contraseña de tu cuenta en Chatteo. El enlace vence pronto y funciona una sola vez.',
      heading: 'Restablece tu contraseña',
      greeting: 'Hola:',
      body: 'Recibimos una solicitud para restablecer la contraseña de tu cuenta. El enlace vence pronto y funciona una sola vez.',
      cta: 'Restablecer contraseña',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en Chatteo.',
    },
    invite: {
      subject: 'Te invitaron a Chatteo',
      preheader:
        'Te invitaron a unirte a un equipo en Chatteo. Acepta la invitación para crear tu cuenta.',
      heading: 'Te invitaron a Chatteo',
      greeting: 'Hola:',
      body: 'Te invitaron a unirte a un equipo en Chatteo, el CRM de WhatsApp para tu negocio. Acepta la invitación para crear tu cuenta y empezar.',
      cta: 'Aceptar invitación',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque te invitaron a Chatteo.',
    },
    magiclink: {
      subject: 'Tu enlace para entrar a Chatteo',
      preheader:
        'Usa este enlace para iniciar sesión en Chatteo. Si no lo pediste, ignora este correo.',
      heading: 'Inicia sesión en Chatteo',
      greeting: 'Hola:',
      body: 'Usa este enlace para entrar a tu cuenta. Si no lo pediste, ignora este correo.',
      cta: 'Iniciar sesión',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en Chatteo.',
    },
    email_change: {
      subject: 'Confirma tu nuevo correo en Chatteo',
      preheader:
        'Confirma el cambio de correo de tu cuenta en Chatteo. Si no fuiste tú, ignora este correo.',
      heading: 'Confirma tu nuevo correo',
      greeting: 'Hola:',
      body: 'Pediste cambiar el correo de tu cuenta en Chatteo. Confirma el cambio con el botón de abajo; si no fuiste tú, ignora este correo.',
      cta: 'Confirmar nuevo correo',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en Chatteo.',
    },
    email_change_current: {
      subject: 'Se pidió cambiar el correo de tu cuenta en Chatteo',
      preheader:
        'Alguien pidió cambiar el correo de tu cuenta en Chatteo. Si no fuiste vos, ignoralo.',
      heading: 'Confirma el cambio de correo',
      greeting: 'Hola:',
      body: 'Alguien pidió cambiar el correo de tu cuenta en Chatteo. Si fuiste vos, confirmá el cambio con el botón de abajo. Si no fuiste vos, ignoralo: tu cuenta sigue igual.',
      cta: 'Confirmar cambio',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en Chatteo.',
    },
    reauthentication: {
      subject: 'Tu código de verificación de Chatteo',
      preheader:
        'Usa tu código de verificación de Chatteo. Vence en pocos minutos.',
      heading: 'Confirma que eres tú',
      greeting: 'Hola:',
      body: 'Usa este código para completar la verificación. Vence en pocos minutos.',
      footerNote:
        'Recibiste este correo porque tienes una cuenta en Chatteo. Si no lo pediste, ignora este correo.',
    },
  },
  en: {
    signup: {
      subject: 'Confirm your email on Chatteo',
      preheader:
        'Confirm your email to activate your Chatteo account and open your dashboard.',
      heading: 'Confirm your email',
      greeting: 'Hi:',
      body: 'Thanks for creating your Chatteo account. Confirm your email to activate your account and open your dashboard.',
      cta: 'Confirm email',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a Chatteo account.',
    },
    recovery: {
      subject: 'Reset your Chatteo password',
      preheader:
        'Reset your Chatteo account password. The link expires soon and works only once.',
      heading: 'Reset your password',
      greeting: 'Hi:',
      body: 'We received a request to reset the password for your account. The link expires soon and works only once.',
      cta: 'Reset password',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a Chatteo account.',
    },
    invite: {
      subject: 'You have been invited to Chatteo',
      preheader:
        'You were invited to join a team on Chatteo. Accept the invitation to create your account.',
      heading: "You've been invited to Chatteo",
      greeting: 'Hi:',
      body: 'You were invited to join a team on Chatteo, the WhatsApp CRM for your business. Accept the invitation to create your account and get started.',
      cta: 'Accept invitation',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote:
        'You received this email because you were invited to Chatteo.',
    },
    magiclink: {
      subject: 'Your link to sign in to Chatteo',
      preheader:
        "Use this link to sign in to Chatteo. If you didn't request it, ignore this email.",
      heading: 'Sign in to Chatteo',
      greeting: 'Hi:',
      body: "Use this link to sign in to your account. If you didn't request it, ignore this email.",
      cta: 'Sign in',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a Chatteo account.',
    },
    email_change: {
      subject: 'Confirm your new email on Chatteo',
      preheader:
        "Confirm your new Chatteo account email. If it wasn't you, ignore this email.",
      heading: 'Confirm your new email',
      greeting: 'Hi:',
      body: "You requested to change the email on your Chatteo account. Confirm the change with the button below; if it wasn't you, ignore this email.",
      cta: 'Confirm new email',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a Chatteo account.',
    },
    email_change_current: {
      subject: 'Someone requested to change your Chatteo account email',
      preheader:
        "Someone requested to change the email on your Chatteo account. If it wasn't you, ignore this.",
      heading: 'Confirm the email change',
      greeting: 'Hi:',
      body: "Someone requested to change the email on your Chatteo account. If it was you, confirm the change with the button below. If it wasn't you, ignore this: your account stays the same.",
      cta: 'Confirm change',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a Chatteo account.',
    },
    reauthentication: {
      subject: 'Your Chatteo verification code',
      preheader:
        'Use your Chatteo verification code. It expires in a few minutes.',
      heading: "Confirm it's you",
      greeting: 'Hi:',
      body: 'Use this code to complete verification. It expires in a few minutes.',
      footerNote:
        "You received this email because you have a Chatteo account. If you didn't request this, ignore this email.",
    },
  },
};
