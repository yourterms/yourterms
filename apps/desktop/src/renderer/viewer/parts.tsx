// The pieces the previews share: what each gets from the frame, the floating toolbar with zoom and
// Find, a state with its way out, Find's marks, and a click on the empty ground that closes.
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { IconButton } from "../IconButton.tsx";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  MinusIcon,
  PlusIcon,
  SearchIcon,
  Spinner,
} from "../icons.tsx";
import { t } from "../messages.ts";

/** A key handler a preview gives the frame: true when it took the key. */
export type Keys = RefObject<((event: KeyboardEvent) => boolean) | null>;

/** What every preview gets from the frame. */
export type PreviewProps = {
  name: string;
  mediaType: string;
  bytes: Uint8Array;
  /** The preview's keys, offered before the frame's own. */
  keys: Keys;
  /** Escape: true when the preview closed something of its own, Find. */
  onEscape: RefObject<(() => boolean) | null>;
  /** A click on the empty ground around the file closes the viewer, as in Slack. */
  onGroundClick: () => void;
  /** Download and Open with your default app, for a file the preview cannot show after all. */
  fallback: ReactNode;
};

/** The platform's modifier, ⌘ on macOS and Ctrl elsewhere, held alone. */
export function platformKey(event: KeyboardEvent, key: string): boolean {
  const mac = navigator.userAgent.includes("Mac");
  return (
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    !event.altKey &&
    event.key.toLowerCase() === key
  );
}

/** A key pressed without Ctrl, ⌘ or Alt, outside a field: + = − 0 zoom only so. */
function plainKey(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  return (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !(target?.closest("input, textarea, [contenteditable]") ?? false)
  );
}

/** The zoom a key asks for, without Ctrl so the window's own Ctrl+= zoom stays the window's. */
export function zoomKey(event: KeyboardEvent): "in" | "out" | "reset" | null {
  if (!plainKey(event)) return null;
  return (
    ({ "+": "in", "=": "in", "-": "out", "0": "reset" } as const)[event.key] ??
    null
  );
}

/** The next step up or down a list of zoom steps, from a zoom between them too. */
export function step(steps: number[], zoom: number, up: boolean): number {
  if (up) return steps.find((each) => each > zoom + 0.001) ?? zoom;
  return [...steps].reverse().find((each) => each < zoom - 0.001) ?? zoom;
}

/** Ctrl and the wheel (a pinch on a touchpad) zoom the file, not the window. */
export function useWheelZoom(
  element: RefObject<HTMLElement | null>,
  onZoom: (up: boolean) => void,
) {
  const latest = useRef(onZoom);
  latest.current = onZoom;
  useEffect(() => {
    const target = element.current;
    if (!target) return;
    // Not passive, so the window's own zoom does not happen too.
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      latest.current(event.deltaY < 0);
    };
    target.addEventListener("wheel", onWheel, { passive: false });
    return () => target.removeEventListener("wheel", onWheel);
  }, [element]);
}

/**
 * A press and release on the empty ground (`isGround` says what counts) closes the viewer, as in
 * Slack; never the end of a drag or of a text selection.
 */
export function useGroundClick(
  onGroundClick: () => void,
  isGround: (target: HTMLElement) => boolean,
) {
  const pressed = useRef<{ x: number; y: number } | null>(null);
  return {
    onPointerDown(event: ReactPointerEvent) {
      pressed.current =
        event.button === 0 && isGround(event.target as HTMLElement)
          ? { x: event.clientX, y: event.clientY }
          : null;
    },
    onPointerUp(event: ReactPointerEvent) {
      const start = pressed.current;
      pressed.current = null;
      if (
        start &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4 &&
        document.getSelection()?.isCollapsed !== false
      )
        onGroundClick();
    },
  };
}

/** Focus goes to the file once it shows, unless the member moved it from the viewer meanwhile. */
export function useFocusOnShow(body: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = body.current;
    if (
      element &&
      document.activeElement === element.closest('[role="dialog"]')
    )
      element.focus({ preventScroll: true });
  }, [body]);
}

