import type { RequestItem } from "@yourterms/protocol";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { IconButton } from "../IconButton.tsx";
import {
  ChevronIcon,
  CloseIcon,
  ConnectionIcon,
  QuestionIcon,
} from "../icons.tsx";
import { t } from "../messages.ts";
import type { CardDraft } from "../runner/sends.ts";
import {
  countCards,
  RequestCard,
  type RequestHandlers,
} from "./RequestCard.tsx";

/** The card the member chose in the box, by ID: Previous, Next, a line's Answer, Show in chat. */
export type ChosenCard = string | null;

/**
 * Which open card the box shows, by its place in `ids`: the one chosen while it
 * is open, so a card joining never changes it under the member; once it is answered or closed, the
 * one after it in the order the box last showed (`shown`) that is still open, else the nearest
 * before it; at first the oldest. -1 with none open.
 */
export function currentCard(
  ids: string[],
  chosen: ChosenCard,
  shown: string[],
): number {
  if (ids.length === 0) return -1;
  if (chosen === null) return 0;
  const at = ids.indexOf(chosen);
  if (at !== -1) return at;
  const was = shown.indexOf(chosen);
  const after = shown.slice(was + 1).find((id) => ids.includes(id));
  const before = shown
    .slice(0, Math.max(was, 0))
    .findLast((id) => ids.includes(id));
  return ids.indexOf(after ?? before ?? ids[0] ?? "");
}

/**
 * What waits in the box, for its folded heading: how many questions, a card of several
 * counting each, and how many connections, such as "2 questions" or "1 question · 1 connection".
 */
export function waitingWords(cards: RequestItem[]): string {
  const { questions, connections } = countCards(cards);
  return [
    questions === 1 && t("requests.oneQuestion"),
    questions > 1 && t("requests.someQuestions", { n: String(questions) }),
    connections === 1 && t("requests.oneConnection"),
    connections > 1 &&
      t("requests.someConnections", { n: String(connections) }),
  ]
    .filter((part) => typeof part === "string")
    .join(" · ");
}

// Folded to its head, for the window's session, as the member left it.
let foldedForSession = false;

/** Whether the box is folded, kept for the window's session, and the way to fold or unfold it. */
export function useBoxFold(): [boolean, (folded: boolean) => void] {
  const [folded, setFolded] = useState(foldedForSession);
  return [
    folded,
    (next) => {
      foldedForSession = next;
      setFolded(next);
    },
  ];
}

