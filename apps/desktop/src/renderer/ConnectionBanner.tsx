import { useEffect, useState } from "react";
import type { Connection } from "../preload/bridge.ts";
import { unavailableReason } from "./connection.ts";
import { WifiOffIcon } from "./icons.tsx";
import { t } from "./messages.ts";

// The window's one connection notice (Slack's strip while it reconnects, in the brand's error
// look): once the agent host has been away past the link's quiet 15 seconds, a strip across the top
// of the panel says Disconnected, why, and when the link tries again, with Try again and Open
// settings (on Agent host, or on Updates when the host refuses this app as too old: the caller
// chooses); in a narrow window its words wrap rather than being cut. It stays
// while Try again tries, goes when the host is back, and says Connected again once for screen
// readers. A shorter loss shows nothing.
export function ConnectionBanner({
  connection,
  onReconnect,
  onOpenSettings,
}: {
  connection: Connection;
  onReconnect: () => void;
  onOpenSettings: () => void;
}) {
  const [lost, setLost] = useState(false);
  const [back, setBack] = useState(false);
  const unavailable = connection.state === "unavailable";
  if (unavailable && !lost) {
    setLost(true);
    setBack(false);
  }
  if (lost && connection.state === "ready") {
    setLost(false);
    setBack(true);
  }
  const retryAt = unavailable ? connection.retryAt : null;
  const now = useNow(retryAt !== null);
  const reason = unavailableReason(connection);
  const retry =
    retryAt !== null
      ? t("banner.retryIn", {
          seconds: String(Math.max(1, Math.ceil((retryAt - now) / 1000))),
        })
      : unavailable &&
        connection.reason !== "appOutdated" &&
        connection.reason !== "hostOutdated" &&
        t("banner.retrying");

  // Announced as an alert when the host is lost or the reason changes, and once when it is back;
  // the countdown stays out of it, so it is not read out every second.
  const announced = unavailable
    ? `${t("banner.disconnected")}. ${reason ? t(reason) : ""}`
    : back
      ? t("banner.connectedAgain")
      : "";

  return (
    <>
      <span role="alert" className="sr-only">
        {announced}
      </span>
      {unavailable && (
        <section
          aria-label={t("banner.label")}
          className="flex min-h-9 flex-none flex-wrap items-center gap-x-2 gap-y-1 border-error-edge border-b bg-error-bg py-1 ps-4 pe-2"
        >
          <span className="flex flex-none items-center gap-2 text-error-fg">
            <WifiOffIcon />
            <strong className="font-semibold">
              {t("banner.disconnected")}
            </strong>
          </span>
          <span className="min-w-0 flex-[1_1_12rem] select-text">
            {reason && t(reason)} {retry}
          </span>
          <span className="ms-auto flex flex-none gap-2">
            <button
              type="button"
              onClick={onReconnect}
              className="control inline-flex h-7 items-center rounded-md border border-line-strong bg-window px-3 font-medium hover:bg-hover"
            >
              {t("runner.tryAgain")}
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              className="control h-7 rounded-md px-2.5 font-medium hover:bg-hover"
            >
              {t("banner.openSettings")}
            </button>
          </span>
        </section>
      )}
    </>
  );
}

/** The time, each second while `ticking`, for a countdown. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
