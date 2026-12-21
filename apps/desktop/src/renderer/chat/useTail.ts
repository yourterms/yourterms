import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import type { VirtualizerHandle } from "virtua";
import { clearHover } from "../Message.tsx";
import type { Rows } from "./virtualRows.tsx";

/** How near the end a scroll down attaches the view again: two lines. */
const ATTACHES = 40;

/** Whether the member asks for reduced motion, kept current by the browser. */
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

// Where the reader was in each chat and thread, kept while the window lives, so a chat or a pane
// that closes and opens again comes back to it.
const places = new Map<
  string | null,
  { key: string; offset: number; attached: boolean }
>();

// The conversations a send made outside their own composer went to (Forward message…, Share
// file…, Forward again, a returned follow-up's Send, a thread's reply also sent to the chat), which
// go to their end as a send does: at once when they show, else as they open, in place of the
// reader's last place there. `landers` are the shown conversations' (`onLanding`).
const landings = new Set<string>();
const landers = new Set<() => void>();

/** A send made outside the conversation `threadId`'s composer: it goes to its end. */
export function landAtEnd(threadId: string): void {
  landings.add(threadId);
  for (const lander of [...landers]) lander();
}

/**
 * Calls `land` whenever a send made elsewhere goes to the shown conversation `threadId`
 * (`landAtEnd`), for as long as it shows; one that comes while it opens is its open's.
 */
export function onLanding(threadId: string, land: () => void): () => void {
  const lander = () => {
    if (landings.delete(threadId)) land();
  };
  landers.add(lander);
  return () => landers.delete(lander);
}

