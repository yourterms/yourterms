import { ErrorIcon } from "./icons.tsx";
import { errorBox } from "./look.ts";
import { type MessageKey, t } from "./messages.ts";

/** A failure in the app error's box (`errorBox`): what did not happen, in bold, and why. */
export function Problem({
  title,
  reason,
}: {
  title: MessageKey;
  reason: MessageKey;
}) {
  return (
    <p role="alert" className={errorBox}>
      <ErrorIcon />
      <span>
        <strong className="me-1.5 font-semibold text-error-fg">
          {t(title)}
        </strong>
        {t(reason)}
      </span>
    </p>
  );
}