/**
 * The tools over the file, floating at the bottom of its ground, as Slack's zoom control: zoom,
 * Find and Copy text, where they apply.
 */
export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div
      role="toolbar"
      aria-label={t("viewer.tools")}
      className="-translate-x-1/2 absolute bottom-4 left-1/2 z-10 flex items-center gap-2 rounded-xl border border-line-strong bg-card p-1 shadow-lg"
    >
      {children}
    </div>
  );
}

export function ToolbarDivider() {
  return <span aria-hidden="true" className="h-5 w-px bg-line" />;
}

/** Zoom out, the zoom as a percentage (which fits the file again), zoom in, each with its key. */
export function ZoomControl({
  percent,
  onZoom,
}: {
  percent: number;
  onZoom: (to: "in" | "out" | "reset") => void;
}) {
  return (
    <>
      <IconButton
        label={t("viewer.zoomOut")}
        toolbar
        onClick={() => onZoom("out")}
      >
        <MinusIcon />
      </IconButton>
      <button
        type="button"
        title={t("viewer.zoomReset")}
        onClick={() => onZoom("reset")}
        className="control h-8 min-w-16 rounded-lg px-3 text-center font-semibold text-fg-2 text-ui tabular-nums hover:bg-hover hover:text-fg"
      >
        {t("viewer.percent", { percent: Math.round(percent * 100) })}
      </button>
      <IconButton
        label={t("viewer.zoomIn")}
        toolbar
        onClick={() => onZoom("in")}
      >
        <PlusIcon />
      </IconButton>
    </>
  );
}

/** Opens Find, in the toolbar. */
export function FindButton({ onOpen }: { onOpen: () => void }) {
  return (
    <IconButton label={t("viewer.findKey")} toolbar onClick={onOpen}>
      <SearchIcon />
    </IconButton>
  );
}

/** Find's state: the query, and which match is current. */
export type Find = { query: string; current: number };

/**
 * Find in a preview: opened by Ctrl+F (⌘F), whose key `onKey` takes, or by its button; closed by
 * Escape before the viewer, or by its Close, with its marks.
 */
export function useFind(onEscape: PreviewProps["onEscape"]) {
  const [find, setFind] = useState<Find | null>(null);
  const open = () => setFind((was) => was ?? { query: "", current: 0 });
  const close = () => {
    setFind(null);
    clearFindMarks();
  };
  onEscape.current = () => {
    if (find === null) return false;
    close();
    return true;
  };
  const onKey = (event: KeyboardEvent) => {
    if (!platformKey(event, "f")) return false;
    open();
    return true;
  };
  return { find, setFind, open, close, onKey };
}

/**
 * Find in the file (Ctrl+F, ⌘F): the query, which match of how many, Previous and Next (Shift+Enter
 * and Enter), and Close (Escape, which closes Find before the viewer).
 */
export function FindBar({
  find,
  count,
  onChange,
  onClose,
}: {
  find: Find;
  count: number;
  onChange: (find: Find) => void;
  onClose: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.select(), []);
  const go = (forward: boolean) => {
    if (count > 0)
      onChange({
        ...find,
        current: (find.current + (forward ? 1 : count - 1)) % count,
      });
  };
  return (
    <search className="order-first me-4 my-2 flex max-w-[calc(100%-32px)] flex-none items-center gap-2 self-end rounded-xl border border-line-strong bg-card p-1 ps-3 has-[input:focus]:focus-ring">
      <span className="text-fg-3">
        <SearchIcon />
      </span>
      <input
        ref={field}
        value={find.query}
        aria-label={t("viewer.findLabel")}
        placeholder={t("viewer.findLabel")}
        onChange={(event) =>
          onChange({ query: event.target.value, current: 0 })
        }
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          go(!event.shiftKey);
        }}
        className="h-8 w-44 min-w-0 bg-transparent outline-none placeholder:text-fg-3"
      />
      <span
        role="status"
        className="min-w-16 flex-none text-end text-fg-2 text-small tabular-nums"
      >
        {find.query === ""
          ? ""
          : count === 0
            ? t("viewer.findNone")
            : t("viewer.findCount", { current: find.current + 1, count })}
      </span>
      <IconButton
        label={t("viewer.findPrevious")}
        aria-disabled={count === 0}
        onClick={() => go(false)}
      >
        <ChevronUpIcon />
      </IconButton>
      <IconButton
        label={t("viewer.findNext")}
        aria-disabled={count === 0}
        onClick={() => go(true)}
      >
        <ChevronDownIcon />
      </IconButton>
      <IconButton label={t("viewer.findClose")} onClick={onClose}>
        <CloseIcon />
      </IconButton>
    </search>
  );
}

