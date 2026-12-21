import {
  createContext,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { CustomItemComponentProps, VirtualizerHandle } from "virtua";

// The transcript mounts only the rows near its view (virtua's `Virtualizer` in ChatPane.tsx). These
// keep mounted, wherever they are, the rows the member is using: a selection's rows and all between
// them, so a drag that scrolls keeps what it selected and copies it whole; a row holding keyboard
// focus or an open dialog; `target`, the row of a search match, whose words are marked once it is
// there; and the newest row, whose real size places the view's end (`useTail`).
// The keyboard moves across the edge of the mounted rows (`useRowKeys`).

/**
 * React focus events reach the row even from menus outside the transcript. Dialogs keep their
 * own row because deleting a message can remove its dialog's focused button without a blur.
 */
export function RowItem({
  style,
  index,
  children,
  ref,
}: CustomItemComponentProps) {
  const memory = useContext(RowMemory);
  return (
    <div
      ref={ref}
      style={style}
      data-index={index}
      onFocusCapture={({ target }) =>
        memory?.onFocusChange(target.closest('[role="dialog"]') ? null : index)
      }
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          memory?.onFocusChange(null);
      }}
    >
      <RowIndex.Provider value={index}>{children}</RowIndex.Provider>
    </div>
  );
}

/** The transcript's row keys, in order, and each key's place. */
export type Rows = {
  keys: readonly string[];
  index: ReadonlyMap<string, number>;
};

/**
 * The row keys of `head` (the rows before the turns), `turns` and, with `pending`, the message on
 * its way, made again only when the turns' IDs at either end, their count or the rest change, so a
 * keystroke or a streamed word does not walk every turn.
 */
export function useRows(
  head: readonly string[],
  turns: readonly { id: string }[],
  pending: boolean,
): Rows {
  const made = useRef<{ shape: string; rows: Rows } | null>(null);
  const shape = [
    head.join(" "),
    turns.length,
    turns[0]?.id,
    turns.at(-1)?.id,
    pending,
  ].join("/");
  if (made.current?.shape !== shape) {
    const keys = [
      ...head,
      ...turns.map(({ id }) => id),
      ...(pending ? ["pending"] : []),
    ];
    made.current = {
      shape,
      rows: { keys, index: new Map(keys.map((key, at) => [key, at])) },
    };
  }
  return made.current.rows;
}

/**
 * The indexes of the rows to keep mounted, in the transcript `scroller`, with the row whose key is
 * `target`. A selection's end outside the transcript stands for the transcript's end on its side,
 * so a selection that runs out of it, or across all of it, keeps every row it covers.
 */
