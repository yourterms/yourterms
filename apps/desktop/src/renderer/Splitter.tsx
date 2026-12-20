import { useEffect, useRef, useState } from "react";
import { useStable } from "./useStable.ts";

/** A pane's width: what it starts at, and the bounds a drag or a key keeps it in. */
export type Bounds = { initial: number; min: number; max: number };

/** `width` kept within `min` and `max`. */
export function clampWidth(width: number, { min, max }: Bounds): number {
  return Math.min(max, Math.max(min, width));
}

/**
 * Which border of its pane a handle is on: the trailing one, as the agents list's, or the leading
 * one, as the thread pane's at the window's trailing side, which widens as it moves away from it.
 */
export type Edge = "start" | "end";

/**
 * How a pane collapses: to `width`, and with `toggle`, the action that collapses it or brings it
 * back at the width it keeps, as the top bar's toggle does for the agents list.
 */
export type Collapse = { width: number; toggle: () => void };

/**
 * The width a key gives the pane: the arrows move the border 10 px as Slack's resizer does, with
 * Shift 48 px, Home and End to the bounds, Enter back to the initial width; null for any other key.
 * A pane that collapses to `snap`, as the agents list to its strip, collapses from the arrow that
 * narrows it at its least and from Home, as Slack's sidebar does, and the other arrow brings it
 * back at its least.
 */
export function widthAfterKey(
  event: Pick<KeyboardEvent, "key" | "shiftKey">,
  width: number,
  bounds: Bounds,
  edge: Edge = "end",
  snap?: number,
): number | null {
  const step = (event.shiftKey ? 48 : 10) * (edge === "end" ? 1 : -1);
  const narrowing = event.key === (edge === "end" ? "ArrowLeft" : "ArrowRight");
  if (snap !== undefined && narrowing && width <= bounds.min) return snap;
  switch (event.key) {
    case "ArrowRight":
      return clampWidth(width + step, bounds);
    case "ArrowLeft":
      return clampWidth(width - step, bounds);
    case "Home":
      return snap ?? bounds.min;
    case "End":
      return bounds.max;
    case "Enter":
      return bounds.initial;
    default:
      return null;
  }
}

/**
 * The width a drag that has moved the border to `width` gives the pane: within its bounds, held at
 * the initial width within 15 px of it as Slack's resizer does, or with `snap` its collapsed width
 * once the border passes half its least width, as Telegram Desktop's chat list snaps to its column
 * of pictures.
 */
export function draggedWidth(
  width: number,
  bounds: Bounds,
  snap?: number,
): number {
  if (snap !== undefined && width < bounds.min / 2) return snap;
  return clampWidth(
    Math.abs(width - bounds.initial) <= 15 ? bounds.initial : width,
    bounds,
  );
}

/** The width saved under `key`, or the initial one. */
export function savedWidth(
  storage: Pick<Storage, "getItem">,
  key: string,
  bounds: Bounds,
): number {
  const saved = Number(storage.getItem(key));
  return Number.isFinite(saved) && saved > 0
    ? clampWidth(saved, bounds)
    : bounds.initial;
}

// The handle on a pane's border, its trailing one unless `edge` says otherwise, as Slack's sidebar
// edge: an 8 px hit area centred on the 4 px gap, a focusable separator with the width as its
// value. Dragging resizes the pane, Escape during a drag puts it back, and the
// arrows, Home, End and Enter or a double-click move it from the keyboard (`widthAfterKey`); with
// `snap` a drag past half the least width collapses the pane to that width (`draggedWidth`). The
// drag follows the pointer while the handle holds its capture, and ends where it is when the
// capture goes: at the release, or when the window loses it mid-drag, as when another window
// takes the focus. A 2 px line shows in its middle while it is pointed at (after 100 ms) or
// dragged; the focus ring shows only from the keyboard. `onPreview` follows a drag, its width
// shown in place of the pane's own until the drag ends, and null when it ends or Escape cancels
// it; `onCommit` gets the width the pane is given, to be saved, and only when it differs from the
// width shown before, so a click on a border the window keeps narrower, or a drag or key further
// into that bound, leaves the member's width. On a pane that can `collapse`, Enter collapses it or
// brings it back through `collapse.toggle`, as WAI-ARIA's window splitter. A drag whose
// handle goes, as when the window narrows past a breakpoint mid-drag, ends as cancelled.
// `controls` names the pane's id, as the window splitter's `aria-controls`.
export function Splitter({
  label,
  width,
  bounds,
  edge = "end",
  collapse,
  controls,
  onPreview,
  onCommit,
}: {
  label: string;
  width: number;
  bounds: Bounds;
  edge?: Edge;
  /** How the pane collapses, when it can. */
  collapse?: Collapse;
  controls: string;
  onPreview: (width: number | null) => void;
  onCommit: (width: number) => void;
}) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const end = useStable((commit: boolean) => {
    const ended = drag.current;
    if (ended === null) return;
    drag.current = null;
    setDragging(false);
    if (commit && width !== ended.width) onCommit(width);
    onPreview(null);
  });
  useEffect(() => () => end(false), [end]);
  // Escape cancels a drag wherever focus is.
  useEffect(() => {
    if (!dragging) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      end(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dragging, end]);
  return (
    // biome-ignore lint/a11y/useSemanticElements: an <hr> takes no focus or keys; a focusable separator is ARIA's window splitter
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={collapse?.width ?? bounds.min}
      aria-controls={controls}
      aria-valuemax={bounds.max}
      data-dragging={dragging || undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start === null) return;
        const moved = event.clientX - start.x;
        onPreview(
          draggedWidth(
            start.width + (edge === "end" ? moved : -moved),
            bounds,
            collapse?.width,
          ),
        );
      }}
      onPointerCancel={() => end(false)}
      onLostPointerCapture={() => end(true)}
      onDoubleClick={() => onCommit(bounds.initial)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && collapse) {
          event.preventDefault();
          collapse.toggle();
          return;
        }
        const next = widthAfterKey(event, width, bounds, edge, collapse?.width);
        if (next === null) return;
        event.preventDefault();
        if (next !== width) onCommit(next);
      }}
      className={`group/splitter absolute inset-y-0 ${edge === "end" ? "-end-1.5" : "-start-1.5"} z-10 w-2 touch-none cursor-col-resize rounded-lg focus-visible:-outline-offset-2`}
    >
      <span className="absolute inset-y-1 start-[3px] w-0.5 rounded-full bg-cue opacity-0 transition-opacity duration-100 group-hover/splitter:opacity-100 group-hover/splitter:delay-100 group-data-dragging/splitter:opacity-100" />
    </div>
  );
}
