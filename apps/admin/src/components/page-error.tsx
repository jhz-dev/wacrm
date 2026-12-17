import Link from 'next/link';
import {
  buttonClass,
  cardClass,
  pageLeadClass,
  pageTitleClass,
} from './styles';

export function PageError({
  title,
  message,
}: {
  title: string;
  message: string;
}) {
  return (
    <div className="mx-auto max-w-xl">
      <div className={cardClass} role="alert">
        <h1 className={pageTitleClass}>{title}</h1>
        <p className={pageLeadClass}>{message}</p>
        <p className="mt-4">
          <Link href="/" className={buttonClass}>
            Back to overview
          </Link>
        </p>
      </div>
    </div>
  );
}
