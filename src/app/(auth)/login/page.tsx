"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import {
  activateUserSession,
  SESSION_REPLACED_REASON,
} from "@/lib/auth/single-session";
import { MARKETING_URL } from "@/lib/marketing-url";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CreditCard, MessageSquare, Sparkles } from "lucide-react";

// `useSearchParams` opts the component out of static prerendering
// unless it sits under a Suspense boundary. We split the form into
// a child component so the outer page can prerender the chrome
// (background, brand panel) while the form hydrates with the query
// string on the client.
export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginPageInner />
    </Suspense>
  );
}

function LoginPageInner() {
  const searchParams = useSearchParams();
  // Forwarded from `/join/<token>` when the visitor already has an
  // account. After a successful sign-in we send them to the join
  // page to accept rather than to /dashboard.
  const inviteToken = searchParams.get("invite");
  const t = useTranslations("LoginPage");
  // Set by /auth/callback when an emailed link (confirmation, password
  // reset) could not be turned into a session — see src/lib/auth/callback.ts.
  const linkError = searchParams.get("error");
  const linkErrorMessage =
    linkError === "link_expired"
      ? t("linkExpired")
      : linkError === "link_invalid"
        ? t("linkInvalid")
        : null;
  // Set by middleware when this browser's session was replaced by a
  // newer login on another device (single-session enforcement).
  const sessionReplaced =
    searchParams.get("reason") === SESSION_REPLACED_REASON;

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const supabase = createClient();

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      setError(error.message);
      setLoading(false);
      return;
    }

    // Record this session as the user's active session before leaving
    // so the previous device is evicted on its next request. Fail
    // closed: if activation fails, stay on /login and let the user
    // retry instead of landing in an unrecorded session.
    const activated = await activateUserSession();
    if (!activated) {
      setError(t("sessionActivationFailed"));
      setLoading(false);
      return;
    }

    // Full-page navigation (not router.push) so the browser issues a
    // fresh top-level request that carries the just-written Supabase
    // auth cookies to the middleware gating /dashboard. A soft
    // client-side navigation can reach the protected route before the
    // server observes the new session, so the middleware bounces it
    // back to /login — which looks like the page "just refreshing"
    // instead of signing in (issue #365). Mirrors the deliberate full
    // reload the invite-accept flow already uses in join/[token].
    const destination = inviteToken
      ? `/join/${encodeURIComponent(inviteToken)}`
      : "/dashboard";
    window.location.href = destination;
  };

  return (
    <div className="grid min-h-screen lg:grid-cols-2">
      {/* Brand panel — desktop only. On mobile the mark moves above the
          form so the first thing a user sees is still Chatteo. */}
      <aside className="hidden flex-col justify-between bg-primary p-12 text-primary-foreground lg:flex">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary-foreground text-primary">
            <MessageSquare className="h-5 w-5" />
          </span>
          <span className="text-lg font-semibold tracking-tight">Chatteo</span>
        </div>

        <div className="max-w-md">
          <h2 className="text-3xl font-semibold tracking-tight text-balance">
            {t("panelTitle")}
          </h2>
          <p className="mt-3 text-primary-foreground/80">{t("panelLead")}</p>

          <ul className="mt-10 space-y-6">
            {[
              { icon: MessageSquare, title: t("panelInboxTitle"), body: t("panelInboxBody") },
              { icon: CreditCard, title: t("panelPayTitle"), body: t("panelPayBody") },
              { icon: Sparkles, title: t("panelAiTitle"), body: t("panelAiBody") },
            ].map(({ icon: Icon, title, body }) => (
              <li key={title} className="flex gap-3">
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary-foreground/15">
                  <Icon className="h-4 w-4" />
                </span>
                <div>
                  <p className="font-medium">{title}</p>
                  <p className="text-sm text-primary-foreground/75">{body}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <p className="text-sm text-primary-foreground/60">
          <a href={MARKETING_URL} className="hover:text-primary-foreground">
            chatteo.co
          </a>
        </p>
      </aside>

      {/* Form column */}
      <main className="flex flex-col justify-center bg-background px-6 py-12 lg:px-16">
        <div className="mx-auto w-full max-w-sm">
          <div className="mb-8 flex items-center gap-2.5 lg:hidden">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <MessageSquare className="h-4 w-4" />
            </span>
            <span className="text-base font-semibold tracking-tight">Chatteo</span>
          </div>

          <h1 className="text-2xl font-semibold tracking-tight text-balance text-foreground">
            {inviteToken ? t("titleAccept") : t("titleWelcome")}
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            {inviteToken ? t("descAccept") : t("descWelcome")}
          </p>

          <form onSubmit={handleLogin} className="mt-8 flex flex-col gap-5">
            {sessionReplaced && !error && (
              <div className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-300">
                {t("sessionReplaced")}
              </div>
            )}
            {linkErrorMessage && !error && (
              <div className="rounded-lg border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-300">
                {linkErrorMessage}
              </div>
            )}
            {error && (
              <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-400">
                {error}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="email" className="text-sm font-medium text-foreground">
                {t("emailLabel")}
              </Label>
              <Input
                id="email"
                type="email"
                placeholder={t("emailPlaceholder")}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="h-11 border-border bg-card text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-foreground/20"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="password" className="text-sm font-medium text-foreground">
                {t("passwordLabel")}
              </Label>
              <Input
                id="password"
                type="password"
                placeholder={t("passwordPlaceholder")}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="h-11 border-border bg-card text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-foreground/20"
              />
              {/* Below the input so Tab goes email -> password -> link. */}
              <Link
                href="/forgot-password"
                className="self-end text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                {t("forgotPassword")}
              </Link>
            </div>

            <Button
              type="submit"
              disabled={loading}
              className="mt-1 h-11 w-full bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
            >
              {loading ? t("signingIn") : t("signIn")}
            </Button>
          </form>

          <p className="mt-8 text-sm text-muted-foreground">
            {t("noAccount")}{" "}
            <Link
              href={
                inviteToken
                  ? `/signup?invite=${encodeURIComponent(inviteToken)}`
                  : "/signup"
              }
              className="font-medium text-foreground underline decoration-primary/60 underline-offset-4 transition-colors hover:decoration-primary"
            >
              {t("createAccount")}
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}
