import type { Agent } from "@yourterms/protocol";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Avatar } from "../Avatar.tsx";
import { Chip } from "../Chip.tsx";
import { IconButton } from "../IconButton.tsx";
import { CloseIcon } from "../icons.tsx";
import { t } from "../messages.ts";
import { matchesAll, searchWords } from "../search.ts";

/** Who a message can go to, as the To: field shows them: by ID, with a name and an avatar. */
type Recipient = Pick<Agent, "id" | "name" | "color">;

/** New message: the recipients it can go to, the one chosen, and its actions. */
export type NewMessage = {
  /** The agents a message can go to, in the list's order: every one not archived. */
  agents: Recipient[];
  /** The agent the message goes to, whose chat shows below; null once its chip is removed. */
  selected: Recipient | null;
  /** The member is choosing an agent in the list, which holds Send. */
  choosing: boolean;
  onChoosing: (choosing: boolean) => void;
  onChoose: (agentId: string) => void;
  /** Removes the chosen agent's chip. */
  onRemove: () => void;
  /** Closes New message; the chosen agent's chat stays. */
  onClose: () => void;
};

/** The agents the field lists at once, a page more each time Show more is chosen. */
export const MAX_LISTED = 50;

// New message, as Slack's: in the header's place, a row with New message and Close, and under it
// the To: field (`RecipientField`).
export function ToField({
  agents,
  selected,
  choosing,
  onChoosing,
  onChoose,
  onRemove,
  onClose,
}: NewMessage) {
  return (
    // One column that a long recipient's chip cannot widen: the chip is cut short instead.
    <div className="grid grid-cols-[minmax(0,1fr)]">
      <div className="flex h-12 items-center gap-2 ps-3 pe-3">
        <h1
          tabIndex={-1}
          className="flex-1 truncate ps-1 font-semibold text-h3"
        >
          {t("newMessage.open")}
        </h1>
        <IconButton label={t("newMessage.close")} onClick={onClose}>
          <CloseIcon />
        </IconButton>
      </div>
      <RecipientField
        agents={agents}
        selected={selected}
        choosing={choosing}
        onChoosing={onChoosing}
        onChoose={onChoose}
        onRemove={onRemove}
        onEscape={onClose}
        className="border-line border-t px-5"
      />
    </div>
  );
}

