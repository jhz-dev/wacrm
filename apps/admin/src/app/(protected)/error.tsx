'use client';

import { useEffect } from 'react';
import {
  buttonClass,
  cardPaddedClass,
  pageLeadClass,
  pageTitleClass,
} from '@/components/styles';

export default function ProtectedError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[admin-ui] protected route error', error.name);
  }, [error]);

  return (
    <div className={`mx-auto max-w-xl ${cardPaddedClass}`} role="alert">
      <h1 className={pageTitleClass}>Something went wrong</h1>
      <p className={pageLeadClass}>
        The admin page could not be loaded. No partial data is shown. Try again
        or sign out and back in.
      </p>
      <button type="button" onClick={reset} className={`mt-5 ${buttonClass}`}>
        Try again
      </button>
    </div>
  );
}
