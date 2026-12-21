// What the agent details' tabs share: reading a tab's list as it shows, with Try again when the read
// failed, Loading…, and the switch a row turns something on or off with.
import { MAX_INSTRUCTIONS_LENGTH } from "@yourterms/protocol";
import {
  type FocusEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Spinner } from "../icons.tsx";
import { secondaryButton } from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";

/** Keep the current row in view when a list turns into a horizontal strip. */
export function useCurrentRow(current: string | undefined) {
  const row = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: selection moves the ref to a different button
  useLayoutEffect(() => {
    const button = row.current;
    const list = button?.parentElement;
    if (!button || !list) return;
    // Scroll the strip alone. Moving the whole dialog can pull an open
    // model picker away from the screen as the window shrinks.
    const withinList = {
      block: "nearest",
      inline: "nearest",
      container: "nearest",
    } as const;
    const observer = new ResizeObserver(() =>
      button.scrollIntoView(withinList),
    );
    observer.observe(list);
    return () => observer.disconnect();
  }, [current]);
  return row;
}

/** A failure a tab shows in a `Problem`: what did not happen, and why. */
export type Failure = { title: MessageKey; reason: MessageKey };

export function useLoad(load: () => Promise<MessageKey | null>, key: string) {
  const [error, setError] = useState<MessageKey | null>(null);
  const [attempt, setAttempt] = useState(0);
  const run = useRef(load);
  run.current = load;
  // Reads again for each agent and each Try again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads again for each agent (`key`) and each Try again (`attempt`); `run` holds the latest load
  useEffect(() => {
    let current = true;
    setError(null);
    void run.current().then((failed) => {
      if (current) setError(failed);
    });
    return () => {
      current = false;
    };
  }, [key, attempt]);
  return { error, retry: () => setAttempt((n) => n + 1) };
}

/** A list not read yet: why its read failed, with Try again, else Loading… in `label`'s words. */
export function LoadState({
  load,
  label,
}: {
  load: ReturnType<typeof useLoad>;
  label: MessageKey;
}) {
  if (load.error)
    return (
      <div className="grid justify-items-start gap-2">
        <Problem title="agentMenu.loadFailed" reason={load.error} />
        <button type="button" onClick={load.retry} className={secondaryButton}>
          {t("runner.tryAgain")}
        </button>
      </div>
    );
  return (
    <p className="flex items-center gap-2 text-fg-2">
      <Spinner />
      {t(label)}
    </p>
  );
}

// Chromium reveals only the caret in a textarea. Tab wrapping from Close to
// the first field in a dialog skips scrolling altogether.
export function revealField(event: FocusEvent<HTMLElement>) {
  event.currentTarget.scrollIntoView({ block: "nearest" });
}

/** The same optional job at creation and in the agent's settings. */
export function Instructions({
  text,
  onChange,
}: {
  text: string;
  onChange: (text: string) => void;
}) {
  const field = useId();
  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={field} className="font-medium">
          {t("settings.instructions")}
        </label>
        <span
          className="text-fg-3 text-small tabular-nums"
          id={`${field}-limit`}
        >
          {text.length.toLocaleString("en")} /{" "}
          {MAX_INSTRUCTIONS_LENGTH.toLocaleString("en")}
        </span>
      </div>
      <textarea
        id={field}
        aria-describedby={`${field}-hint ${field}-limit`}
        rows={3}
        maxLength={MAX_INSTRUCTIONS_LENGTH}
        className="min-h-20 resize-y rounded-lg border border-line-strong bg-window px-3 py-2 text-prose"
        onFocus={revealField}
        value={text}
        onChange={(event) => onChange(event.target.value)}
      />
      <p className="text-fg-3 text-ui" id={`${field}-hint`}>
        {t("settings.instructionsHint")}
      </p>
    </div>
  );
}

// An on/off switch, as the reference apps' tool toggles: the track fills with ink when on.
export function Switch({
  label,
  describedBy,
  on,
  disabled,
  onChange,
}: {
  label: string;
  describedBy?: string;
  on: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      aria-describedby={describedBy}
      aria-disabled={disabled}
      onClick={() => !disabled && onChange(!on)}
      className={`control relative h-5 w-9 flex-none rounded-full border aria-disabled:opacity-40 ${on ? "border-accent bg-accent" : "border-line-strong bg-surface-2"}`}
    >
      <span
        className={`absolute top-px size-4 rounded-full transition-[inset-inline-start] duration-150 ${on ? "start-[17px] bg-on-accent" : "start-px bg-card"}`}
      />
    </button>
  );
}