// Where the transcript's view goes: the view is attached to the chat's end (`attached`) while the
// member is there, by default, after a send and after Jump to newest message, and then follows the
// reply as it is revealed (`follow`), gliding while it streams. Any scroll up that this hook did not
// make, by the wheel, a key, the scroll bar or a touch, detaches it (while new text moves the view,
// the first turn of the wheel up only stops it, `holdWheel`), and nothing moves after that until the
// member scrolls down to the end again or presses Jump to newest message. While a mouse button is
// held in the transcript, as when selecting text, following waits, and goes on as it is let go.
// A send, an empty Send or Start a thread goes to the end once, where the agent's reply begins with
// its placeholder, its status where its first words will then appear. No room is kept for it
// but the placeholder's own line. A turn or message that comes without a send from this window goes
// to the end in the same way while the view is attached. A chat shorter
// than the view that a send or a running reply opens holds its rows at the top (`aligned`), so the
// reply grows down into the view below them.
// A turn that ends while its placeholder shows, without a word, keeps the placeholder's space at the
// chat's end (`foot`, `room` high) as far as it shows, so nothing on screen moves then.
//
// The rows are virtualized (`list`, virtua's handle, whose rows `rows` names, a turn's row by the
// turn's ID, starting `startMargin` into the scroller), so a place is kept by row: a row's top at a
// height in the view. The list holds an estimate for a row until it has measured it, so a place is
// written by the row's own element once it is mounted (the newest row stays mounted), and written
// again as the rows brought into view are measured or change size, however long rendering them
// takes, until the member moves the view, or something else does: a scroll this hook did not make
// (a screen reader's, the browser's for focus) or focus moving into the transcript. A view the
// place cannot reach, as one made taller at the chat's end, holds the row where it then shows.
// virtua keeps the reader's place as rows above them are measured by scrolling by as much; it also
// counts the newest row's growth, a streaming reply, while Load earlier settles (it keeps the
// distance from the list's end then) and while the member scrolls down with that row across the
// view's top, until 150 ms pass without a scroll: that growth is taken back out of its scrolls
// (`held`).
// `scroller` is the scrolling element and `content` the element inside it that grows; `loaded` is
// false while the chat's turns load; `working` while the status row shows; `fresh` names the newest
// row while nothing in it can be read yet, a send on its way or a turn or message just come.
export function useTail({
  scroller,
  content,
  list,
  rows: { keys, index },
  startMargin,
  chatId,
  loaded,
  working,
  fresh,
}: {
  scroller: RefObject<HTMLElement | null>;
  content: RefObject<HTMLElement | null>;
  list: RefObject<VirtualizerHandle | null>;
  rows: Rows;
  startMargin: number;
  chatId: string | null;
  loaded: boolean;
  working: boolean;
  fresh: string | null;
}) {
  const foot = useRef<HTMLDivElement>(null);
  const [jumpVisible, setJumpVisible] = useState(false);
  // Whether the view follows the chat's end, whether a glide to it is on its way, and whether the
  // wheel is held for a stop now (`holdWheel`).
  const attached = useRef(true);
  const gliding = useRef(false);
  const holdWheel = useRef(() => {});
  // What virtua's scrolls are judged by: when the view last scrolled and which way, when the last
  // 150 ms without a scroll ended, when earlier rows were last put before the others, and the
  // newest row's height when last seen.
  const moves = useRef<Moves>({
    at: Number.NEGATIVE_INFINITY,
    down: false,
    quiet: Number.NEGATIVE_INFINITY,
    top: 0,
    shift: Number.NEGATIVE_INFINITY,
    newest: { key: "", height: 0 },
  });
  // The place being written, until the member moves the view or another place is written.
  const settle = useRef<Place | null>(null);
  // Where this hook, or virtua for it, last left the view, so a scroll it did not make is told apart.
  const wrote = useRef(0);
  // When the member last pressed a key in the transcript, whose ↑ and ↓ scroll the list.
  const keyed = useRef(Number.NEGATIVE_INFINITY);
  // A scroll to the end asked for, made once its rows have rendered: whether it may glide, whether
  // it places a send's turn, and whether focus goes to the transcript.
  const [toEnd, setToEnd] = useState({
    asked: 0,
    smooth: false,
    place: false,
    focus: false,
  });
  const [aligned, setAligned] = useState<string | null | undefined>();
  const [kept, setKept] = useState({ chatId, height: 0 });
  // The room carries over too as a new conversation gets its ID.
  if (kept.chatId === null && chatId !== null && kept.height > 0)
    setKept({ chatId, height: kept.height });
  const rows = useRef(keys);
  // Earlier rows put before the first, as Load earlier does: virtua keeps the distance from the
  // list's end for a while. Noted as the rows render, before virtua scrolls for them.
  if (keys.length > rows.current.length && keys.at(-1) === rows.current.at(-1))
    moves.current.shift = performance.now();
  rows.current = keys;
  const rowIndex = useRef(index);
  rowIndex.current = index;
  const shown = useRef({ chatId, fresh, working });
  const placed = useRef(fresh);
  // A send made elsewhere landed here (`landAtEnd`): its turn, coming next, goes to the end as a
  // send's does, wherever the view is by then, as rows measured after the landing may have moved it.
  const landed = useRef(false);

  const tail: Tail = {
    attached,
    gliding,
    holdWheel,
    moves,
    settle,
    wrote,
    keyed,
    landed,
    shown,
    rows,
    rowIndex,
    foot,
    content,
    list,
    startMargin,
    setJumpVisible,
    setKept,
    setAligned,
  };
  const view = viewMoves(tail);
  const {
    rowOf,
    newest,
    measure,
    newestGrowth,
    counted,
    write,
    settleAt,
    release,
    detach,
    follow,
    glides,
    goToEnd,
  } = view;

  // Opening a chat restores where the reader was in it, or shows its newest content, once its
  // turns are there: a position restored on the loading placeholder would be clamped to the top.
  const opened = useRef<string | null | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: restores the place as the conversation or its loading changes; what it calls is made each render and reads refs
  useLayoutEffect(() => {
    placed.current = shown.current.fresh;
    // A new conversation that has just got its ID, as a thread does with its first message, is
    // made anew in the same place: at its end, as its send put it, before it shows.
    const was = opened.current;
    opened.current = chatId;
    const named = was === null && chatId !== null;
    setAligned((aligned) => (named && aligned === null ? chatId : undefined));
    // The place being written was the conversation shown before, whose rows' keys may recur here.
    settle.current = null;
    const element = scroller.current;
    if (!element || !loaded) return;
    const place = places.get(chatId);
    // A send made elsewhere to this conversation lands at its end, over the reader's last place.
    const landing = chatId !== null && landings.delete(chatId);
    if (landing) land();
    if (named || landing) goToEnd(element, true);
    // A reader who left it detached comes back to their place; one attached, to the end.
    else if (place && !place.attached && rowIndex.current.has(place.key))
      settleAt(element, place.key, -place.offset);
    // A reader whose row is no longer loaded sees the newest; with a reply running, as a send.
    else goToEnd(element, shown.current.working);
    measure(element);
  }, [chatId, loaded, scroller, list]);
  shown.current = { chatId, fresh, working };

  // A turn or message that comes without a send, while the view is attached, is shown as a send
  // is.
  // biome-ignore lint/correctness/useExhaustiveDependencies: places only as a new row comes (`fresh`); `place` is made each render
  useLayoutEffect(() => {
    if (fresh === null || fresh === placed.current) return;
    placed.current = fresh;
    const land = landed.current;
    landed.current = false;
    if (attached.current || land) place();
  }, [fresh]);

  // What the placeholder took, as the turn ends as far as it shows, so the content's end stays where
  // it was on screen; what is below the view goes.
  useLayoutEffect(() => {
    const element = scroller.current;
    const end = foot.current;
    if (!working && element && end) {
      const shows = element.scrollTop + element.clientHeight - end.offsetTop;
      setKept((was) => ({
        chatId,
        height:
          was.chatId === chatId ? Math.max(0, Math.min(was.height, shows)) : 0,
      }));
    }
  }, [working, chatId, scroller]);

  // The scroll to the end, once the rows it needs have rendered. It glides within three views of
  // the end, and goes at once from further; either way the view is then attached there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls once per request (`toEnd`); what it calls is made each render and reads refs
  useLayoutEffect(() => {
    const element = scroller.current;
    if (toEnd.asked === 0 || !element) return;
    clearHover();
    if (toEnd.focus) element.focus();
    const row = newest(element);
    const target = row
      ? row.bottom + (foot.current?.offsetHeight ?? 0) - element.clientHeight
      : element.scrollHeight;
    const smooth =
      toEnd.smooth &&
      target - element.scrollTop <= 3 * element.clientHeight &&
      !reducedMotion.matches;
    goToEnd(element, toEnd.place, smooth);
  }, [toEnd, scroller]);

  // Sizes are measured rather than inferred from the data, so this also covers text painted a frame
  // later and rows measured as they mount. An attached view follows the end as the content or the
  // view changes size, as a reply is revealed or the window or a pane is resized; a detached one
  // moves nothing, and content that grows below it stays below.
  // biome-ignore lint/correctness/useExhaustiveDependencies: listens once per scroller; what it keeps reads refs, so the first render's serves (`viewMoves`)
  useLayoutEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (!element || !inner) return;
    measure(element);
    const observer = new ResizeObserver(() => {
      if (attached.current) follow(element, glides());
      // A place being settled is written again as measuring moves its row.
      else write(element);
      // Growth virtua does not count is taken as seen at once.
      if (!counted(element)) newestGrowth(element);
      measure(element);
    });
    observer.observe(inner);
    observer.observe(element);
    const unlisten = listen(element, inner, tail, view);
    return () => {
      observer.disconnect();
      unlisten();
    };
  }, [scroller, content]);

  // In a chat shorter than the view the content keeps the view's height as its rows change, so
  // the rows and the room are watched too: what the view shows is measured again, and a place
  // settling is written again. The rows' box is the list's own element, which each conversation
  // has anew, also one that gets its ID, so it is watched again then.
  // biome-ignore lint/correctness/useExhaustiveDependencies: watches the rows' box anew for each conversation (`chatId`); what it calls reads refs, so the first render's serves (`viewMoves`)
  useLayoutEffect(() => {
    const element = scroller.current;
    const end = foot.current;
    if (!element || !content.current || !end) return;
    const rowsObserver = new ResizeObserver(() => {
      if (attached.current) follow(element, glides());
      else write(element);
      measure(element);
    });
    const rowsBox = end.previousElementSibling;
    rowsObserver.observe(end);
    if (rowsBox) rowsObserver.observe(rowsBox);
    return () => rowsObserver.disconnect();
  }, [scroller, content, chatId]);

  function onScroll() {
    const element = scroller.current;
    // The placeholder's scrolling says nothing about the reader.
    if (!element || !loaded) return;
    // A scroll this hook did not make, as a screen reader's, lets go of the place it held; one the
    // browser made as the content's end came above where the hook left the view does not.
    const place = settle.current;
    const end = element.scrollHeight - element.clientHeight;
    if (
      place &&
      Math.abs(element.scrollTop - wrote.current) > 1 &&
      !(element.scrollTop < wrote.current && element.scrollTop >= end - 1)
    )
      release();
    attachOrDetach(element, end);
    const was = moves.current;
    const now = performance.now();
    if (element.scrollTop !== was.top) was.down = element.scrollTop > was.top;
    if (now - was.at >= 150) was.quiet = was.at + 150;
    was.top = element.scrollTop;
    was.at = now;
    newestGrowth(element);
    // Jump to newest message comes and goes in the frame the view scrolls.
    flushSync(() => measure(element));
    const top = topRow(element);
    if (top) places.set(chatId, { ...top, attached: attached.current });
  }

  // A scroll up this hook did not make detaches the view, by whatever means the member made it; a
  // scroll down to within two lines of the end (`end`, the most the view scrolls) attaches it
  // again, as the end moves on while a reply streams (LibreChat's and use-stick-to-bottom's looser
  // attach). A scroll up that leaves the view at the end is the browser's, bringing it up to a
  // nearer end as the view grows, and changes neither. Nor do the hook's own scrolls, as a glide's
  // last step landing after a turn of the wheel up, told apart by where they left the view.
  function attachOrDetach(element: HTMLElement, end: number) {
    const top = element.scrollTop;
    const mine = Math.abs(top - wrote.current) < 0.5;
    const down = top > moves.current.top;
    if (!mine && down && top >= end - ATTACHES) attached.current = true;
    else if (top < wrote.current - 1 && top < end - 1) detach();
  }

  // The row at the view's top, and how far the view's top is into it: by the row's element, or by
  // the list's estimate, as `write` places it, when the scroll went past the rows rendered so far.
  function topRow(
    element: HTMLElement,
  ): { key: string; offset: number } | null {
    const handle = list.current;
    const index = handle?.findItemIndex(element.scrollTop);
    const key = index === undefined ? undefined : rows.current[index];
    if (!handle || index === undefined || key === undefined) return null;
    const top =
      rowOf(element, index)?.top ?? startMargin + handle.getItemOffset(index);
    return { key, offset: element.scrollTop - top };
  }

  /**
   * Brings `at`, a search match's words or its element, to the middle of the view, by its row,
   * which is kept mounted while it shows.
   */
  function show(at: Range | Element) {
    const element = scroller.current;
    const node = at instanceof Range ? at.startContainer : at;
    const row = (
      node instanceof Element ? node : node.parentElement
    )?.closest<HTMLElement>("[data-index]");
    const key = row ? rows.current[Number(row.dataset.index)] : undefined;
    if (!element || !row || key === undefined) return;
    clearHover();
    const box = at.getBoundingClientRect();
    settleAt(
      element,
      key,
      (element.clientHeight - box.height) / 2 -
        (box.top - row.getBoundingClientRect().top),
    );
  }

  /**
   * A send made elsewhere (`landAtEnd`): goes to the end as a send does, and again as its turn
   * comes, once its rows are measured.
   */
  function land() {
    landed.current = true;
    place();
  }

  /** A send: goes to the end once the rows rendered with it are there, the placeholder too. */
  function place() {
    setToEnd(({ asked }) => ({
      asked: asked + 1,
      smooth: false,
      place: true,
      focus: false,
    }));
  }

  /**
   * Jump to newest message: goes to the end once; `smooth` while the latest turns already show, and
   * from the keyboard (`focus`) with focus on the transcript, so Page Down goes on from there. The
   * view is attached there and follows what streams on.
   */
  function jumpToLatest(smooth: boolean, focus: boolean) {
    setToEnd(({ asked }) => ({
      asked: asked + 1,
      smooth,
      place: false,
      focus,
    }));
  }

  return {
    foot,
    room: !working && kept.chatId === chatId ? kept.height : 0,
    /** The rows held at the top of a short chat, not at its foot. */
    aligned: aligned === chatId,
    jumpVisible,
    onScroll,
    show,
    place,
    land,
    jumpToLatest,
  };
}

