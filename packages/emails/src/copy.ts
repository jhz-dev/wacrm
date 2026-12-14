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

export const EMAIL_COPY: Record<
  EmailLocale,
  Record<AuthEmailType, EmailCopy>
> = {
  es: {
    signup: {
      subject: 'Confirma tu correo en chatteo',
      preheader:
        'Confirma tu correo para activar tu cuenta en chatteo y entrar a tu panel.',
      heading: 'Confirma tu correo',
      greeting: 'Hola:',
      body: 'Gracias por crear tu cuenta en chatteo. Confirma tu correo para activar tu cuenta y entrar a tu panel.',
      cta: 'Confirmar correo',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en chatteo.',
    },
    recovery: {
      subject: 'Restablece tu contraseña de chatteo',
      preheader:
        'Restablece la contraseña de tu cuenta en chatteo. El enlace vence pronto y funciona una sola vez.',
      heading: 'Restablece tu contraseña',
      greeting: 'Hola:',
      body: 'Recibimos una solicitud para restablecer la contraseña de tu cuenta. El enlace vence pronto y funciona una sola vez.',
      cta: 'Restablecer contraseña',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en chatteo.',
    },
    invite: {
      subject: 'Te invitaron a chatteo',
      preheader:
        'Te invitaron a unirte a un equipo en chatteo. Acepta la invitación para crear tu cuenta.',
      heading: 'Te invitaron a chatteo',
      greeting: 'Hola:',
      body: 'Te invitaron a unirte a un equipo en chatteo, el CRM de WhatsApp para tu negocio. Acepta la invitación para crear tu cuenta y empezar.',
      cta: 'Aceptar invitación',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque te invitaron a chatteo.',
    },
    magiclink: {
      subject: 'Tu enlace para entrar a chatteo',
      preheader:
        'Usa este enlace para iniciar sesión en chatteo. Si no lo pediste, ignora este correo.',
      heading: 'Inicia sesión en chatteo',
      greeting: 'Hola:',
      body: 'Usa este enlace para entrar a tu cuenta. Si no lo pediste, ignora este correo.',
      cta: 'Iniciar sesión',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en chatteo.',
    },
    email_change: {
      subject: 'Confirma tu nuevo correo en chatteo',
      preheader:
        'Confirma el cambio de correo de tu cuenta en chatteo. Si no fuiste tú, ignora este correo.',
      heading: 'Confirma tu nuevo correo',
      greeting: 'Hola:',
      body: 'Pediste cambiar el correo de tu cuenta en chatteo. Confirma el cambio con el botón de abajo; si no fuiste tú, ignora este correo.',
      cta: 'Confirmar nuevo correo',
      fallback:
        'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerNote: 'Recibiste este correo porque tienes una cuenta en chatteo.',
    },
    reauthentication: {
      subject: 'Tu código de verificación de chatteo',
      preheader:
        'Usa tu código de verificación de chatteo. Vence en pocos minutos.',
      heading: 'Confirma que eres tú',
      greeting: 'Hola:',
      body: 'Usa este código para completar la verificación. Vence en pocos minutos.',
      footerNote:
        'Recibiste este correo porque tienes una cuenta en chatteo. Si no lo pediste, ignora este correo.',
    },
  },
  en: {
    signup: {
      subject: 'Confirm your email on chatteo',
      preheader:
        'Confirm your email to activate your chatteo account and open your dashboard.',
      heading: 'Confirm your email',
      greeting: 'Hi:',
      body: 'Thanks for creating your chatteo account. Confirm your email to activate your account and open your dashboard.',
      cta: 'Confirm email',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a chatteo account.',
    },
    recovery: {
      subject: 'Reset your chatteo password',
      preheader:
        'Reset your chatteo account password. The link expires soon and works only once.',
      heading: 'Reset your password',
      greeting: 'Hi:',
      body: 'We received a request to reset the password for your account. The link expires soon and works only once.',
      cta: 'Reset password',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a chatteo account.',
    },
    invite: {
      subject: 'You have been invited to chatteo',
      preheader:
        'You were invited to join a team on chatteo. Accept the invitation to create your account.',
      heading: "You've been invited to chatteo",
      greeting: 'Hi:',
      body: 'You were invited to join a team on chatteo, the WhatsApp CRM for your business. Accept the invitation to create your account and get started.',
      cta: 'Accept invitation',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote:
        'You received this email because you were invited to chatteo.',
    },
    magiclink: {
      subject: 'Your link to sign in to chatteo',
      preheader:
        "Use this link to sign in to chatteo. If you didn't request it, ignore this email.",
      heading: 'Sign in to chatteo',
      greeting: 'Hi:',
      body: "Use this link to sign in to your account. If you didn't request it, ignore this email.",
      cta: 'Sign in',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a chatteo account.',
    },
    email_change: {
      subject: 'Confirm your new email on chatteo',
      preheader:
        "Confirm your new chatteo account email. If it wasn't you, ignore this email.",
      heading: 'Confirm your new email',
      greeting: 'Hi:',
      body: "You requested to change the email on your chatteo account. Confirm the change with the button below; if it wasn't you, ignore this email.",
      cta: 'Confirm new email',
      fallback:
        "If the button doesn't work, copy and paste this link into your browser:",
      footerNote: 'You received this email because you have a chatteo account.',
    },
    reauthentication: {
      subject: 'Your chatteo verification code',
      preheader:
        'Use your chatteo verification code. It expires in a few minutes.',
      heading: "Confirm it's you",
      greeting: 'Hi:',
      body: 'Use this code to complete verification. It expires in a few minutes.',
      footerNote:
        "You received this email because you have a chatteo account. If you didn't request this, ignore this email.",
    },
  },
};
