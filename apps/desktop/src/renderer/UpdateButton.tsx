import { useEffect, useState } from "react";
import type { AppUpdates, Updates } from "../preload/bridge.ts";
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

// The top bar's update button, as VS Code's title bar Update and the badge Slack's top bar
// carries: it shows while a new version is on offer or on its way, and opens Settings › Updates,
// where the member consents. A check, or a read of the profile, that failed shows only there. Below 640 px of window width,
// where the search field also becomes an icon, it shows its icon alone, its words staying its
// accessible name, so it never covers the bar's leading buttons.
export function UpdateButton({ onOpen }: { onOpen: () => void }) {
  const updates = useUpdates();
  const status = updates?.status;
  if (!status || status.state === "current") return null;
  if (status.state === "failed" && status.version === null) return null;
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
      className={`control inline-flex h-8 flex-none items-center justify-center gap-2 rounded-lg px-3 font-semibold text-ui max-[639.98px]:w-8 max-[639.98px]:px-0 ${colors}`}
    >
      {status.state === "failed" ? (
        <ErrorIcon />
      ) : status.state === "downloading" || status.state === "installing" ? (
        <Spinner small />
      ) : (
        <DownloadIcon />
      )}
      <span className="max-[639.98px]:sr-only">{t(label)}</span>
    </button>
  );
}