/** What `useTail` holds across renders, and the transcript's elements and setters it moves by. */
type Tail = {
  attached: RefObject<boolean>;
  gliding: RefObject<boolean>;
  holdWheel: RefObject<() => void>;
  moves: RefObject<Moves>;
  settle: RefObject<Place | null>;
  wrote: RefObject<number>;
  keyed: RefObject<number>;
  landed: RefObject<boolean>;
  shown: RefObject<{
    chatId: string | null;
    fresh: string | null;
    working: boolean;
  }>;
  rows: RefObject<readonly string[]>;
  rowIndex: RefObject<ReadonlyMap<string, number>>;
  foot: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLElement | null>;
  list: RefObject<VirtualizerHandle | null>;
  startMargin: number;
  setJumpVisible: (visible: boolean) => void;
  setKept: Dispatch<SetStateAction<{ chatId: string | null; height: number }>>;
  setAligned: (aligned: string | null) => void;
};

/**
 * How `useTail` reads the view and moves it, made on each render as the hook's own functions were,
 * so a listener added once keeps those of the render that added it.
 */
function viewMoves(tail: Tail) {
  const {
    attached,
    gliding,
    holdWheel,
    moves,
    settle,
    wrote,
    landed,
    shown,
    rows,
    rowIndex,
    foot,
    content,
    list,
    startMargin,
    setJumpVisible,
    setKept,
    setAligned,
  } = tail;

  // A row's element and where it starts and ends in the scroller's content.
  function rowOf(element: HTMLElement, index: number) {
    const row = element.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!row) return null;
    const top = contentTop(element, row);
    return { row, top, bottom: top + row.offsetHeight };
  }
  const newest = (element: HTMLElement) =>
    rowOf(element, rows.current.length - 1);

  function measure(element: HTMLElement) {
    const bottom = element.scrollTop + element.clientHeight;
    // The newest row reaches below the view, the room under it aside; never while attached, as the
    // view is on its way there.
    const last = newest(element);
    const below = (last?.bottom ?? element.scrollHeight) - bottom;
    setJumpVisible(!attached.current && below > 0.5);
    holdWheel.current();
    if (shown.current.working) {
      const height = placeholderSpace(content.current);
      setKept((was) =>
        was.chatId === shown.current.chatId && was.height === height
          ? was
          : { chatId: shown.current.chatId, height },
      );
    }
  }

  // The newest row's height now, taking it as seen: how much it grew since it was last seen.
  function newestGrowth(element: HTMLElement): number {
    const key = rows.current.at(-1) ?? "";
    const height = newest(element)?.row.offsetHeight ?? 0;
    const was = moves.current.newest;
    moves.current.newest = { key, height };
    return was.key === key ? height - was.height : 0;
  }

  // Whether virtua counts the newest row's growth in its scrolls now: while earlier rows put before
  // the others settle, and while the member scrolls down with that row across the view's top and
  // ending in it; until 150 ms pass without a scroll, as virtua's own reckoning goes.
  function counted(element: HTMLElement): boolean {
    const was = moves.current;
    if (performance.now() - was.at >= 150) return false;
    if (was.quiet <= was.shift) return true;
    const last = newest(element);
    return (
      was.down &&
      last !== null &&
      last.top < element.scrollTop &&
      last.bottom < element.scrollTop + element.clientHeight
    );
  }

  // Scrolls the view to `top`, noting where it went.
  function scrollTo(element: HTMLElement, top: number) {
    element.scrollTop = top;
    wrote.current = element.scrollTop;
  }

  // Where the place being settled puts the view's top, and its row's element once it is mounted:
  // by that element, else by the list's estimate.
  function target(element: HTMLElement, place: Place) {
    const index = rowIndex.current.get(place.key);
    if (index === undefined) return null;
    const row = rowOf(element, index);
    const top =
      (row?.top ?? startMargin + (list.current?.getItemOffset(index) ?? 0)) -
      place.at;
    return { top, row };
  }

  // Writes the place being settled, which brings its row into view to be measured. A place the
  // view has shown that is now out of reach, as at the end of a view made taller, holds the row
  // where it shows; one not shown yet, as a match near the chat's start whose rows above are still
  // being measured, keeps asking for where it was put.
  function write(element: HTMLElement) {
    const place = settle.current;
    const to = place ? target(element, place) : null;
    if (!place || !to) return;
    if (Math.abs(to.top - element.scrollTop) >= 0.5) scrollTo(element, to.top);
    else wrote.current = element.scrollTop;
    const off = Math.abs(to.top - element.scrollTop) > 1;
    if (!off) place.reached = true;
    else if (to.row && place.reached) place.at = to.row.top - element.scrollTop;
  }

  // Holds row `key`'s top `at` that height in the view, detached from the end.
  function settleAt(element: HTMLElement, key: string, at: number) {
    attached.current = false;
    settle.current = { key, at, reached: false };
    wrote.current = element.scrollTop;
    write(element);
  }

  // The member, or something other than this hook, moved the view: the place it held is let go.
  function release() {
    settle.current = null;
    landed.current = false;
  }

  // The member scrolled up: the view no longer follows the end.
  function detach() {
    attached.current = false;
    release();
  }

  // Keeps the content's end at the view's foot while attached: at once, or when `smooth` gliding
  // a quarter of the way each frame, at least a pixel, the first step at once, on to where the end
  // then is, as a reply revealed word by word grows; all the way in one step once the member asks
  // for reduced motion. Waits while a mouse button is held in the transcript.
  function follow(element: HTMLElement, smooth: boolean) {
    // The browser clamps the view to a nearer end, as when a placeholder measures shorter than
    // its estimate. Remember the clamp now. If the reply grows before the scroll event arrives,
    // the old position would make that scroll look like the reader moved up.
    wrote.current = Math.min(
      wrote.current,
      element.scrollHeight - element.clientHeight,
    );
    // A glide on its way goes on to where the end now is.
    if (
      !attached.current ||
      element.dataset.selecting !== undefined ||
      gliding.current
    )
      return;
    settle.current = null;
    if (!smooth) {
      scrollTo(element, element.scrollHeight);
      return;
    }
    gliding.current = true;
    const step = () => {
      const left =
        element.scrollHeight - element.clientHeight - element.scrollTop;
      if (
        !attached.current ||
        element.dataset.selecting !== undefined ||
        left < 0.5
      ) {
        gliding.current = false;
        return;
      }
      scrollTo(
        element,
        element.scrollTop +
          (reducedMotion.matches ? left : Math.max(1, left / 4)),
      );
      requestAnimationFrame(step);
    };
    step();
  }

  // Whether following glides: while a reply streams, without reduced motion.
  const glides = () => shown.current.working && !reducedMotion.matches;

  // Goes to the end and attaches the view there, gliding when `smooth`. For a send (`place`), a
  // chat shorter than the view holds its rows at the top instead, where the reply has the view
  // below them.
  function goToEnd(element: HTMLElement, place = false, smooth = false) {
    attached.current = true;
    const row = newest(element);
    const room = foot.current?.offsetHeight ?? 0;
    const rowsTop = row?.row.parentElement
      ? contentTop(element, row.row.parentElement)
      : 0;
    if (
      place &&
      row &&
      startMargin + row.bottom - rowsTop + room <= element.clientHeight
    ) {
      setAligned(shown.current.chatId);
      settle.current = null;
      scrollTo(element, 0);
      return;
    }
    follow(element, smooth);
  }

  return {
    rowOf,
    newest,
    measure,
    newestGrowth,
    counted,
    scrollTo,
    write,
    settleAt,
    release,
    detach,
    follow,
    glides,
    goToEnd,
  };
}

