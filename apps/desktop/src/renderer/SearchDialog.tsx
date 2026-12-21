import * as Dialog from "@radix-ui/react-dialog";
import {
  type Agent,
  type ClientParams,
  type ClientResult,
  MAX_QUERY_LENGTH,
  MAX_TITLE_MATCHES,
  type MessageMatch,
  type Thread,
} from "@yourterms/protocol";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { AgentLabel, Avatar } from "./Avatar.tsx";
import { type ListedAgent, timeOf } from "./agents.ts";
import {
  type Found,
  type SearchMessages,
  TYPING_PAUSE,
  useMessageSearch,
} from "./chat/Find.tsx";
import type { OnHeader } from "./chat/Threads.tsx";
import { keepFocusedInView, useHandOnFocus } from "./focus.ts";
import { SearchIcon, Spinner, ThreadIcon } from "./icons.tsx";
import { ListRow, listRowFrame, rowFill } from "./ListRow.tsx";
import { dialogOverlay, searchField, secondaryButton } from "./look.ts";
import type { Sender } from "./Message.tsx";
import { type MessageKey, t } from "./messages.ts";
import { memberName, type Profile, useProfile } from "./profile.ts";
import {
  matchesAll,
  matchRanges,
  messageWords,
  searchWords,
  titleResults,
} from "./search.ts";
import { previewOf } from "./sidebar/AgentRow.tsx";
import { useStable } from "./useStable.ts";

/** How many messages a page of results holds. */
const PAGE = 20;

/** A page of `thread/search`, or the catalogue key of why it did not come. */
export type SearchThreads = (
  params: ClientParams<"thread/search">,
) => Promise<ClientResult<"thread/search"> | MessageKey>;

export type SearchDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Every agent with its chat, in the list's order: listed, then hidden, then archived; null until
   * the host has listed them.
   */
  agents: ListedAgent[] | null;
  onSearch: SearchMessages;
  onSearchThreads: SearchThreads;
  /** Calls the listener with each thread's header as the host sends it; resolves the unsubscribe. */
  onHeader: OnHeader;
  /** Opens the agent's chat. */
  onOpenAgent: (agentId: string) => void;
  /** Opens the match in its thread, its `words` marked. */
  onOpenMatch: (match: MessageMatch, words: string[]) => void;
  /** Opens a thread whose title matched, in the pane beside its agent's chat. */
  onOpenThread: (thread: Thread) => void;
  /** Gives focus back once the dialog closed without opening anything. */
  onCancel: () => void;
  /** The messages deleted while the window ran, by item, whose matches go. */
  deleted: Record<string, true>;
  /** The threads deleted while the window ran: an open search asks again when they change. */
  gone: Record<string, true>;
  /** Rises with each Ready (`RunnerState.readies`): an open search asks again. */
  readies: number;
};

