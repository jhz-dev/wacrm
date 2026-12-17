import Link from 'next/link';
import {
  buttonClass,
  cardPaddedClass,
  pageLeadClass,
  pageTitleClass,
} from './styles';

export function PageError({
  title,
  message,
  backHref = '/',
  backLabel = 'Back to overview',
}: {
  title: string;
  message: string;
  backHref?: string;
  backLabel?: string;
}) {
  return (
    <div className="mx-auto max-w-xl">
      <div className={cardPaddedClass} role="alert">
        <h1 className={pageTitleClass}>{title}</h1>
        <p className={pageLeadClass}>{message}</p>
        <p className="mt-5">
          <Link href={backHref} className={buttonClass}>
            {backLabel}
          </Link>
        </p>
      </div>
    </div>
  );
}