/**
 * The member's keys, wheel, pointer and touch on the transcript (`element`, whose content is
 * `inner`), and virtua's scrolls held back by the newest row's growth; resolves what removes them.
 */
function listen(
  element: HTMLElement,
  inner: HTMLElement,
  { keyed, attached, holdWheel, shown, wrote }: Tail,
  {
    release,
    detach,
    scrollTo,
    follow,
    glides,
    newestGrowth,
    counted,
  }: ReturnType<typeof viewMoves>,
) {
  // The member moving the view ends a place being settled, as focus moving into the transcript
  // does, which the browser scrolls to (as Find gives it back to a message as it closes).
  // End attaches the view as it goes to the end, outside a field where it moves the caret: how
  // far that scroll goes, through rows virtua measures and places on the way, says nothing here.
  const key = (event: KeyboardEvent) => {
    keyed.current = performance.now();
    release();
    const target = event.target as HTMLElement;
    if (
      event.key === "End" &&
      !target.isContentEditable &&
      !target.matches("input, textarea")
    ) {
      attached.current = true;
      // At the end already, End scrolls nothing that would reconsider the wheel.
      holdWheel.current();
    }
  };
  const events = ["touchstart", "pointerdown", "focusin"] as const;
  for (const type of events)
    element.addEventListener(type, release, { passive: true });
  element.addEventListener("keydown", key);
  // A turn of the wheel up detaches at once, before its scroll. The listener is passive, so the
  // browser scrolls without waiting for this hook.
  const wheel = (event: WheelEvent) =>
    event.deltaY < 0 ? detach() : release();
  element.addEventListener("wheel", wheel, { passive: true });
  // While the view is attached and the agent writes its reply's words (its placeholder does not
  // show), a turn of the wheel up only stops the view: that turn and the rest of its gesture,
  // turns made less than 200 ms apart by their input's own times (a flick is several clicks of
  // about 120 px), are not scrolled, so the text being read stays where it is; the next turn
  // scrolls as usual. Scrolled, a flick carried the text being read out of view. While the
  // placeholder says the agent is working, or no reply runs, the wheel scrolls as usual. Only
  // for a stop does the wheel wait for this hook: the listener that cancels it, ahead of the
  // passive one, is there only while a stop can come or its gesture goes on.
  const writing = () =>
    shown.current.working &&
    inner.querySelector("[data-reply-placeholder]") === null;
  let stopped = Number.NEGATIVE_INFINITY;
  // Set while a stopped gesture goes on: 200 ms after its last turn the gesture has ended and
  // the listener is reconsidered, since nothing else may change by then.
  let gesture: ReturnType<typeof setTimeout> | undefined;
  const stop = (event: WheelEvent) => {
    if (event.deltaY >= 0) return;
    const following = attached.current && writing();
    if (!following && event.timeStamp - stopped >= 200) return;
    event.preventDefault();
    stopped = event.timeStamp;
    clearTimeout(gesture);
    gesture = setTimeout(() => {
      gesture = undefined;
      holdWheel.current();
    }, 200);
    if (!following) return;
    // A pixel up, so a stopped view is never at the end, and the member's next scroll down or
    // End is one this hook tells from its own; virtua takes it as scrolled up too: after a glide
    // down it counts the reply's growth in its scrolls until it sees the scroll end, which a
    // held turn never shows.
    scrollTo(element, element.scrollTop - 1);
    detach();
  };
  holdWheel.current = () => {
    if ((attached.current && writing()) || gesture !== undefined)
      element.addEventListener("wheel", stop, {
        capture: true,
        passive: false,
      });
    else element.removeEventListener("wheel", stop, { capture: true });
  };
  // Following waits while a mouse button is held in the transcript (`data-selecting`), and goes
  // on as it is let go, also when nothing grows after.
  const selection = new MutationObserver(() => {
    if (attached.current) follow(element, glides());
  });
  selection.observe(element, { attributeFilter: ["data-selecting"] });
  // What shows can change without a size changing, as the reply's first words taking its
  // placeholder's line: the wheel is reconsidered as elements come and go, and nothing moves.
  const shows = new MutationObserver(() => holdWheel.current());
  shows.observe(inner, { childList: true, subtree: true });

  // virtua's own scrolls, less the newest row's growth where virtua counted it (`counted`). A
  // scroll to a row the keyboard asked for goes as asked.
  const held = (top: number) => {
    const growth = newestGrowth(element);
    if (performance.now() - keyed.current < 1000 || !counted(element))
      return top;
    return top - growth;
  };
  const holding = (method: "scrollBy" | "scrollTo"): typeof element.scrollTo =>
    function (this: HTMLElement, ...args: unknown[]) {
      const options = args[0] as ScrollToOptions | undefined;
      if (typeof options !== "object" || options.top === undefined)
        return Reflect.apply(Element.prototype[method], this, args);
      const asked =
        method === "scrollBy" ? element.scrollTop + options.top : options.top;
      const top = held(asked);
      if (Math.abs(top - asked) < 0.5)
        Reflect.apply(Element.prototype[method], this, args);
      else element.scrollTop = top;
      wrote.current = element.scrollTop;
    } as typeof element.scrollTo;
  element.scrollBy = holding("scrollBy");
  element.scrollTo = holding("scrollTo");
  return () => {
    for (const type of events) element.removeEventListener(type, release);
    element.removeEventListener("keydown", key);
    element.removeEventListener("wheel", wheel);
    element.removeEventListener("wheel", stop, { capture: true });
    selection.disconnect();
    shows.disconnect();
    clearTimeout(gesture);
    holdWheel.current = () => {};
    // The element's own methods again.
    Reflect.deleteProperty(element, "scrollBy");
    Reflect.deleteProperty(element, "scrollTo");
  };
}

