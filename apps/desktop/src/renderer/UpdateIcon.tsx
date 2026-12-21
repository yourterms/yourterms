import * as Tooltip from "@radix-ui/react-tooltip";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AppUpdates, Updates } from "../preload/bridge.ts";
import { DownloadIcon, ErrorIcon, Spinner } from "./icons.tsx";
import { t } from "./messages.ts";
import { ConfirmDialog } from "./sidebar/ConfirmDialog.tsx";
import { tabFocusOnly } from "./tooltip.ts";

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

// The question the updater asks when Restart to update would remove files attached to messages
// not sent, as Claude's and ChatGPT's ask only when something local would be lost: the updater
// decides to ask, from what it knows of the files when the click comes, and this dialog only shows
// that state, for the version and action it names. Restart there is a click on that action, so it
// restarts for that offer only; the dialog goes when the state does, as when the offer is replaced
// or no files are held any more. Mounted once in the window, outside the narrow window's drawer.
export function UpdateQuestion() {
  const updates = useUpdates();
  const status = updates?.status;
  const asking = status?.state === "asking" ? status : null;
  // Focus goes back where it was when the question came, the icon or Settings' button.
  const opener = useRef<HTMLElement | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const key = asking && `${asking.version} ${asking.action}`;
  const answered = useRef(false);
  if (key !== shown) {
    setShown(key);
    answered.current = false;
    if (key) opener.current = document.activeElement as HTMLElement | null;
  }
  return (
    <ConfirmDialog
      open={asking !== null}
      onOpenChange={(open) => {
        if (open || !asking || answered.current) return;
        window.updates.cancel(asking.version, asking.action);
      }}
      title={t("update.confirm.title")}
      description={t("update.confirm.description")}
      confirm="update.confirm.restart"
      onConfirm={async () => {
        if (asking) {
          answered.current = true;
          window.updates.install(asking.version, asking.action);
        }
        return null;
      }}
      returnFocus={opener}
    />
  );
}

// Says each change of the update's state to screen readers, never each percent, from outside the
// narrow window's drawer, so a change is heard with the drawer closed too; empty until there is
// something to say, so the first change is heard.
export function UpdateAnnouncer() {
  const updates = useUpdates();
  const status = updates?.status;
  const said =
    status?.state === "downloading"
      ? t("update.icon.downloadingUnknown")
      : updates && iconWords(updates);
  return (
    <span role="status" className="sr-only">
      {said}
    </span>
  );
}

/** What the icon shows, in words: its hover text and accessible name. */
function iconWords(updates: Updates): string | null {
  const { status, checking } = updates;
  switch (status.state) {
    case "current":
      return null;
    case "downloading":
      return status.percent === null
        ? t("update.icon.downloadingUnknown")
        : t("update.icon.downloading", { percent: status.percent });
    case "ready":
    case "asking":
      return t("update.icon.ready", { version: status.version });
    case "installing":
      return t("update.icon.installing");
    case "failed":
      if (status.version === null) return null;
      // Try again's check is on its way.
      if (checking) return t("update.checking");
      return t("update.icon.failed", { version: status.version });
  }
}

// The app's update at the rail's foot, above the member's picture, as ChatGPT's rail and sidebar
// footer show it: absent while there is nothing to do, a ring filling clockwise from 12 o'clock as
// the download comes, the accent badge once it is ready, whose click restarts at once (or has the
// updater ask, `UpdateQuestion`), a spinner while it restarts, and the error icon when it failed,
// whose click tries once more. Its words are its hover text, to the right as the rail's others, and
// its accessible name; `UpdateAnnouncer` says each change of state. A failed check shows only in
// Settings › Updates.
export function UpdateIcon() {
  const updates = useUpdates();
  const words = updates && iconWords(updates);
  const status = updates?.status;
  if (!status || !words) return null;
  const box = "grid h-8 w-9 place-items-center rounded-lg";
  let icon: ReactNode;
  if (status.state === "downloading")
    icon = (
      <span
        role="progressbar"
        aria-label={t("update.icon.downloadingUnknown")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={status.percent ?? undefined}
        aria-valuetext={words}
        className={`control relative ${box} text-accent`}
      >
        <Ring percent={status.percent} />
        <span className="absolute grid place-items-center [&>svg]:size-3">
          <DownloadIcon />
        </span>
      </span>
    );
  else if (
    status.state === "ready" ||
    status.state === "asking" ||
    status.state === "failed"
  )
    icon = (
      <button
        type="button"
        aria-label={words}
        aria-disabled={updates.checking && status.state === "failed"}
        onClick={() => {
          // Restart to update, or Try again once no check runs; the updater decides whether to
          // ask first. While it asks, its dialog answers.
          if (status.state === "asking" || !("action" in status)) return;
          if (status.state === "failed" && updates.checking) return;
          window.updates.install(status.version, status.action);
        }}
        className={`control group/update ${box} hover:bg-hover active:bg-press`}
      >
        {status.state !== "failed" ? (
          <span className="grid size-6 place-items-center rounded-full bg-accent text-on-accent group-hover/update:bg-accent-hover [&>svg]:size-3.5">
            <DownloadIcon />
          </span>
        ) : updates.checking ? (
          <Spinner />
        ) : (
          <ErrorIcon />
        )}
      </button>
    );
  else
    icon = (
      <span
        role="img"
        aria-label={words}
        className={`control ${box} text-fg-2`}
      >
        <Spinner />
      </span>
    );
  return (
    <Tooltip.Provider delayDuration={300}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild onFocus={tabFocusOnly}>
          {icon}
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side="right"
            sideOffset={6}
            className="z-50 rounded-md bg-fg px-2 py-1 text-small text-window data-[state=closed]:animate-fade-out data-[state=delayed-open]:animate-fade-in"
          >
            {words}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

/**
 * ChatGPT's ring: a faint track and an arc of `percent`, from 12 o'clock clockwise, easing over
 * 120 ms as each percent comes, and without motion where the member asks for less; the track alone
 * until the size is known.
 */
function Ring({ percent }: { percent: number | null }) {
  return (
    <svg
      viewBox="0 0 20 20"
      aria-hidden="true"
      className="size-5 -rotate-90 fill-none stroke-2 stroke-current"
    >
      <circle cx="10" cy="10" r="8.5" className="opacity-[0.16]" />
      {!!percent && (
        <circle
          cx="10"
          cy="10"
          r="8.5"
          pathLength={100}
          strokeDasharray={100}
          strokeDashoffset={100 - percent}
          className="[stroke-linecap:round] motion-safe:transition-[stroke-dashoffset] motion-safe:duration-[120ms] motion-safe:ease-out"
        />
      )}
    </svg>
  );
}