// Search across agents: Ctrl+K (⌘K on macOS), or Search in the sidebar, opens one searchable
// dialog above the current view, as Grok Bot's palette does. With no query it lists the agents; as
// the member types it lists the agents whose name has every word, found in the window, then, once a
// word has 2 characters, the threads whose title has them (the Threads tab has no search of
// its own), found on the host (`thread/search`), newest first, 5 at a time with Show more threads,
// and the messages of every agent that have them (`message/search`), newest first, 20 at a time
// with Show more messages. A thread shows its title with the words marked, its agent and when it
// was last active, and opens beside its agent's chat; a title that changes while the results show
// (renamed, made by the host, or cleared with its message) shows as it is now, a thread whose title
// no longer has the words, or that is deleted, leaves them, and one whose title now has them joins
// (`titleResults`); each Ready asks again, for what changed while the host was away. A message
// shows its agent, You when the member wrote it, when, and the words around the match with them
// marked. The arrow keys move the selection through the results and
// Enter or a click opens one; an agent opens its chat, a message its thread at the message. A
// result opens once the dialog has closed and let go of focus; Escape closes it and gives focus
// back to where it was.
export function SearchDialog(props: SearchDialogProps) {
  const after = useRef<(() => void) | null>(null);
  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-40`} />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const open = after.current;
            after.current = null;
            if (open === null) props.onCancel();
            else open();
          }}
          className="fixed top-[max(40px,12vh)] left-1/2 z-50 flex max-h-[min(76vh,100vh-48px)] w-[min(640px,calc(100vw-32px))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-line-strong bg-card text-fg shadow-xl"
        >
          <Dialog.Title className="sr-only">{t("search.open")}</Dialog.Title>
          <Results
            {...props}
            onOpened={(open) => {
              after.current = open;
              props.onOpenChange(false);
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type Option =
  | { kind: "agent"; id: string; row: ListedAgent }
  | { kind: "thread"; id: string; thread: Thread; agent: Agent }
  | { kind: "message"; id: string; match: MessageMatch; agent: Agent };

// The dialog's field and results, mounted while it is open, so each opening starts empty.
function Results({
  agents,
  deleted,
  gone,
  readies,
  onSearch,
  onSearchThreads,
  onHeader,
  onOpenAgent,
  onOpenMatch,
  onOpenThread,
  onOpened,
}: SearchDialogProps & { onOpened: (open: () => void) => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const paging = useRef<HTMLDivElement>(null);
  const list = useId();
  // The messages and the threads, once typing pauses.
  const {
    found: messages,
    status: messageStatus,
    more,
    retitle,
  } = useMessageSearch({ query, limit: PAGE, gone, readies, onSearch });
  const titles = useThreadSearch(query, readies, onSearchThreads);
  const status = messageStatus ?? titles.status;
  // Each header the host sends, to the results that show its thread or whose words it now has.
  const heard = useStable((thread: Thread) => {
    retitle(thread);
    titles.take(thread);
  });
  useEffect(() => onHeader(heard), [onHeader, heard]);

  const found = optionsOf(
    list,
    agents ?? [],
    query,
    messages,
    (titles.found?.threads ?? []).filter(({ id }) => !gone[id]),
    deleted,
  );
  const profile = useProfile();
  const options = [...found.agents, ...found.threads, ...found.messages];
  const current = options[Math.min(active, options.length - 1)];

  function choose(option: Option) {
    const words = messages?.words ?? [];
    onOpened(() => {
      if (option.kind === "agent") onOpenAgent(option.row.agent.id);
      else if (option.kind === "thread") onOpenThread(option.thread);
      else onOpenMatch(option.match, words);
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const count = options.length;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step !== undefined && count > 0) {
      event.preventDefault();
      setActive((index) => (Math.min(index, count - 1) + step + count) % count);
    } else if (event.key === "Enter" && current) {
      event.preventDefault();
      choose(current);
    }
  }

  // Each cursor has its own button, so a new page hands focus to its first
  // result. Find the old group length in the new list as both can grow.
  const focusPage = useStable(
    (group: "threads" | "messages", shown: number) => {
      if (found[group].length > shown) {
        const start =
          found.agents.length +
          (group === "messages" ? found.threads.length : 0);
        // The field's active descendant must already be right when it takes focus.
        flushSync(() => setActive(start + shown));
      }
      return field.current;
    },
  );

  // A page or error can push the other button below the window while it has focus.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only scroll as pages and their status change
  useLayoutEffect(
    () => keepFocusedInView(paging.current),
    [messages, titles.found, status],
  );

  // Scroll the highlight only while the buttons do not have focus.
  const activeId = current?.id;
  useEffect(() => {
    if (activeId && !paging.current?.contains(document.activeElement))
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const row = (item: Option) => (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the keys reach an option through the field (aria-activedescendant)
    <div
      key={item.id}
      id={item.id}
      role="option"
      tabIndex={-1}
      aria-selected={item === current}
      // The field keeps focus; a primary click, released on the option, opens it.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => choose(item)}
      onMouseMove={() => setActive(options.indexOf(item))}
      aria-label={labelOf(item, profile)}
      className={
        item.kind === "message"
          ? `rounded-row p-2 ${rowFill(item === current)}`
          : `grid items-center ${listRowFrame(item === current)}`
      }
    >
      <OptionContent
        option={item}
        words={messages?.words ?? []}
        profile={profile}
      />
    </div>
  );

  return (
    <>
      <div className="relative mx-3 mt-3 flex-none">
        <span className="pointer-events-none absolute inset-y-0 start-3 grid place-items-center text-fg-2">
          <SearchIcon />
        </span>
        <input
          ref={field}
          role="combobox"
          aria-label={t("search.field")}
          aria-expanded={true}
          aria-controls={list}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          placeholder={t("search.field")}
          maxLength={MAX_QUERY_LENGTH}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className={searchField}
        />
      </div>
      <div className="min-h-0 overflow-y-auto p-2">
        <div id={list} role="listbox" aria-label={t("search.field")}>
          {found.agents.length > 0 && (
            <Group label={t("search.agents")}>{found.agents.map(row)}</Group>
          )}
          {found.threads.length > 0 && (
            <Group label={t("search.threads")}>{found.threads.map(row)}</Group>
          )}
          {found.messages.length > 0 && (
            <Group label={t("search.messages")}>
              {found.messages.map(row)}
            </Group>
          )}
        </div>
        <div ref={paging}>
          <div className="flex flex-wrap gap-2 px-2 empty:hidden">
            {titles.found?.next != null && (
              <ShowMore
                key={`threads-${titles.found.next}`}
                label={t("threads.more")}
                pending={titles.status === "searching"}
                onMore={titles.more}
                onGone={() => focusPage("threads", found.threads.length)}
              />
            )}
            {messages?.next != null && (
              <ShowMore
                key={`messages-${messages.next}`}
                label={t("search.more")}
                pending={messageStatus === "searching"}
                onMore={more}
                onGone={() => focusPage("messages", found.messages.length)}
              />
            )}
          </div>
          <p
            role="status"
            className="flex items-center gap-2 p-2 text-fg-2 text-ui empty:hidden"
          >
            <Status
              status={status}
              searchingTitles={messageStatus === null}
              listed={agents !== null}
              searched={messages !== null}
              agents={found.agents.length + found.threads.length}
              messages={found.messages.length}
            />
          </p>
        </div>
      </div>
    </>
  );
}

function ShowMore({
  label,
  pending,
  onMore,
  onGone,
}: {
  label: string;
  pending: boolean;
  onMore: () => void;
  onGone: () => HTMLInputElement | null;
}) {
  const focus = useHandOnFocus(onGone);
  return (
    <button
      {...focus}
      type="button"
      aria-disabled={pending}
      onClick={pending ? undefined : onMore}
      className={`${secondaryButton} mb-2`}
    >
      {label}
    </button>
  );
}

/**
 * The threads whose title holds the query's words (`thread/search`), asked as the messages are
 * (`useMessageSearch`): once typing pauses and a word has 2 characters, from the first page, and
 * again with each Ready, keeping what it shows meanwhile; a reply to an older query is dropped;
 * `more` adds the next page, and `take` a header the host sent (`titleResults`).
 */
function useThreadSearch(
  query: string,
  readies: number,
  onSearchThreads: SearchThreads,
) {
  const [found, setFound] = useState<{
    query: string;
    threads: Thread[];
    next: string | null;
  } | null>(null);
  const [status, setStatus] = useState<"searching" | MessageKey | null>(null);
  // Each search takes a number; a reply to an older one is dropped.
  const asked = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: searches again with each Ready (`readies`), keeping what it shows meanwhile
  useEffect(() => {
    const ask = ++asked.current;
    setFound((shown) => (shown?.query === query ? shown : null));
    setStatus(null);
    if (messageWords(query).length === 0) return setFound(null);
    setStatus("searching");
    const timer = setTimeout(async () => {
      const page = await onSearchThreads({ query, limit: MAX_TITLE_MATCHES });
      if (ask !== asked.current) return;
      if (typeof page === "string") return setStatus(page);
      setFound({ query, threads: page.threads, next: page.next });
      setStatus(null);
    }, TYPING_PAUSE);
    return () => clearTimeout(timer);
  }, [query, readies, onSearchThreads]);

  async function more(): Promise<void> {
    if (found?.next == null) return;
    const ask = asked.current;
    setStatus("searching");
    const page = await onSearchThreads({
      query: found.query,
      limit: MAX_TITLE_MATCHES,
      before: found.next,
    });
    if (ask !== asked.current) return;
    if (typeof page === "string") return setStatus(page);
    // Joined to the threads as they are now, which a header may have changed meanwhile.
    setFound(
      (shown) =>
        shown && {
          ...shown,
          threads: [...shown.threads, ...page.threads],
          next: page.next,
        },
    );
    setStatus(null);
  }

  function take(thread: Thread) {
    setFound((shown) => {
      if (shown === null) return null;
      const threads = titleResults(
        shown.threads,
        shown.next,
        thread,
        messageWords(shown.query),
      );
      return threads === shown.threads ? shown : { ...shown, threads };
    });
  }

  return { found, status, more, take };
}

/**
 * The results as options, in order: the agents whose name has every word of the query (all of them
 * for none), then the threads whose title has them, then the messages found.
 */
function optionsOf(
  list: string,
  agents: ListedAgent[],
  query: string,
  messages: Found | null,
  threads: Thread[],
  deleted: Record<string, true>,
): { agents: Option[]; threads: Option[]; messages: Option[] } {
  const words = searchWords(query);
  const byId = new Map(agents.map((row) => [row.agent.id, row.agent]));
  return {
    agents: agents
      .filter(
        ({ agent }) => words.length === 0 || matchesAll(agent.name, words),
      )
      .map((row) => ({ kind: "agent", id: `${list}-a-${row.agent.id}`, row })),
    threads: threads.flatMap((thread): Option[] => {
      const agent = byId.get(thread.agentId);
      return agent
        ? [{ kind: "thread", id: `${list}-t-${thread.id}`, thread, agent }]
        : [];
    }),
    messages: (messages?.matches ?? []).flatMap((match): Option[] => {
      const agent = byId.get(match.agentId);
      return agent && !deleted[match.itemId]
        ? [
            {
              kind: "message",
              id: `${list}-m-${match.itemId}`,
              match,
              agent,
            },
          ]
        : [];
    }),
  };
}

/** Where a message is: its agent's chat, or a thread of it by its title. */
function whereOf(match: MessageMatch, agent: Agent): string {
  return match.thread === null
    ? agent.name
    : t("search.inThread", { agent: agent.name, title: match.thread });
}

/** Who wrote a message: the member by their profile's name, or the agent. */
function senderOf(match: MessageMatch, agent: Agent, profile: Profile): Sender {
  return match.author === "member"
    ? { name: profile.name, color: profile.color, kind: "person" }
    : { name: agent.name, color: agent.color, kind: "agent" };
}

/** An option's accessible name; a message's names its sender, where it is, when, and its words. */
function labelOf(option: Option, profile: Profile): string {
  if (option.kind === "agent") return option.row.agent.name;
  if (option.kind === "thread")
    return t("search.threadLabel", {
      title: option.thread.title,
      agent: option.agent.name,
      time: timeOf(option.thread.lastActivityAt, Date.now()),
    });
  const { match, agent } = option;
  const sender = match.author === "member" ? memberName(profile) : agent.name;
  return t("search.matchLabel", {
    sender,
    where: whereOf(match, agent),
    time: timeOf(match.at, Date.now()),
    excerpt: match.excerpt,
  });
}

// An option's content, on the shared list row: an agent with its avatar, name and its chat's last
// message; or a message drawn as its message is (as Slack's message results): where it is on
// top, its agent's chat or the thread by its title, and when; under it the sender's own avatar
// and name, the member's for the member's messages, and the excerpt with the words found marked.
function OptionContent({
  option,
  words,
  profile,
}: {
  option: Option;
  words: string[];
  profile: Profile;
}) {
  if (option.kind === "agent") {
    const { agent, chat } = option.row;
    return (
      <ListRow
        avatar={<Avatar name={agent.name} color={agent.color} kind="agent" />}
        name={agent.name}
        preview={previewOf(chat)}
        unread={false}
      />
    );
  }
  if (option.kind === "thread") {
    const { agent, thread } = option;
    return (
      <span className="flex min-w-0 items-center gap-2">
        <span className="grid size-6 flex-none place-items-center rounded-md bg-surface-2 text-fg-2">
          <ThreadIcon />
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate">
            <Marked text={thread.title} words={words} />
          </span>
          <span className="truncate font-normal text-fg-2 text-small">
            {agent.name}
          </span>
        </span>
        <span className="flex-none self-start font-normal text-fg-3 text-small tabular-nums">
          {timeOf(thread.lastActivityAt, Date.now())}
        </span>
      </span>
    );
  }
  const { agent, match } = option;
  const sender = senderOf(match, agent, profile);
  return (
    <span className="grid gap-1">
      <span className="flex min-w-0 items-center gap-2 text-fg-2 text-small [&>svg]:size-3">
        {match.thread === null ? (
          <Avatar
            name={agent.name}
            color={agent.color}
            kind="agent"
            size="xs"
          />
        ) : (
          <ThreadIcon />
        )}
        <span className="min-w-0 truncate">{whereOf(match, agent)}</span>
        <span className="ms-auto flex-none ps-1 text-fg-3 tabular-nums">
          {timeOf(match.at, Date.now())}
        </span>
      </span>
      <ListRow
        avatar={
          <Avatar name={sender.name} color={sender.color} kind={sender.kind} />
        }
        name={match.author === "member" ? memberName(profile) : agent.name}
        marks={sender.kind === "agent" && <AgentLabel />}
        preview=""
        unread={false}
        text={<Marked text={match.excerpt} words={words} />}
      />
    </span>
  );
}

/** What the results say below them: searching, why it failed, or that nothing matched. */
function Status({
  status,
  searchingTitles,
  listed,
  searched,
  agents,
  messages,
}: {
  status: "searching" | "short" | MessageKey | null;
  searchingTitles: boolean;
  /** The host has listed the agents, without which neither they nor messages show. */
  listed: boolean;
  searched: boolean;
  agents: number;
  messages: number;
}) {
  if (!listed)
    return (
      <>
        <Spinner />
        {t("agent.loading")}
      </>
    );
  if (status === "searching")
    return (
      <>
        <Spinner />
        {t("find.searching")}
      </>
    );
  if (status === "short") return t("search.short");
  if (status !== null)
    return `${t(searchingTitles ? "search.threadsFailed" : "search.failed")} ${t(status)}`;
  if (!searched || messages > 0) return null;
  return t(agents === 0 ? "search.none" : "search.noMessages");
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of a listbox's options, which a fieldset cannot hold
    <div role="group" aria-labelledby={id} className="grid grid-cols-1 pb-2">
      <div
        id={id}
        role="presentation"
        className="flex h-7 items-center px-2 font-semibold text-fg-2 text-small"
      >
        {label}
      </div>
      {children}
    </div>
  );
}

/** A text with the words a search found marked. */
function Marked({ text, words }: { text: string; words: string[] }) {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const [start, stop] of matchRanges(text, words)) {
    parts.push(text.slice(end, start));
    parts.push(
      <mark key={start} className="rounded-sm bg-find text-fg">
        {text.slice(start, stop)}
      </mark>,
    );
    end = stop;
  }
  parts.push(text.slice(end));
  return parts;
}
