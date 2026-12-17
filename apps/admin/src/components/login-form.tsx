'use client';

import { useState, type FormEvent } from 'react';
import { createClient } from '@/lib/supabase/browser';
import {
  buttonClass,
  cardPaddedClass,
  errorClass,
  inputClass,
  labelClass,
  secondaryButtonClass,
  warningPanelClass,
} from './styles';

export type LoginReason = 'not_admin' | 'unavailable' | null;

export function LoginForm({ reason }: { reason: LoginReason }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const supabase = createClient();
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (signInError) {
        setError('Invalid email or password.');
        setLoading(false);
        return;
      }
      // Full navigation so the browser sends the fresh auth cookies on the
      // next request and the proxy can authorize the new session.
      window.location.replace(new URL('/', window.location.origin).toString());
    } catch {
      setError('Unable to sign in right now. Try again in a moment.');
      setLoading(false);
    }
  }

  return (
    <main className="bg-background flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <p className="text-foreground inline-flex items-baseline gap-2 text-base font-semibold tracking-tight">
            <span>Chatteo</span>
            <span className="border-border bg-card-2 text-muted-foreground rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wider uppercase">
              Admin
            </span>
          </p>
          <h1 className="text-foreground mt-3 text-2xl font-semibold tracking-tight">
            Admin sign in
          </h1>
          <p className="text-muted-foreground mt-2 text-sm leading-6">
            Sign in with your Chatteo email and password. Tenant roles do not
            grant admin access.
          </p>
        </div>

        {reason === 'not_admin' ? (
          <div role="alert" className={`mb-4 ${warningPanelClass}`}>
            <p>
              This account is signed in, but it is not a platform admin. Only
              platform admins can access this app.
            </p>
            <form method="post" action="/api/auth/logout" className="mt-3">
              <button type="submit" className={secondaryButtonClass}>
                Sign out
              </button>
            </form>
          </div>
        ) : null}

        {reason === 'unavailable' ? (
          <div role="alert" className={`mb-4 ${errorClass}`}>
            Admin authorization is temporarily unavailable. Try again in a
            moment.
          </div>
        ) : null}

        <div className={cardPaddedClass}>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div>
              <label htmlFor="admin-email" className={labelClass}>
                Email
              </label>
              <input
                id="admin-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="admin-password" className={labelClass}>
                Password
              </label>
              <input
                id="admin-password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className={inputClass}
              />
            </div>
            {error ? (
              <p
                role="alert"
                className="text-status-critical text-sm font-medium"
              >
                {error}
              </p>
            ) : null}
            <button
              type="submit"
              className={buttonClass}
              disabled={loading}
              aria-busy={loading}
            >
              {loading ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}
