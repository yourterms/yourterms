import type { ClientParams, ClientResult, Turn } from "@yourterms/protocol";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { highlightOnArrival } from "../arrival.ts";
import type { MessageKey } from "../messages.ts";
import { domRanges, matchesAll } from "../search.ts";

/**
 * A message to show: its thread, turn and item, the words to mark, and whether its row washes on
 * arrival (`highlightOnArrival`): every jump but a step of the chat's search, whose marks already
 * show where it is.
 */
export type JumpTarget = {
  threadId: string;
  turnId: string;
  itemId: string;
  words: string[];
  wash: boolean;
};

/**
 * What the app asks the chat and the thread pane: show a match, in the one that shows its thread;
 * or with null, let go of the one shown. Either way the other lets go of its own, so one match
 * shows at a time.
 */
export type JumpRequest = { target: JumpTarget | null };

/** A page of turns apart from the chat's projection, or the catalogue key of why not. */
export type LoadTurns = (
  params: ClientParams<"thread/turns">,
) => Promise<ClientResult<"thread/turns"> | MessageKey>;

/**
 * The turns shown in place of the chat's latest ones while a match far back is open: the page that
 * ends with the match's turn, with the pages before it the member loaded.
 */
export type TurnWindow = {
  threadId: string;
  turns: Turn[];
  earlier: string | null;
  loadingEarlier: boolean;
  earlierError: MessageKey | null;
};

