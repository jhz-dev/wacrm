import { errorClass, noticeClass } from './styles';

export function PageAlerts({
  notice,
  error,
}: {
  notice: string | null;
  error: string | null;
}) {
  if (!notice && !error) return null;
  return (
    <div className="mt-5 flex flex-col gap-2">
      {notice ? (
        <div role="status" className={noticeClass}>
          {notice}
        </div>
      ) : null}
      {error ? (
        <div role="alert" className={errorClass}>
          {error}
        </div>
      ) : null}
    </div>
  );
}
