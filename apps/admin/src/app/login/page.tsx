import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { LoginForm, type LoginReason } from '@/components/login-form';
import { firstQueryValue } from '@/lib/admin/errors';
import { getAdminAuth } from '@/lib/auth/guard';

export const metadata: Metadata = {
  title: 'Sign in',
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string | string[] | undefined }>;
}) {
  const auth = await getAdminAuth();
  if (auth.status === 'ok') {
    redirect('/');
  }

  const params = await searchParams;
  const queryReason = firstQueryValue(params.reason);
  let reason: LoginReason = null;
  if (queryReason === 'not_admin' || queryReason === 'unavailable') {
    reason = queryReason;
  } else if (auth.status === 'not_admin') {
    reason = 'not_admin';
  } else if (auth.status === 'error') {
    reason = 'unavailable';
  }

  return <LoginForm reason={reason} />;
}