// The one recipient field, New message's To: and the forward dialog's (chat/Forward.tsx): the
// recipient as a chip, then a text input. Typing lists the agents whose name has every typed word
// (`matchesAll`, as search matches words), a page of `MAX_LISTED` at a time in a menu under the
// input, the page ending in Show more while more match, which lists the next page; the arrow keys
// move through it, keeping the active one in view, and Enter or a click chooses, which
// puts the agent's chip in the field; with one recipient allowed until group chats, choosing another
// replaces the chip. While the field holds typed text the choice is pending (`choosing`), also once
// focus left it, so whatever sends waits rather than going to the chip shown, and a match that is
// no agent's says No agents found; Escape clears the text, then `onEscape` acts (New message
// closes; in a dialog it closes the dialog). Backspace in the empty input selects the chip and a
// second removes it; ← and → move between the chip and the input. A group needs no other design:
// more chips in the same field.
export function RecipientField({
  agents,
  selected,
  choosing,
  onChoosing,
  onChoose,
  onRemove,
  onEscape,
  inputRef,
  disabled = false,
  className,
}: Pick<
  NewMessage,
  "agents" | "selected" | "choosing" | "onChoosing" | "onChoose" | "onRemove"
> & {
  /** Escape with nothing typed; absent, the key goes on, as to the dialog around the field. */
  onEscape?: () => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  /** Fixed, as while what was chosen is being sent to: the text and the chip stay as they are. */
  disabled?: boolean;
  /** The field's frame. */
  className: string;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [chipSelected, setChipSelected] = useState(false);
  // The menu shows while the field has focus; what was typed keeps the choice pending after.
  const [menuOpen, setMenuOpen] = useState(false);
  const ownInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? ownInput;
  const id = useId();
  const list = `${id}-list`;
  // The matches, worked out again only when the query or the agents change.
  const found = useMemo(() => {
    const words = searchWords(query);
    return agents.filter((agent) => matchesAll(agent.name, words));
  }, [agents, query]);
  const [pages, setPages] = useState(1);
  const matches = found.slice(0, pages * MAX_LISTED);
  const more = found.length > matches.length;
  // The options: the page's agents, then Show more while more match.
  const options = matches.length + (more ? 1 : 0);
  const listed = menuOpen && choosing && matches.length > 0;
  const activeId = !listed
    ? undefined
    : active === matches.length
      ? "more"
      : matches[active]?.id;

  // The arrow keys keep the active agent in view in a list longer than the menu.
  useEffect(() => {
    if (activeId !== undefined)
      document
        .getElementById(`${list}-${activeId}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [list, activeId]);

  // Clears what was typed: the choice is resolved, by choosing or by Escape.
  function close() {
    setQuery("");
    setActive(0);
    setPages(1);
    onChoosing(false);
  }

  function choose(agent: Recipient) {
    onChoose(agent.id);
    close();
  }

  function move(step: number) {
    if (matches.length === 0 || !choosing) return;
    setMenuOpen(true);
    setActive((index) => (index + step + options) % options);
  }

  // Show more: the next page, its first agent active, where Show more was.
  function showMore() {
    setPages((count) => count + 1);
    setActive(matches.length);
  }

  // The arrow keys move through the menu, Enter chooses, Escape clears what was typed, then acts as
  // `onEscape`; in the empty input Backspace and ← reach the chip, and → or typing leaves it.
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const empty = event.currentTarget.selectionEnd === 0;
    const keys: Record<string, (() => void) | undefined> = {
      // biome-ignore lint/correctness/noComponentHookFactories: the name of a key, not a component
      ArrowDown: () => move(1),
      // biome-ignore lint/correctness/noComponentHookFactories: the name of a key, not a component
      ArrowUp: () => move(-1),
      // biome-ignore lint/correctness/noComponentHookFactories: the name of a key, not a component
      Enter: () => {
        if (listed && active === matches.length) return showMore();
        const agent = listed ? matches[active] : undefined;
        if (agent) choose(agent);
      },
      Escape: choosing ? close : onEscape,
      Backspace:
        empty && selected
          ? () => (chipSelected ? onRemove() : setChipSelected(true))
          : undefined,
      ArrowLeft: empty && selected ? () => setChipSelected(true) : undefined,
      ArrowRight: chipSelected ? () => setChipSelected(false) : undefined,
    };
    const action = disabled ? undefined : keys[event.key];
    if (!action || event.nativeEvent.isComposing) {
      setChipSelected(false);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    action();
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: one line of the header, whose label sits beside it, which a fieldset's legend does not
    <div
      role="group"
      aria-labelledby={`${id}-label`}
      // One recipient on one line: a long name's chip is cut short, never wrapping the input below.
      className={`relative flex min-h-10 items-center gap-1.5 py-1.5 ${className}`}
    >
      <span id={`${id}-label`} className="flex-none text-fg-2">
        {t("newMessage.to")}
      </span>
      {selected && (
        <Chip
          who={{ ...selected, kind: "agent" }}
          selected={chipSelected}
          disabled={disabled}
          onRemove={() => {
            setChipSelected(false);
            onRemove();
            input.current?.focus();
          }}
        />
      )}
      <input
        ref={input}
        role="combobox"
        aria-label={t("newMessage.find")}
        aria-expanded={listed}
        aria-controls={list}
        aria-autocomplete="list"
        aria-activedescendant={
          activeId === undefined ? undefined : `${list}-${activeId}`
        }
        value={query}
        readOnly={disabled}
        placeholder={selected ? undefined : t("newMessage.placeholder")}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          setPages(1);
          setChipSelected(false);
          setMenuOpen(true);
          onChoosing(event.target.value.trim() !== "");
        }}
        onFocus={() => setMenuOpen(true)}
        // Leaving the field hides the menu but keeps what was typed, so a click elsewhere, such
        // as on Send, never sends to the agent shown before (design review).
        onBlur={() => {
          setChipSelected(false);
          setMenuOpen(false);
        }}
        onKeyDown={onKeyDown}
        className="h-7 min-w-24 flex-1 bg-transparent text-body outline-none placeholder:text-fg-3"
      />
      {menuOpen && choosing && matches.length === 0 && (
        <p className="absolute start-14 top-full z-30 mt-1 w-[min(280px,calc(100%-72px))] rounded-lg border border-line bg-card px-3 py-2 text-fg-2 shadow-lg">
          {t("newMessage.none")}
        </p>
      )}
      {listed && (
        <div
          id={list}
          role="listbox"
          aria-label={t("newMessage.agents")}
          className="absolute start-14 top-full z-30 mt-1 grid max-h-72 w-[min(280px,calc(100%-72px))] gap-px overflow-y-auto overflow-x-hidden rounded-lg border border-line bg-card p-1 shadow-lg"
        >
          {matches.map((agent, index) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: an option of a combobox, whose input keeps focus and takes the keys
            <div
              key={agent.id}
              id={`${list}-${agent.id}`}
              role="option"
              tabIndex={-1}
              aria-selected={index === active}
              // Focus stays in the input; the click chooses, from a pointer or assistive technology.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(agent)}
              onMouseEnter={() => setActive(index)}
              className="flex h-8 min-w-0 items-center gap-2 rounded-md px-2 aria-selected:bg-surface-2"
            >
              <Avatar
                name={agent.name}
                color={agent.color}
                kind="agent"
                size="xs"
              />
              <span title={agent.name} className="min-w-0 truncate">
                {agent.name}
              </span>
            </div>
          ))}
          {more && (
            // biome-ignore lint/a11y/useKeyWithClickEvents: an option of a combobox, whose input keeps focus and takes the keys
            <div
              id={`${list}-more`}
              role="option"
              tabIndex={-1}
              aria-selected={active === matches.length}
              onMouseDown={(event) => event.preventDefault()}
              onClick={showMore}
              onMouseEnter={() => setActive(matches.length)}
              className="flex h-8 items-center gap-2 rounded-md px-2 text-fg-2 aria-selected:bg-surface-2"
            >
              {t("newMessage.showMore", {
                count: found.length - matches.length,
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
