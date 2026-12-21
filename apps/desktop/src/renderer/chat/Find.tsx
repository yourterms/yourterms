import {
  type ClientParams,
  type ClientResult,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_TOTAL,
  type MessageMatch,
  type Thread,
} from "@yourterms/protocol";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { IconButton } from "../IconButton.tsx";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  SearchIcon,
} from "../icons.tsx";
import { type MessageKey, t } from "../messages.ts";
import { isShortcut } from "../Shell.tsx";
import { messageWords, retitled, searchWords } from "../search.ts";
import { useStable } from "../useStable.ts";
import type { JumpTarget } from "./useJump.ts";

/** A page of `message/search`, or the catalogue key of why it did not come. */
export type SearchMessages = (
  params: ClientParams<"message/search">,
) => Promise<ClientResult<"message/search"> | MessageKey>;

/** The matches a search found so far, newest first, and the cursor for more. */
export type Found = {
  query: string;
  words: string[];
  matches: MessageMatch[];
  /** The first page's count. */
  total: number;
  next: string | null;
};

/** How many matches the chat's search asks for at a time. */
const PAGE = 50;
/** How long typing pauses before a search asks the host. */
export const TYPING_PAUSE = 150;

/**
 * The query-and-page state both searches share, the chat's and Search across agents: the host is
 * asked once typing pauses, from the first page, and a reply to an older query is dropped; `more`
 * adds the next page. It asks again when `gone` changes, so a search open while a thread is deleted
 * shows what is left, and with each Ready when given `readies`, keeping what it shows meanwhile;
 * `retitle` shows a thread's title as the host's header has it. Its status is searching, `short`
 * while no word has 2 characters, or why the host did not answer. Each control keeps its keys,
 * focus and how it shows the matches.
 */
export function useMessageSearch({
  query,
  agentId,
  limit,
  gone,
  readies,
  onSearch,
  onFound,
}: {
  /** What to search; one without a word of 2 characters asks nothing. */
  query: string;
  /** One agent's chat and threads; every agent's without. */
  agentId?: string;
  limit: number;
  /** The threads deleted while the window ran. */
  gone: Record<string, true>;
  /** Rises with each Ready (`RunnerState.readies`), when the search asks again. */
  readies?: number;
  onSearch: SearchMessages;
  /** The first page came. */
  onFound?: (found: Found) => void;
}) {
  const [found, setFound] = useState<Found | null>(null);
  const [status, setStatus] = useState<
    "searching" | "short" | MessageKey | null
  >(null);
  // Each search takes a number; a reply to an older one is dropped.
  const asked = useRef(0);
  const first = useStable((page: Found) => onFound?.(page));

  // biome-ignore lint/correctness/useExhaustiveDependencies: asks again as a thread is deleted (`gone`) and with each Ready (`readies`)
  useEffect(() => {
    const ask = ++asked.current;
    // Asked again for the same query, the matches stay until the answer replaces them.
    setFound((shown) => (shown?.query === query ? shown : null));
    const words = messageWords(query);
    if (words.length === 0) {
      setFound(null);
      setStatus(searchWords(query).length > 0 ? "short" : null);
      return;
    }
    setStatus("searching");
    const timer = setTimeout(async () => {
      const page = await onSearch({
        query,
        limit,
        ...(agentId !== undefined && { agentId }),
      });
      if (ask !== asked.current) return;
      if (typeof page === "string") return setStatus(page);
      const shown = {
        query,
        words,
        matches: page.matches,
        total: page.total ?? 0,
        next: page.next,
      };
      setFound(shown);
      setStatus(null);
      first(shown);
    }, TYPING_PAUSE);
    return () => clearTimeout(timer);
  }, [query, agentId, limit, onSearch, gone, readies, first]);

  /** The next page joined to the matches: resolves them all, or null when none came. */
  async function more(): Promise<Found | null> {
    if (found?.next == null) return null;
    const ask = asked.current;
    setStatus("searching");
    const page = await onSearch({
      query: found.query,
      limit,
      before: found.next,
      ...(agentId !== undefined && { agentId }),
    });
    if (ask !== asked.current) return null;
    if (typeof page === "string") {
      setStatus(page);
      return null;
    }
    // Joined to the matches as they are now, which a header may have retitled meanwhile.
    const joined = (shown: Found) => ({
      ...shown,
      matches: [...shown.matches, ...page.matches],
      next: page.next,
    });
    setFound((shown) => shown && joined(shown));
    setStatus(null);
    return joined(found);
  }

  /** The matches in `thread` with its title as the host's header has it. */
  function retitle(thread: Thread) {
    setFound((shown) => {
      if (shown === null) return null;
      const matches = retitled(shown.matches, thread);
      return matches === shown.matches ? shown : { ...shown, matches };
    });
  }

  return { found, status, more, retitle };
}