export function useKeptRows(
  scroller: RefObject<HTMLElement | null>,
  { keys, index }: Rows,
  target: string | undefined,
) {
  const [selected, setSelected] = useState<[string, string] | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [dialogs, setDialogs] = useState(() => new Map<string, string>());
  const rows = useRef(keys);
  rows.current = keys;
  const [memory] = useState(() => ({
    choices: new Map<string, unknown>(),
    onFocusChange(row: number | null) {
      setFocused(row === null ? null : (rows.current[row] ?? null));
    },
    onDialogChange(id: string, row: number | null) {
      const key = row === null ? null : rows.current[row];
      setDialogs((open) => {
        const next = new Map(open);
        if (key) next.set(id, key);
        else next.delete(id);
        return next;
      });
    },
  }));

  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const keyOf = (node: Node | null): string | null => {
      const at = node instanceof Element ? node : (node?.parentElement ?? null);
      const row = at?.closest<HTMLElement>("[data-index]");
      if (!row || !element.contains(row)) return null;
      return rows.current[Number(row.dataset.index)] ?? null;
    };
    // One end of a selection, as a row: an end before the transcript stands for its first row and
    // one after it for its last, whatever node and offset express it; an end between rows, or in
    // a row's own element, for the row on the selection's side.
    const endOf = (node: Node, offset: number, start: boolean) => {
      const whole = document.createRange();
      whole.selectNodeContents(element);
      const side = whole.comparePoint(node, offset);
      const edge = side < 0 || (side === 0 && start) ? 0 : -1;
      const at =
        side === 0
          ? (node.childNodes[start ? offset : offset - 1] ?? node)
          : null;
      return keyOf(at) ?? rows.current.at(edge) ?? null;
    };
    const onSelection = () => {
      const selection = getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      const spans = range?.intersectsNode(element) ?? false;
      const first =
        range && spans && endOf(range.startContainer, range.startOffset, true);
      const last =
        range && spans && endOf(range.endContainer, range.endOffset, false);
      setSelected((now) =>
        !first || !last
          ? null
          : now?.[0] === first && now[1] === last
            ? now
            : [first, last],
      );
    };
    document.addEventListener("selectionchange", onSelection);
    return () => {
      document.removeEventListener("selectionchange", onSelection);
    };
  }, [scroller]);

  const kept: number[] = [];
  const at = (key: string | null | undefined) =>
    key ? (index.get(key) ?? -1) : -1;
  if (selected) {
    const from = Math.min(at(selected[0]), at(selected[1]));
    const to = Math.max(at(selected[0]), at(selected[1]));
    if (from !== -1) for (let row = from; row <= to; row++) kept.push(row);
  }
  for (const key of [focused, target, ...dialogs.values()])
    if (at(key) !== -1) kept.push(at(key));
  kept.push(keys.length - 1);
  return { kept, memory };
}

// The focusable parts of a row, in order, as Tab reaches them; the messages ↑ and ↓ move between.
const focusable =
  'a[href], button:not([disabled]), input, textarea, select, [tabindex]:not([tabindex="-1"])';
const message = "[data-row][tabindex]";

/**
 * Keys that move across the edge of the mounted rows, as in Slack's transcript, which virtualizes
 * too: on a focused message, ↑ and ↓ move focus to the message before or after it, in the
 * transcript's order; Tab from the last control of the last mounted row, and Shift+Tab from the
 * first of the first, go on to the next row rather than leaving the transcript. A row not mounted
 * yet is scrolled to by the list (`list`) and focused once it mounts; one with nothing to focus,
 * as a reply that only worked, is passed over.
 */
export function useRowKeys(
  scroller: RefObject<HTMLElement | null>,
  list: RefObject<VirtualizerHandle | null>,
  count: number,
) {
  return (event: KeyboardEvent<HTMLElement>) => {
    const element = scroller.current;
    const target = event.target as HTMLElement;
    const item = target.closest<HTMLElement>("[data-index]");
    const move = moveOf(event, target);
    if (!element || !item || move === null) return;
    const down = move === "down";
    const arrow = event.key !== "Tab";
    if (arrow) event.preventDefault();
    if (
      arrow
        ? nextInRow(item, target, down)
        : !atEdge(element, item, target, down)
    )
      return;
    const to = Number(item.dataset.index) + (down ? 1 : -1);
    if (to < 0 || to >= count) return;
    event.preventDefault();
    focusRow(element, list.current, to, down, arrow, count);
  };
}

/** Where a key moves focus: ↑ and ↓ on a message, Tab and Shift+Tab anywhere in a row. */
function moveOf(
  event: KeyboardEvent<HTMLElement>,
  target: HTMLElement,
): "up" | "down" | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key === "Tab") return event.shiftKey ? "up" : "down";
  if (!target.matches(message)) return null;
  if (event.key === "ArrowUp") return "up";
  return event.key === "ArrowDown" ? "down" : null;
}

/** Focuses the message after or before `target` in its own row; false when there is none. */
function nextInRow(item: HTMLElement, target: HTMLElement, down: boolean) {
  const mine = [...item.querySelectorAll<HTMLElement>(message)];
  const next = mine[mine.indexOf(target) + (down ? 1 : -1)];
  if (next) show(next);
  return next !== undefined;
}

