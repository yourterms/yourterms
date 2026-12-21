import { useEffect, useState } from "react";
import { IconButton } from "../IconButton.tsx";
import { CheckIcon, CopyIcon, ErrorIcon } from "../icons.tsx";
import { t } from "../messages.ts";

// Copies text and confirms beside the button, leaving focus where it is. A failed copy says so,
// and the text stays selectable on the page. `text` may be read first, as a long output's whole
// text is; one that could not be read copies nothing and says so. In a message's toolbar it
// is a full-size icon whose check alone confirms, so the toolbar keeps its size, and Copied or
// Couldn't copy reaches screen readers only.
export function CopyButton({
  label,
  text,
  side = "top",
  toolbar = false,
  shortcut,
}: {
  label: string;
  text: string | (() => Promise<string | null>);
  /** Where its tooltip shows, clear of the text around it. */
  side?: "top" | "bottom" | "left";
  toolbar?: boolean;
  /** Its key in a message's toolbar (`actionKeys`). */
  shortcut?: string;
}) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);

  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => setResult(null), 2000);
    return () => clearTimeout(timer);
  }, [result]);

  async function copy() {
    const value = typeof text === "string" ? text : await text();
    if (value === null) {
      setResult("failed");
      return;
    }
    navigator.clipboard.writeText(value).then(
      () => setResult("copied"),
      () => setResult("failed"),
    );
  }

  return (
    <span className="inline-flex items-center">
      <IconButton
        label={label}
        quiet={!toolbar}
        toolbar={toolbar}
        shortcut={shortcut}
        side={side}
        onClick={copy}
        className={
          result === "copied" ? "motion-safe:[&>svg]:animate-status-in" : ""
        }
      >
        {result === "copied" ? <CheckIcon /> : <CopyIcon />}
      </IconButton>
      <span
        role="status"
        className={toolbar ? "sr-only" : "order-first text-small [&>span]:me-2"}
      >
        {result === "copied" && (
          <span className="text-fg-2 motion-safe:animate-status-in">
            {t("chat.copied")}
          </span>
        )}
        {result === "failed" && (
          <span className="inline-flex items-center gap-2 text-error-fg">
            <ErrorIcon />
            {t("chat.copyFailed")}
          </span>
        )}
      </span>
    </span>
  );
}