// The chat's search, as a browser's find
// and the reference's Find in file work: Ctrl+F (⌘F on macOS) or the header's button opens a bar
// under the header with the query, which match of how many is shown with Older match and Newer
// match beside it, and Close at the end. It searches the agent's chat and its threads on the host
// (`message/search`), newest match first, 50 at a time, and shows each with `onJump`, in its
// thread: one match shows at a time, in the chat or the thread pane. Editing the query drops the
// matches at once. Enter goes to the older match and Shift+Enter to the newer one; Escape anywhere
// in the bar closes it and gives focus back to where it was. Another agent starts with it closed.
export function useFind({
  agentId,
  gone,
  onSearch,
  onJump,
}: {
  agentId: string;
  /** Changes when a thread is deleted: an open search asks again, so it shows what is left. */
  gone: Record<string, true>;
  onSearch: SearchMessages;
  /** Shows a match, or with null takes the marks away. */
  onJump: (target: JumpTarget | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  // Where focus was when the bar opened, which it goes back to.
  const opener = useRef<Element | null>(null);
  // Searches while the bar is open, starting on the newest match.
  const { found, status, more } = useMessageSearch({
    query: open ? query : "",
    agentId,
    limit: PAGE,
    gone,
    onSearch,
    onFound: (first) => show(first.matches, 0, first.words),
  });

  function reset() {
    setOpen(false);
    setQuery("");
  }
  function close() {
    reset();
    onJump(null);
  }

  // Another agent's chat lets go of the marks itself (`useJump`).
  const [shownAgent, setShownAgent] = useState(agentId);
  if (agentId !== shownAgent) {
    setShownAgent(agentId);
    reset();
  }

  function show(matches: MessageMatch[], at: number, words: string[]) {
    const match = matches[at];
    setIndex(at);
    if (match) onJump({ ...match, words, wash: false });
  }

  function edit(text: string) {
    setQuery(text);
    onJump(null);
  }

  // Ctrl+F (⌘F) opens the bar, or takes focus back to it, with the query selected.
  useEffect(() => {
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (!isShortcut(event, "f")) return;
      event.preventDefault();
      begin();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function begin() {
    if (!agentId) return;
    if (!field.current?.contains(document.activeElement))
      opener.current = document.activeElement;
    setOpen(true);
    requestAnimationFrame(() => field.current?.select());
  }

  // Older match: the next one in the host's order, asking for the next page at the end of this one.
  async function older() {
    if (found === null) return;
    if (index + 1 < found.matches.length)
      return show(found.matches, index + 1, found.words);
    const shown = await more();
    if (shown) show(shown.matches, index + 1, shown.words);
  }

  return {
    open,
    /** Opens the bar, from the header's button. */
    show: begin,
    /** Closes the bar, as a jump from Search across agents does. */
    close,
    bar: {
      field,
      query,
      onQuery: edit,
      status: statusText(status, found, index),
      canOlder:
        found !== null &&
        (index + 1 < found.matches.length || found.next !== null),
      canNewer: found !== null && index > 0,
      onOlder: () => void older(),
      onNewer: () =>
        found && index > 0 && show(found.matches, index - 1, found.words),
      // Whether focus went back: where it was may be gone, or hidden behind the thread pane.
      onClose: () => {
        close();
        const back = opener.current;
        if (back instanceof HTMLElement) back.focus();
        return back !== null && document.activeElement === back;
      },
    },
  };
}

/** What the bar says beside the query: which match of how many, or what it is doing. */
function statusText(
  status: "searching" | "short" | MessageKey | null,
  found: Found | null,
  index: number,
): string | null {
  if (status === "searching") return t("find.searching");
  if (status === "short") return t("find.short");
  if (status !== null) return t(status);
  if (found === null) return null;
  if (found.total === 0) return t("find.none");
  return t(
    found.total < MAX_SEARCH_TOTAL ? "find.count" : "find.countAtLeast",
    { current: String(index + 1), total: String(found.total) },
  );
}

/** What the bar shows and does, from `useFind`. */
export type FindBarState = ReturnType<typeof useFind>["bar"];

type FindBarProps = FindBarState & {
  /** Where focus goes once the bar closes, when where it was is gone. */
  onClosed: () => void;
};

// The bar under the header while the chat's search is open: the chat's, or the thread pane's where
// the pane covers the chat.
export function FindBar({
  field,
  query,
  onQuery,
  status,
  canOlder,
  canNewer,
  onOlder,
  onNewer,
  onClose,
  onClosed,
}: FindBarProps) {
  function close() {
    if (!onClose()) onClosed();
  }
  function onFieldKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.key !== "Enter") return;
    event.preventDefault();
    if (event.shiftKey) onNewer();
    else onOlder();
  }
  return (
    <search
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      className="flex min-h-12 items-center gap-2 border-line border-b ps-4 pe-2"
    >
      <div className="relative min-w-0 max-w-[420px] flex-1">
        <span className="pointer-events-none absolute inset-y-0 start-2 grid place-items-center text-fg-2">
          <SearchIcon />
        </span>
        <input
          ref={field}
          type="search"
          aria-label={t("find.field")}
          placeholder={t("find.field")}
          // biome-ignore lint/a11y/noAutofocus: the bar opens to be typed in
          autoFocus
          maxLength={MAX_QUERY_LENGTH}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={onFieldKeyDown}
          className="h-8 w-full rounded-lg border border-line-strong bg-window ps-8 pe-2 text-body placeholder:text-fg-3 focus:focus-ring [&::-webkit-search-cancel-button]:hidden"
        />
      </div>
      <span
        role="status"
        className="min-w-0 truncate text-fg-2 text-small tabular-nums"
      >
        {status}
      </span>
      <IconButton
        label={t("find.older")}
        side="bottom"
        disabled={!canOlder}
        onClick={onOlder}
        className="disabled:pointer-events-none disabled:opacity-40"
      >
        <ChevronUpIcon />
      </IconButton>
      <IconButton
        label={t("find.newer")}
        side="bottom"
        disabled={!canNewer}
        onClick={onNewer}
        className="disabled:pointer-events-none disabled:opacity-40"
      >
        <ChevronDownIcon />
      </IconButton>
      <IconButton
        label={t("find.close")}
        side="bottom"
        onClick={close}
        className="ms-auto"
      >
        <CloseIcon />
      </IconButton>
    </search>
  );
}