// Showing a search match in this transcript, the chat or the thread pane beside it, from the
// chat's search, Search across agents or an Activity row: a turn the transcript has not loaded comes as one page that ends with it
// (`thread/turns` with `through`), shown in place of the latest turns until the member goes
// back to them, so opening a match far back reads one page, not every page between. The match's
// words are marked in every message shown that has them all, its own more strongly, each time the
// transcript changes (a page lands, a reply streams, a long message's whole text loads); the match
// scrolls to the middle of the view once its words are there, through the tail's `place`, which
// stops following the tail. A newer target drops the work of the one before; a turn the host no
// longer has says so. Going back to the latest turns (Jump to latest, a send) lets go of the
// target, so its marks stop following the transcript, as closing the search does. Once there, the
// message's row washes in amber (`wash`), each time a jump asks again.
export function useJump({
  highlight,
  threadId,
  turns,
  content,
  place,
  onLoadTurns,
}: {
  /**
   * The name of this transcript's marks (`CSS.highlights`), and with `-current` of the match's
   * own: the chat and the pane beside it each have theirs, so neither takes the other's away.
   */
  highlight: string;
  /** The thread shown. */
  threadId: string | null;
  /** Its turns from the projection; null while it loads. */
  turns: Turn[] | null;
  content: RefObject<HTMLElement | null>;
  /** Brings a match into the middle of the view (`show` in `useTail`). */
  place: (at: Range | Element) => void;
  onLoadTurns: LoadTurns;
}) {
  const [target, setTarget] = useState<JumpTarget | null>(null);
  const [view, setView] = useState<TurnWindow | null>(null);
  const [status, setStatus] = useState<"loading" | MessageKey | null>(null);
  // Each target takes a number; a page for an older one is dropped.
  const asked = useRef(0);
  // The target whose page is on its way, so a re-render does not ask again.
  const loading = useRef<JumpTarget | null>(null);
  // The match to scroll to once the transcript shows its words, and the one to wash once there.
  const scrollTo = useRef<string | null>(null);
  const washing = useRef<string | null>(null);
  // The tail's `place`, current, so the marks' observer outlives a render.
  const placeAt = useRef(place);
  placeAt.current = place;

  // Another thread shown, other than the target's, lets go of the target and its page.
  const [shownThread, setShownThread] = useState(threadId);
  if (threadId !== shownThread) {
    setShownThread(threadId);
    setView(null);
    if (target !== null && target.threadId !== threadId) setTarget(null);
  }

  function to(next: JumpTarget | null) {
    asked.current++;
    loading.current = null;
    scrollTo.current = next?.itemId ?? null;
    washing.current = next?.wash ? next.itemId : null;
    setTarget(next);
    setStatus(null);
  }

  // The target's turn: in the projection, in the window, or a page that ends with it.
  useEffect(() => {
    if (target === null || turns === null) return;
    if (turns.some(({ id }) => id === target.turnId)) {
      setView(null);
      return;
    }
    if (view?.turns.some(({ id }) => id === target.turnId)) return;
    if (loading.current === target) return;
    loading.current = target;
    const ask = asked.current;
    setStatus("loading");
    // A page that failed is not asked for again until the next target.
    const { threadId } = target;
    void onLoadTurns({ threadId, through: target.turnId }).then((page) => {
      if (ask !== asked.current) return;
      if (typeof page === "string") {
        setStatus(page === "host.notFound" ? "jump.gone" : page);
        return;
      }
      setView({
        threadId,
        turns: page.turns,
        earlier: page.earlier,
        loadingEarlier: false,
        earlierError: null,
      });
      setStatus(null);
    });
  }, [target, turns, view, onLoadTurns]);

  // The marks, again whenever the transcript changes, and the scroll to the match. A transcript
  // takes away only marks it made, under its own name.
  const marking = useRef(false);
  useLayoutEffect(() => {
    const root = content.current;
    if (root === null || target === null) {
      if (marking.current) unmark(highlight);
      marking.current = false;
      return;
    }
    const update = () => {
      marking.current = true;
      const { at, element, partial } = mark(root, target, highlight);
      if (at === null || scrollTo.current !== target.itemId) return;
      // A long message shown as its preview keeps the scroll for its whole text.
      if (at instanceof Range || !partial) scrollTo.current = null;
      placeAt.current(at);
      if (element !== null && washing.current === target.itemId) {
        washing.current = null;
        highlightOnArrival(element.closest("[data-row]") ?? element);
      }
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [target, content, highlight]);
  useEffect(
    () => () => {
      if (marking.current) unmark(highlight);
    },
    [highlight],
  );

  // Load earlier messages above the window: the page before it.
  async function loadEarlier() {
    if (view?.earlier == null || view.loadingEarlier) return;
    const shown = view;
    const before = shown.earlier as string;
    setView({ ...shown, loadingEarlier: true, earlierError: null });
    const page = await onLoadTurns({ threadId: shown.threadId, before });
    setView((now) => {
      if (now?.threadId !== shown.threadId || now.earlier !== before)
        return now;
      return typeof page === "string"
        ? { ...now, loadingEarlier: false, earlierError: page }
        : {
            ...now,
            turns: [...page.turns, ...now.turns],
            earlier: page.earlier,
            loadingEarlier: false,
          };
    });
  }

  return {
    target,
    /** The turns shown in place of the latest ones, or null while those show. */
    view,
    /** The page of the match's turn is on its way, or why it did not come. */
    status,
    to,
    /** Back to the latest turns, as Jump to latest and a send go, letting go of the target. */
    leave() {
      setView(null);
      to(null);
    },
    loadEarlier: () => void loadEarlier(),
  };
}

/** Takes the search's marks named `name` away. */
function unmark(name: string): void {
  CSS.highlights.delete(name);
  CSS.highlights.delete(`${name}-current`);
}

/**
 * Marks the words of `target` in every message under `root` that has them all, the target's own
 * apart, and says where the target's are: its first marked word, or its message while its words do
 * not show (`partial`: it shows a long message's preview). It looks at the messages shown only, so
 * the work stays with the view.
 */
function mark(
  root: HTMLElement,
  target: JumpTarget,
  name: string,
): {
  at: Range | HTMLElement | null;
  element: HTMLElement | null;
  partial: boolean;
} {
  const others: Range[] = [];
  let mine: Range[] = [];
  let element: HTMLElement | null = null;
  for (const shown of root.querySelectorAll<HTMLElement>("[data-item]")) {
    // A target named by its turn alone, as a routine's run is, is that turn's first item.
    const own =
      shown.dataset.item === target.itemId ||
      (element === null &&
        target.itemId === target.turnId &&
        shown.closest<HTMLElement>("[data-turn]")?.dataset.turn ===
          target.turnId);
    const other =
      shown.dataset.unsearched === undefined &&
      matchesAll(shown.textContent ?? "", target.words);
    if (!own && !other) continue;
    const ranges = domRanges(shown, target.words);
    if (!own) others.push(...ranges);
    else {
      mine = ranges;
      element = shown;
    }
  }
  // A run that ended before any item of its own is found by its turn (a failure's footer).
  if (element === null && target.itemId === target.turnId)
    element = root.querySelector<HTMLElement>(`[data-turn="${target.turnId}"]`);
  CSS.highlights.set(name, new Highlight(...others));
  CSS.highlights.set(`${name}-current`, new Highlight(...mine));
  return {
    at: mine[0] ?? element,
    element,
    partial: element?.dataset.partial !== undefined,
  };
}