/** Show what the viewer is doing even before its spinner starts. */
export function LoadingFile() {
  return (
    <p
      role="status"
      className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-fg-2 text-ui"
    >
      <Spinner />
      {t("viewer.loading")}
    </p>
  );
}

/** A state in the body: what happened in plain words, and the ways out (crimson only for a problem). */
export function StateMessage({
  title,
  text,
  problem = false,
  icon,
  children,
}: {
  title: string;
  text?: string;
  problem?: boolean;
  icon?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="grid h-full place-content-center-safe justify-items-center gap-1 overflow-y-auto bg-card p-6 text-center">
      {icon && <div className="mb-2">{icon}</div>}
      <p
        role={problem ? "alert" : "status"}
        className={`title max-w-md ${problem ? "text-error-fg" : ""}`}
      >
        {title}
      </p>
      {text && (
        <p className="max-w-md select-text text-fg-2 text-prose">{text}</p>
      )}
      {children && (
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          {children}
        </div>
      )}
    </div>
  );
}

/** Marks DOM ranges as the CSS custom highlight `name`, or clears it. */
export function markRanges(name: string, ranges: Range[]): void {
  if (ranges.length === 0) CSS.highlights.delete(name);
  else CSS.highlights.set(name, new Highlight(...ranges));
}

/** Clears Find's marks. */
export function clearFindMarks(): void {
  markRanges("viewer-find", []);
  markRanges("viewer-find-current", []);
}

/** The most matches Find marks and counts. */
const MAX_MATCHES = 5000;

/**
 * The ranges of each occurrence of `query` (any case) in the text under `root`, across its text
 * nodes in document order.
 */
export function findRanges(root: Node, query: string): Range[] {
  if (query === "") return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
    starts.push(text.length);
    text += (node as Text).data;
  }
  let index = 0;
  const locate = (offset: number) => {
    while ((starts[index + 1] ?? Number.POSITIVE_INFINITY) <= offset) index++;
    return {
      node: nodes[index] as Text,
      offset: offset - (starts[index] ?? 0),
    };
  };
  return matchOffsets(text, query).map((at) => {
    const start = locate(at);
    const end = locate(at + query.length - 1);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset + 1);
    return range;
  });
}

/**
 * Where `query` occurs in `text` in any case, as offsets into `text` itself, at most
 * `MAX_MATCHES`: each character is compared lower-cased unless that changes its length (`İ` becomes
 * two), so the offsets never move past such a character.
 */
export function matchOffsets(text: string, query: string): number[] {
  if (query === "") return [];
  const haystack = fold(text);
  const needle = fold(query);
  const found: number[] = [];
  for (
    let at = haystack.indexOf(needle);
    at !== -1 && found.length < MAX_MATCHES;
    at = haystack.indexOf(needle, at + needle.length)
  )
    found.push(at);
  return found;
}

function fold(text: string): string {
  let folded = "";
  for (const char of text) {
    const lower = char.toLowerCase();
    folded += lower.length === char.length ? lower : char;
  }
  return folded;
}