function show(element: HTMLElement) {
  element.focus({ preventScroll: true });
  element.scrollIntoView({ block: "nearest" });
}

/** The focusable parts of `item` that show, in order. */
function controlsOf(item: HTMLElement): HTMLElement[] {
  return [...item.querySelectorAll<HTMLElement>(focusable)].filter(
    (control) => control.getClientRects().length > 0,
  );
}

/**
 * Whether Tab leaves the mounted rows: from the last control of the last row, or with Shift from
 * the first control of the first.
 */
function atEdge(
  element: HTMLElement,
  item: HTMLElement,
  target: HTMLElement,
  down: boolean,
): boolean {
  // The row after it is not mounted, though a row kept mounted further on may be.
  const next = Number(item.dataset.index) + (down ? 1 : -1);
  if (element.querySelector(`[data-index="${next}"]`)) return false;
  const controls = controlsOf(item);
  const end = down ? controls.at(-1) : controls[0];
  return end === undefined || end === target;
}

/**
 * Focuses the row at `index` once it mounts: for ↑ and ↓ (`arrow`) its first message going down or
 * its last going up, for Tab its first control going down or its last going up; a row with none
 * passes on to the next, mounting each in turn, so none is skipped.
 */
function focusRow(
  element: HTMLElement,
  list: VirtualizerHandle | null,
  index: number,
  down: boolean,
  arrow: boolean,
  count: number,
) {
  list?.scrollToIndex(index, { align: "nearest" });
  let frames = 0;
  const look = () => {
    const item = element.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!item) {
      if (frames++ < 30) requestAnimationFrame(look);
      return;
    }
    const to = entryOf(item, down, arrow);
    const next = index + (down ? 1 : -1);
    if (to) show(to);
    else if (next >= 0 && next < count)
      focusRow(element, list, next, down, arrow, count);
  };
  look();
}

/** Where focus enters a row: a message for ↑ and ↓, else a control, the first going down. */
function entryOf(
  item: HTMLElement,
  down: boolean,
  arrow: boolean,
): HTMLElement | undefined {
  const entries = arrow
    ? [...item.querySelectorAll<HTMLElement>(message)]
    : controlsOf(item);
  return down ? entries[0] : entries.at(-1);
}

/**
 * The open conversation tracks focus, open dialogs and the member's choices in rows that scroll away
 * (a turn's opened work lines, a long message's whole text). At most `ROW_MEMORY` choices, oldest out first.
 */
export const RowMemory = createContext<{
  choices: Map<string, unknown>;
  onFocusChange: (row: number | null) => void;
  onDialogChange: (id: string, row: number | null) => void;
} | null>(null);
const ROW_MEMORY = 100;
const RowIndex = createContext<number | null>(null);

/**
 * Keep the row from Radix's open autofocus through its close autofocus, even when the window
 * loses focus. Undo inside Show changes closes first, so each dialog holds the row for itself.
 */
export function useRowDialog() {
  const memory = useContext(RowMemory);
  const row = useContext(RowIndex);
  const id = useId();
  return (open: boolean) => memory?.onDialogChange(id, open ? row : null);
}

/** `useState` whose value outlives its row's unmount, under `key` in the conversation's memory. */
export function useRowState<T>(
  key: string,
  initial: T,
): [T, (next: (was: T) => T) => void] {
  const memory = useContext(RowMemory)?.choices;
  const [value, setValue] = useState<T>(() =>
    memory?.has(key) ? (memory.get(key) as T) : initial,
  );
  const set = useCallback(
    (next: (was: T) => T) =>
      setValue((was) => {
        const now = next(was);
        if (memory) {
          memory.delete(key);
          memory.set(key, now);
          for (const old of memory.keys()) {
            if (memory.size <= ROW_MEMORY) break;
            memory.delete(old);
          }
        }
        return now;
      }),
    [key, memory],
  );
  return [value, set];
}
