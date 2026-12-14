// What the agent details' tabs share: reading a tab's list as it shows, with Try again when the read
// failed, Loading…, and the switch a row turns something on or off with.
import { useEffect, useRef, useState } from "react";
import { Spinner } from "../icons.tsx";
import { secondaryButton } from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";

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

// An on/off switch, as the reference apps' tool toggles: the track fills with ink when on.
export function Switch({
  label,
  on,
  disabled,
  onChange,
}: {
  label: string;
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
      aria-disabled={disabled}
      onClick={() => !disabled && onChange(!on)}
      className={`control relative h-5 w-9 flex-none rounded-full border aria-disabled:opacity-40 ${on ? "border-accent bg-accent" : "border-line-strong bg-surface-2"}`}
    >
      <span
        className={`absolute top-0.5 size-3.5 rounded-full shadow-sm transition-[inset-inline-start] duration-150 ${on ? "start-[18px] bg-on-accent" : "start-0.5 bg-card"}`}
      />
    </button>
  );
}
