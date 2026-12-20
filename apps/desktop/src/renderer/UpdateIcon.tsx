import * as Tooltip from "@radix-ui/react-tooltip";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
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

/**
 * Restart to update, as the rail's icon and Settings › Updates offer it: at once, as ChatGPT's and
 * VS Code's do, since a reply goes on on the agent host and drafts are kept; only while an unsent
 * message holds attached files, which a restart removes, it asks first, as Claude's and ChatGPT's
 * ask when something local would be lost. `returnFocus` gets focus back when the member cancels.
 */
export function useRestart(
  updates: Updates | null,
  returnFocus: RefObject<HTMLElement | null>,
): { restart: () => void; dialog: ReactNode } {
  const [asking, setAsking] = useState(false);
  const status = updates?.status;
  const install = () => {
    if (status?.state === "ready")
      window.updates.install(status.version, status.action);
  };
  const restart = () => (updates?.filesHeld ? setAsking(true) : install());
  const dialog = (
    <ConfirmDialog
      open={asking}
      onOpenChange={setAsking}
      title={t("update.confirm.title")}
      description={t("update.confirm.description")}
      confirm="update.confirm.restart"
      onConfirm={async () => {
        install();
        return null;
      }}
      returnFocus={returnFocus}
    />
  );
  return { restart, dialog };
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
// the download comes, the accent badge once it is ready, whose click restarts at once, a spinner
// while it restarts, and the error icon when it failed, whose click tries once more. Its words are
// its hover text, to the right as the rail's others, and its accessible name; a live region says
// each change of state, never each percent. A failed check shows only in Settings › Updates.
export function UpdateIcon() {
  const updates = useUpdates();
  const tile = useRef<HTMLButtonElement>(null);
  const { restart, dialog } = useRestart(updates, tile);
  const words = updates && iconWords(updates);
  const status = updates?.status;
  // The live region names the state, not the percentage, so a download says so once.
  const said =
    status?.state === "downloading"
      ? t("update.icon.downloadingUnknown")
      : words;
  const live = (
    <span role="status" className="sr-only">
      {said}
    </span>
  );
  if (!status || !words) return live;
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
  else if (status.state === "ready" || status.state === "failed")
    icon = (
      <button
        ref={tile}
        type="button"
        aria-label={words}
        aria-disabled={updates.checking && status.state === "failed"}
        onClick={() => {
          if (status.state === "ready") restart();
          else if (!updates.checking && "action" in status)
            window.updates.install(status.version, status.action);
        }}
        className={`control group/update ${box} hover:bg-hover active:bg-press`}
      >
        {status.state === "ready" ? (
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
    <>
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
      {live}
      {dialog}
    </>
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