// The request box, as Claude Desktop puts a pending question right above its message box, with a
// count: while the conversation has open cards, a box as wide as the message box shows one of them
// whole and answerable, a card of several questions as its chip card. Its heading is the toggle
// that folds it to its head for the session, as the app's Archived (1) disclosure: a
// chevron leading it, pointing down when open and to the end when folded, then the request's line
// icon and Question, Questions or Approval; folded, it says what waits instead ("2 questions"), so
// a folded box still shows it. A card that arrives neither unfolds the box nor takes focus; the
// transcript's Answer unfolds it at its card. Open, with more than one card the head has "{i} of
// {n}" with Previous and Next, and Alt+← and Alt+→ while focus is in it, and a card of several
// its Skip these questions (×). The chat's own cards are answered here, and a thread's in its pane's
// box. Each card's answer goes at once: answers are never held across cards. At most half the
// window's height, its card scrolling.
export function RequestBox({
  cards,
  chosen,
  onChoose,
  handlers,
  boxRef,
  folded,
  onFold,
  drafts,
  onDraft,
}: {
  /** The conversation's open cards, in the order asked. */
  cards: RequestItem[];
  chosen: ChosenCard;
  onChoose: (chosen: ChosenCard) => void;
  handlers: RequestHandlers;
  /** The box, which the transcript's Answer focuses. */
  boxRef: RefObject<HTMLElement | null>;
  /** Folded to its head (`useBoxFold`). */
  folded: boolean;
  onFold: (folded: boolean) => void;
  /** What the member put into each open card, which the store keeps, so stepping keeps it. */
  drafts: Record<string, CardDraft>;
  onDraft: (requestId: string, draft: CardDraft | null) => void;
}) {
  // The card shown last and the order it was shown in, so the next takes its place once it goes,
  // whichever way it was chosen.
  const shown = useRef<{ card: string | null; order: string[] }>({
    card: null,
    order: [],
  });
  const focused = useRef(false);
  const body = useId();
  const ids = cards.map(({ id }) => id);
  const kept =
    chosen !== null && ids.includes(chosen) ? chosen : shown.current.card;
  const index = currentCard(ids, kept, shown.current.order);
  const card = cards[index];
  shown.current = { card: card?.id ?? null, order: ids };
  // A card answered from a control inside the box takes that control with it: focus stays in the
  // box, on the card that took its place.
  const cardId = card?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs as the card shown changes
  useEffect(() => {
    if (focused.current && document.activeElement === document.body)
      boxRef.current?.focus();
  }, [cardId]);
  if (card === undefined) return null;
  const n = cards.length;
  const go = (to: number) => {
    const next = cards[(to + n) % n];
    if (next) onChoose(next.id);
  };
  function onKeyDown(event: KeyboardEvent) {
    if (!event.altKey || n < 2) return;
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    go(index + step);
  }
  const kind = card.request.kind;
  return (
    <section
      ref={boxRef}
      tabIndex={-1}
      aria-label={t("requests.box")}
      onKeyDown={onKeyDown}
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={(event) => {
        if (
          event.relatedTarget !== null &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          focused.current = false;
      }}
      className={`mt-2 flex max-h-[50vh] flex-col rounded-xl border border-line-strong bg-card first:mt-0 focus-visible:-outline-offset-2 ${folded ? "flex-none" : "min-h-32"}`}
    >
      <div className="flex min-h-10 flex-none items-center gap-2 px-2 text-small @max-[280px]:flex-wrap @max-[280px]:gap-0 @max-[280px]:px-1 [@media(max-height:500px)]:min-h-8">
        <button
          type="button"
          aria-expanded={!folded}
          aria-controls={body}
          onClick={() => onFold(!folded)}
          className="control flex h-8 min-w-0 items-center gap-2 rounded-lg px-2 font-semibold text-fg-2 hover:bg-hover @max-[280px]:w-full"
        >
          <span
            className={`transition-transform duration-150 ease-out ${folded ? "" : "rotate-90"}`}
          >
            <ChevronIcon />
          </span>
          {kind === "connect" ? <ConnectionIcon /> : <QuestionIcon />}
          <span className="truncate tabular-nums">
            {folded
              ? waitingWords(cards)
              : t(
                  kind === "connect"
                    ? "requests.approval"
                    : kind === "questions"
                      ? "requests.questions"
                      : "requests.question",
                )}
          </span>
        </button>
        {!folded && n > 1 && (
          <>
            <span className="flex-none text-fg-2 tabular-nums">
              {t("requests.position", {
                i: String(index + 1),
                n: String(n),
              })}
            </span>
            <IconButton
              label={t("requests.previous")}
              onClick={() => go(index - 1)}
              className="[&>svg]:rotate-180"
            >
              <ChevronIcon />
            </IconButton>
            <IconButton
              label={t("requests.next")}
              onClick={() => go(index + 1)}
            >
              <ChevronIcon />
            </IconButton>
          </>
        )}
        {!folded && kind === "questions" && (
          <IconButton
            label={t("requests.skipSet")}
            aria-disabled={!handlers.ready}
            onClick={() => handlers.ready && handlers.onAnswer(card.id, null)}
            className="ms-auto"
          >
            <CloseIcon />
          </IconButton>
        )}
      </div>
      {/* Give each request its own scroll position so a new proposal starts at its name. */}
      <div
        key={card.id}
        id={body}
        hidden={folded}
        className="min-h-0 overflow-y-auto scroll-py-1"
      >
        <RequestCard
          item={card}
          handlers={handlers}
          draft={drafts[card.id]}
          onDraft={(draft) => onDraft(card.id, draft)}
        />
      </div>
    </section>
  );
}