/**
 * What would go from the content were the reply's placeholder in it to go: the agent's message
 * when the placeholder is all it holds, else the placeholder and the gap before it.
 */
function placeholderSpace(content: HTMLElement | null): number {
  const placeholder = content?.querySelector<HTMLElement>(
    "[data-reply-placeholder]",
  );
  const body = placeholder?.parentElement;
  if (!placeholder || !body) return 0;
  if (body.childElementCount === 1) {
    // The message goes with the space under it to its row's end.
    const message = placeholder.closest("[aria-busy]");
    const row = placeholder.closest("[data-index]");
    return message && row
      ? row.getBoundingClientRect().bottom - message.getBoundingClientRect().top
      : 0;
  }
  return (
    placeholder.offsetHeight + Number.parseFloat(getComputedStyle(body).rowGap)
  );
}

/** Where `element` starts in `scroller`'s content. */
function contentTop(scroller: HTMLElement, element: Element): number {
  return (
    element.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top +
    scroller.scrollTop
  );
}

/**
 * A place `useTail` holds: row `key`'s top `at` that height in the view; `reached` once the view
 * has shown it.
 */
type Place = { key: string; at: number; reached: boolean };

/** What `useTail` judges virtua's scrolls by (`moves`). */
type Moves = {
  at: number;
  down: boolean;
  quiet: number;
  top: number;
  shift: number;
  newest: { key: string; height: number };
};
