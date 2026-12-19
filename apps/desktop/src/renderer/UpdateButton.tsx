import { useEffect, useMemo, useState } from "react";
import type { AppUpdates, Updates } from "../preload/bridge.ts";
import type { ListedAgent } from "./agents.ts";
import { DownloadIcon, ErrorIcon, Spinner } from "./icons.tsx";
import { type MessageKey, t } from "./messages.ts";

declare global {
  interface Window {
    /** The app's own updater, exposed by src/preload/preload.ts. */
    updates: AppUpdates;
  }
}

/** The app's updates as the main process last told them; null until it has. */
export function useUpdates(): Updates | null {
  const [updates, setUpdates] = useState<Updates | null>(null);
  useEffect(() => window.updates.onChange(setUpdates), []);
  return updates;
}

/**
 * Holds the app's update while one of `agents` is working, a turn or background work, because the
 * app never restarts then; worked out once per change of the list, not per streamed frame.
 */
export function useHoldUpdate(agents: ListedAgent[]): void {
  const working = useMemo(
    () =>
      agents.some(({ status }) => status.working || status.runningTasks > 0),
    [agents],
  );
  useEffect(() => window.updates.setBusy(working), [working]);
}

// The top bar's update button, as VS Code's title bar Update and the badge Slack's top bar
// carries: it shows while a new version is on offer or on its way, and opens Settings › Updates,
// where the member consents. A check that failed shows only there.
export function UpdateButton({ onOpen }: { onOpen: () => void }) {
  const updates = useUpdates();
  const status = updates?.status;
  if (!status || status.state === "current") return null;
  if (status.state === "failed" && status.reason === "check") return null;
  const look: Record<typeof status.state, [MessageKey, string]> = {
    available: [
      "update.button.available",
      "bg-accent text-on-accent hover:bg-accent-hover",
    ],
    downloading: ["update.button.downloading", "hover:bg-hover"],
    waiting: ["update.button.waiting", "hover:bg-hover"],
    installing: ["update.button.installing", "hover:bg-hover"],
    failed: ["update.button.failed", "text-error-fg hover:bg-hover"],
  };
  const [label, colors] = look[status.state];
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`control inline-flex h-7 flex-none items-center gap-1.5 rounded-md px-2.5 font-medium text-small ${colors}`}
    >
      {status.state === "failed" ? (
        <ErrorIcon />
      ) : status.state === "downloading" || status.state === "installing" ? (
        <Spinner small />
      ) : (
        <DownloadIcon />
      )}
      {t(label)}
    </button>
  );
}
