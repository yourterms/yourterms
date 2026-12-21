import * as Popover from "@radix-ui/react-popover";
import * as Tooltip from "@radix-ui/react-tooltip";
import { Fragment, useId, useRef, useState } from "react";
import { IconButton } from "../IconButton.tsx";
import { ErrorIcon, Spinner } from "../icons.tsx";
import { errorBox, secondaryButton } from "../look.ts";
import { menuPadding } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import { tabFocusOnly } from "../tooltip.ts";
import {
  type Context,
  type ContextRowKey,
  type ContextView,
  contextView,
  percentLabel,
  tokensLabel,
} from "./context.ts";

/** Compacting the chat from the panel, which the chat pane runs so `/compact` can too. */
export type Compaction = {
  /** A compaction request is on its way. */
  sending: boolean;
  /** Why the last one did not start; null once another is on its way. */
  error: MessageKey | null;
  /** A turn runs, so Compact waits for it to end. */
  working: boolean;
  onCompact: () => void;
};

// How full the chat is for its model, as Claude's usage ring: a ring before Send, no figure beside
// it, filling clockwise from the top with the percent of the model's whole window used, in ink within 10% of where the chat compacts,
// which its accessible name says too. The fill has square ends, so at low use it is a thin mark,
// not a spinner's rounded arc stopped (only running things move). A click opens the popover above it, Claude Code's Context
// card: Context with n% used, the
// tokens used of the window and the model, a bar of the window with the agent's threshold marked
// and named, and the rows that add up to it, each in tokens and percent of the window; then Compact
// chat while the app is connected, its tooltip saying it summarises older messages, as the
// agent's Settings do. Compact is offered whatever the ring shows, and waits only while a
// turn runs, saying so in its tooltip and its accessible description. A chat the host has not
// counted, as before its first model call, keeps the ring, empty, and the popover says why (not
// counted yet, or its model not available), with nothing to compact.
export function ContextPanel({
  context,
  modelName,
  modelUnavailable,
  compactAt,
  open,
  onOpenChange,
  compaction,
  onInspect,
}: {
  /** Null while the host has not counted the chat. */
  context: Context | null;
  /** The chat's model's name; null while the host's models are not known. */
  modelName: string | null;
  /** The host's models are known and the chat's is not among them, so it cannot be counted. */
  modelUnavailable: boolean;
  /** The agent's `compactAt`. */
  compactAt: number | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Set while the app is connected to the runner. */
  compaction: Compaction | null;
  onInspect?: (opener: HTMLElement | null) => void;
}) {
  const view = context && contextView(context, compactAt);
  const heading = useRef<HTMLHeadingElement>(null);
  const ring = useRef<HTMLButtonElement>(null);
  const percent = { percent: String(view?.percent ?? 0) };
  const used = view
    ? t("context.used", {
        tokens: tokensLabel(view.used),
        window: tokensLabel(view.total),
      })
    : t(modelUnavailable ? "context.modelUnavailable" : "context.uncounted");
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <IconButton
          ref={ring}
          label={t("context.title")}
          aria-label={
            view
              ? t(view.near ? "context.openNear" : "context.open", percent)
              : t("context.openUncounted")
          }
          className="data-[state=open]:bg-hover"
        >
          <svg
            viewBox="0 0 16 16"
            className="size-4 -rotate-90"
            aria-hidden="true"
          >
            <circle
              cx="8"
              cy="8"
              r="6"
              fill="none"
              strokeWidth="2"
              className="stroke-line-strong"
            />
            {view && view.bar.used > 0 && (
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                strokeWidth="2"
                pathLength={100}
                strokeDasharray={`${view.bar.used * 100} 100`}
                className={view.near ? "stroke-fg" : "stroke-fg-2"}
              />
            )}
          </svg>
          {view && (
            <meter
              min={0}
              max={100}
              value={view.percent}
              aria-label={t("meter.label")}
              className="sr-only"
            />
          )}
        </IconButton>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={menuPadding}
          aria-label={t("context.title")}
          // Focus starts on the heading, not Compact chat, so Enter right after opening does
          // nothing (WAI-ARIA: the least consequential element).
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            heading.current?.focus();
          }}
          className="z-50 grid max-h-(--radix-popover-content-available-height) w-[min(272px,var(--radix-popover-content-available-width))] gap-1 overflow-auto rounded-xl border border-line-strong bg-card p-3 text-fg shadow-lg outline-none data-[state=open]:animate-fade-in"
        >
          <div className="flex items-baseline justify-between gap-2">
            <h2 ref={heading} tabIndex={-1} className="text-ui outline-none">
              {t("context.title")}
            </h2>
            {view && (
              <p className="select-text font-semibold text-small">
                {t("context.percent", percent)}
              </p>
            )}
          </div>
          <p className="select-text text-fg-2 text-small">
            {modelName ? `${used} · ${modelName}` : used}
          </p>
          {view && <Counted view={view} compaction={compaction} />}
          {onInspect && (
            <button
              type="button"
              onClick={() => {
                onOpenChange(false);
                onInspect(ring.current);
              }}
              className="control h-8 rounded-lg px-3 font-semibold text-cue text-ui hover:bg-hover"
            >
              {t("inspect.latest")}
            </button>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The panel's bar, rows and Compact, once the host has counted the chat. */
function Counted({
  view,
  compaction,
}: {
  view: ContextView;
  compaction: Compaction | null;
}) {
  return (
    <>
      <ContextBar
        {...view.bar}
        near={view.near}
        marked={view.threshold !== null}
      />
      {view.threshold !== null && (
        <p className="flex items-center gap-2 text-fg-2 text-small">
          <span aria-hidden="true" className="mx-1 h-3 w-0.5 flex-none bg-fg" />
          {t("context.compactsAt", { limit: tokensLabel(view.threshold) })}
        </p>
      )}
      <div className="mt-1 grid select-text grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1 text-small tabular-nums">
        {view.rows.map((row) => (
          <Fragment key={row.key}>
            <RowKey row={row.key} near={view.near} />
            <span className="min-w-0 text-fg-2">
              {t(`context.row.${row.key}`)}
            </span>
            <span className="text-end">{tokensLabel(row.thousands)}</span>
            <span className="min-w-[3.25rem] text-end text-fg-2">
              {percentLabel(row.tenths)}
            </span>
          </Fragment>
        ))}
      </div>
      {compaction && <CompactFooter compaction={compaction} />}
    </>
  );
}

// The window as a bar, as VS Code's: the tokens used from the start, the free part up to where the
// chat compacts, the part past the agent's threshold lighter, after a mark, then the safety
// margin in a solid mid grey and the reply's room hatched at the end, two looks so the two rows
// are told apart, since one look for both was too similar; the used part covers them after
// a compaction that failed.
function ContextBar({
  used,
  point,
  limit,
  reply,
  near,
  marked,
}: {
  used: number;
  point: number;
  limit: number;
  /** The reply's room, at the bar's end, after the margin. */
  reply: number;
  near: boolean;
  /** Whether the agent's threshold sets `point`, which a mark then shows. */
  marked: boolean;
}) {
  const percent = (share: number) => `${share * 100}%`;
  return (
    <div
      aria-hidden="true"
      className="relative mt-1 h-1.5 overflow-hidden rounded-full bg-line/40"
    >
      <div
        className="absolute inset-y-0 start-0 bg-line"
        style={{ width: percent(point) }}
      />
      <div
        className="absolute inset-y-0 bg-fg-3/45"
        style={{
          insetInlineStart: percent(limit),
          width: percent(1 - limit - reply),
        }}
      />
      <div
        className="hatched absolute inset-y-0 end-0 bg-line"
        style={{ width: percent(reply) }}
      />
      <div
        className={`absolute inset-y-0 start-0 rounded-full ${near ? "bg-fg" : "bg-fg-2"}`}
        style={{ width: percent(used) }}
      />
      {marked && (
        <div
          className="absolute inset-y-0 w-0.5 bg-fg"
          style={{ insetInlineStart: percent(point) }}
        />
      )}
    </div>
  );
}

/** A row's key, drawn as its part of the bar. */
function RowKey({ row, near }: { row: ContextRowKey; near: boolean }) {
  const square = "size-2.5 rounded-[2px]";
  const look = {
    used: `${square} ${near ? "bg-fg" : "bg-fg-2"}`,
    free: `${square} bg-line`,
    past: `${square} bg-line/40`,
    reply: `${square} hatched bg-line`,
    replyReserve: `${square} hatched bg-line`,
    margin: `${square} bg-fg-3/45`,
  }[row];
  return <span aria-hidden="true" className={`flex-none ${look}`} />;
}

function CompactFooter({ compaction }: { compaction: Compaction }) {
  const { sending, working, error } = compaction;
  const hint = t(working ? "context.waitForReply" : "context.compactHint");
  // The hint describes the button also while its tooltip is shut, so a screen reader hears why
  // Compact waits on any focus; while it shows, Radix describes the button by it instead.
  const hintId = useId();
  const [tipOpen, setTipOpen] = useState(false);
  const button = (
    <button
      type="button"
      aria-disabled={sending || working}
      aria-describedby={tipOpen ? undefined : hintId}
      onClick={() => !sending && !working && compaction.onCompact()}
      className={`${secondaryButton} mt-2 justify-center`}
    >
      {sending && <Spinner />}
      {t("context.compact")}
    </button>
  );
  return (
    <>
      <Tooltip.Provider delayDuration={300}>
        <Tooltip.Root onOpenChange={setTipOpen}>
          <Tooltip.Trigger asChild onFocus={tabFocusOnly}>
            {button}
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content
              side="top"
              sideOffset={4}
              className="z-50 rounded-md bg-fg px-2 py-1 text-small text-window"
            >
              {hint}
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
      </Tooltip.Provider>
      <span id={hintId} hidden>
        {hint}
      </span>
      {/* While the chat works, the tooltip already says when Compact is back. */}
      {error && !(working && error === "context.busy") && (
        <p role="alert" className={`mt-1 ${errorBox}`}>
          <ErrorIcon />
          <span>
            <strong className="me-1.5 font-semibold text-error-fg">
              {t("context.notCompacted")}
            </strong>
            {t(error)}
          </span>
        </p>
      )}
    </>
  );
}
