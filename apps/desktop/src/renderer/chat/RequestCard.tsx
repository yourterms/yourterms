import type {
  CardQuestion,
  McpServer,
  McpServerProposal,
  QuestionAnswer,
  RequestAnswer,
  RequestItem,
  Thread,
} from "@yourterms/protocol";
import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  CheckIcon,
  ConnectionIcon,
  ErrorIcon,
  QuestionIcon,
  Spinner,
} from "../icons.tsx";
import {
  errorBox,
  primaryButton,
  quietLine,
  secondaryButton,
} from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import type { AnswerState, CardDraft } from "../runner/sends.ts";
import type { FileRead } from "./Files.tsx";
import { Disclosure, useWholeText } from "./ToolCall.tsx";

/** What an agent's chat gives its request cards. */
export type RequestHandlers = {
  /** The member's answers and closes on their way or refused, by request ID. */
  answers: Record<string, AnswerState>;
  /** The host is connected, so an answer can leave. */
  ready: boolean;
  /** Answers the request, or with `answer` null closes it unanswered. */
  onAnswer: (requestId: string, answer: RequestAnswer | null) => void;
  /** Opens Add connection filled with the proposal; adding the server answers the card. */
  onConnect: (requestId: string, proposal: McpServerProposal) => void;
  /** The agent's MCP servers as last read, for how an added one stands; undefined until read. */
  servers: McpServer[] | undefined;
  /** Reads the agent's MCP servers again. */
  onLoadServers: () => void;
};

const optionButton =
  "control inline-flex min-h-8 items-center gap-2 rounded-lg border border-line-strong px-3 py-1 text-start font-semibold text-ui [overflow-wrap:anywhere] hover:bg-hover aria-checked:bg-selected aria-pressed:bg-selected aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent";

const questionOptions =
  "grid justify-items-start gap-2 [@media(max-height:500px)]:flex [@media(max-height:500px)]:flex-wrap";

const questionTitle =
  "title select-text whitespace-pre-wrap [overflow-wrap:anywhere]";

// An open request in the request box, whose frame and head it takes, so its own heading is for
// screen readers only (protocol README, "Requests"): a question with its answers as buttons and a
// field for an answer of the member's own, or a Connect card that opens Add connection, each with
// Skip or Decline, which closes it unanswered; or a card of several questions, answered together.
// The agent goes on while it is open and hears the answer or the close as a message; only the
// member's action or the agent's withdrawal closes it, and its line in the transcript then says
// how it ended (`RequestLine`). While the host is away, it cannot be answered.
export function RequestCard({
  item,
  handlers,
  draft,
  onDraft,
}: {
  item: RequestItem;
  handlers: RequestHandlers;
  /** What the member put into it and has not sent, which the store keeps (`CardDraft`). */
  draft: CardDraft | undefined;
  onDraft: (draft: CardDraft | null) => void;
}) {
  const heading = useId();
  const answer = handlers.answers[item.id];
  const busy = !handlers.ready || answer?.state === "sending";
  const sending = answer?.state === "sending" ? answer.answer : null;
  const closing = answer?.state === "sending" && answer.answer === null;
  const { request } = item;
  return (
    <section
      aria-labelledby={heading}
      className="grid grid-cols-[minmax(0,1fr)] gap-3 px-4 pt-1 pb-4 @max-[280px]:px-2 [@media(max-height:500px)]:gap-2 [@media(max-height:500px)]:pb-2"
    >
      <h2 id={heading} className="sr-only">
        {t(
          request.kind === "questions"
            ? "request.questions"
            : request.kind === "question"
              ? "request.question"
              : "request.connect",
        )}
      </h2>
      {request.kind === "questions" && (
        <QuestionSteps
          draft={stepsOf(draft)}
          onDraft={onDraft}
          questions={request.questions}
          sending={sending !== null}
          busy={busy}
          onSend={(value) => handlers.onAnswer(item.id, value)}
        />
      )}
      {request.kind === "question" && (
        <>
          <p className={questionTitle}>{request.question}</p>
          <QuestionAnswers
            text={typedOf(draft)}
            onText={(text) => onDraft(typedDraft(text))}
            options={request.options}
            sending={sending}
            busy={busy}
            onAnswer={(value) => handlers.onAnswer(item.id, value)}
          />
          <CloseButton
            label="request.skip"
            closing={closing}
            busy={busy}
            onClose={() => handlers.onAnswer(item.id, null)}
          />
        </>
      )}
      {request.kind === "connect" && (
        <ConnectProposal
          server={request.server}
          sending={sending !== null}
          busy={busy}
          onConnect={() => handlers.onConnect(item.id, request.server)}
          onDecline={() => handlers.onAnswer(item.id, null)}
          closing={closing}
          addedAlready={
            answer?.state === "failed" && answer.answer?.type === "server"
          }
        />
      )}
      {answer?.state === "failed" && (
        <Failed
          failed={answer}
          busy={busy}
          onTell={() => handlers.onAnswer(item.id, answer.answer)}
        />
      )}
    </section>
  );
}

// A card where it was asked, as one quiet line in the transcript in its one secondary style: the
// question mark, or the plug for a Connect card, what it asks ("Asked you a question:", "Asked you
// {n} questions:" or "Proposed a connection:") and the question or the server's name, cut to the
// line; while open, Answer, which shows it in the request box above the message box; once settled,
// how it ended in the same place, as Slack's `replace_original` turns a
// message into its outcome: Answered with the answer, Skipped, Declined, Withdrawn by the agent, or
// how the connection added stands. The line is the one record of the outcome; no wake marker says
// it again. So ten questions are ten lines, never ten cards.
export function RequestLine({
  item,
  handlers,
  onAnswer,
  onOpenConnections,
  onReadFile,
}: {
  item: RequestItem;
  handlers: RequestHandlers;
  /** Shows the card in the request box; null where there is none, such as an archived chat. */
  onAnswer: (() => void) | null;
  onOpenConnections: () => void;
  /** Reads a long answer's saved whole, which the opened line shows. */
  onReadFile?: (fileId: string) => Promise<FileRead>;
}) {
  const { request } = item;
  const open = item.status === "open";
  const needsServers =
    item.answer?.type === "server" && handlers.servers === undefined;
  const { onLoadServers } = handlers;
  useEffect(() => {
    if (needsServers) onLoadServers();
  }, [needsServers, onLoadServers]);
  const settled = open ? null : settledWords(item, handlers);
  // A card of several answered opens to each question with its answer; a settled question whose
  // words or answer the line cuts opens to them whole (design review).
  const [expanded, setExpanded] = useState(false);
  const several =
    request.kind === "questions" && item.status === "answered"
      ? request.questions
      : null;
  const line = useRef<HTMLParagraphElement>(null);
  const clipped = useClipped(
    line,
    settled !== null && request.kind === "question" ? settled.words : null,
  );
  const opens = settled !== null && (several !== null || clipped);
  return (
    <div className="grid min-w-0 gap-1">
      <p ref={line} className={`min-w-0 ${quietLine}`}>
        {request.kind === "connect" ? <ConnectionIcon /> : <QuestionIcon />}
        <span className="flex-none">{lineLabel(item)}</span>
        <span data-clip="" className="min-w-0 truncate">
          {askedOf(request).join(" ")}
        </span>
        {open && onAnswer && (
          <button type="button" onClick={onAnswer} className="link flex-none">
            {t(answerLabel(item))}
          </button>
        )}
        {settled && (
          <SettledWords
            words={settled.words}
            dot={several === null}
            expanded={opens ? expanded : null}
            onToggle={() => setExpanded(!expanded)}
          />
        )}
        {settled?.openConnections && (
          <button
            type="button"
            onClick={onOpenConnections}
            className="link flex-none"
          >
            {t("request.openConnections")}
          </button>
        )}
      </p>
      {several && expanded && (
        <div className="ms-6 grid gap-1">
          <QuestionsOutcome item={item} questions={several} />
        </div>
      )}
      {settled && opens && several === null && expanded && (
        <div className="ms-6 grid gap-1 text-fg-2 text-small">
          <p className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">
            {askedOf(request).join(" ")}
          </p>
          <SettledAnswer
            item={item}
            words={settled.words}
            onReadFile={onReadFile}
          />
        </div>
      )}
    </div>
  );
}

// How a settled question ended, whole, under its opened line: an answer longer than the host keeps
// in the item shows its preview with Show the whole answer, which reads the saved whole, as a long
// message does.
function SettledAnswer({
  item,
  words,
  onReadFile,
}: {
  item: RequestItem;
  words: string;
  onReadFile: ((fileId: string) => Promise<FileRead>) | undefined;
}) {
  const file = item.answer?.type === "text" ? item.answer.file : undefined;
  const whole = useWholeText(
    file,
    onReadFile,
    "request.showWhole",
    "request.loadFailed",
  );
  return (
    <>
      <p className="select-text whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
        {whole.text === null
          ? words
          : t("request.answeredWith", {
              outcome: settledBy(t("request.answered"), item.by),
              answer: whole.text,
            })}
      </p>
      {whole.control}
    </>
  );
}

// How a settled card ended, at the line's end after `·` (`dot`), cut first when the line is short;
// a button that opens the card's whole words below while it can (`expanded` not null).
function SettledWords({
  words,
  dot,
  expanded,
  onToggle,
}: {
  words: string;
  dot: boolean;
  expanded: boolean | null;
  onToggle: () => void;
}) {
  const said = (
    <span data-clip="" className="min-w-0 truncate">
      {dot && <span aria-hidden="true">· </span>}
      {words}
    </span>
  );
  if (expanded === null)
    return <span className="flex min-w-0 max-w-[45%] flex-none">{said}</span>;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="control flex min-w-0 max-w-[45%] flex-none items-center gap-2 rounded-row px-1 hover:bg-hover hover:text-fg"
    >
      {said}
      <Disclosure open={expanded} />
    </button>
  );
}

/**
 * Whether the line cuts any of its `data-clip` parts, measured as it lays out and whenever it
 * resizes, while `watched` (the words it shows) is set.
 */
function useClipped(
  line: RefObject<HTMLElement | null>,
  watched: string | null,
): boolean {
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = line.current;
    if (watched === null || element === null) return;
    const measure = () =>
      setClipped(
        [...element.querySelectorAll("[data-clip]")].some(
          (part) => part.scrollWidth > part.clientWidth,
        ),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [line, watched]);
  return clipped;
}

/** What a card asks, whole: its question, each of several, or the server it proposes. */
export function askedOf(request: RequestItem["request"]): string[] {
  if (request.kind === "question") return [request.question];
  if (request.kind === "questions")
    return request.questions.map(({ question }) => question);
  return [request.server.name];
}

/** How many questions the cards ask, a card of several counting each, and how many connections. */
export function countCards(cards: RequestItem[]): {
  questions: number;
  connections: number;
} {
  const connections = cards.filter(
    ({ request }) => request.kind === "connect",
  ).length;
  const questions = cards
    .filter(({ request }) => request.kind !== "connect")
    .reduce((sum, { request }) => sum + askedOf(request).length, 0);
  return { questions, connections };
}

/** An open card's line button: Review connection for a Connect card, else Answer. */
function answerLabel({ request }: RequestItem): MessageKey {
  return request.kind === "connect"
    ? "request.reviewConnection"
    : "request.answer";
}

/** What the card asks, before its question or server. */
function lineLabel({ request }: RequestItem): string {
  if (request.kind === "connect") return t("request.lineConnect");
  return request.kind === "questions"
    ? t("request.lineQuestions", { n: String(request.questions.length) })
    : t("request.lineQuestion");
}

/** How a settled card ended, in a few words, and whether its connection still needs Connections. */
function settledWords(
  item: RequestItem,
  handlers: RequestHandlers,
): { words: string; openConnections: boolean } {
  const { request } = item;
  if (item.status === "withdrawn")
    return { words: t("request.withdrawn"), openConnections: false };
  if (item.status === "closed")
    return {
      words: settledBy(
        t(request.kind === "connect" ? "request.declined" : "request.skipped"),
        item.by,
      ),
      openConnections: false,
    };
  if (request.kind === "connect") {
    const added = addedServer(item, handlers);
    const state = added.known ? added.server?.state : undefined;
    const words = t(connectWords(state));
    return {
      words:
        item.by === undefined
          ? words
          : `${settledBy(t("request.answered"), item.by)} · ${words}`,
      openConnections: state === "needs_sign_in" || state === "failed",
    };
  }
  const answer =
    request.kind === "question" ? answeredText(item, request.options) : null;
  return {
    words:
      answer === null
        ? settledBy(t("request.answered"), item.by)
        : t("request.answeredWith", {
            outcome: settledBy(t("request.answered"), item.by),
            answer,
          }),
    openConnections: false,
  };
}

/** A question's own answer as typed, from its draft. */
function typedOf(draft: CardDraft | undefined): string {
  return draft?.type === "question" ? draft.text : "";
}

/** A question's draft once `text` is typed; none for nothing typed. */
function typedDraft(text: string): CardDraft | null {
  return text === "" ? null : { type: "question", text };
}

/** A card of several's step and answers, from its draft. */
function stepsOf(draft: CardDraft | undefined) {
  return draft?.type === "questions" ? draft : undefined;
}

// Why the member's answer or close did not take; for a Connect card, what is known of telling the
// agent.
function Failed({
  failed,
  busy,
  onTell,
}: {
  failed: Extract<AnswerState, { state: "failed" }>;
  busy: boolean;
  onTell: () => void;
}) {
  return (
    <div role="alert" className={errorBox}>
      <ErrorIcon />
      {failed.answer?.type === "server" ? (
        <NotTold error={failed.error} busy={busy} onTell={onTell} />
      ) : (
        <p>
          <strong className="me-1 font-semibold text-error-fg">
            {t(
              failed.answer === null ? "request.closeFailed" : "request.failed",
            )}
          </strong>
          {t(failed.error)}
        </p>
      )}
    </div>
  );
}

// A Connect card is answered only once its connection is added, so a failed answer means the
// agent may not have been told, and telling it is what is left: not yet sent, sent without an
// answer (it may have arrived), or refused. One already answered or closed has nothing left.
function NotTold({
  error,
  busy,
  onTell,
}: {
  error: MessageKey;
  busy: boolean;
  onTell: () => void;
}) {
  if (error === "request.closed") return <p>{t(error)}</p>;
  const notSent = error === "host.notConnected";
  const unknown = error === "host.noAnswer";
  return (
    <div className="grid justify-items-start gap-1">
      <p>
        <strong className="me-1 font-semibold text-error-fg">
          {t(
            notSent
              ? "request.notSentYet"
              : unknown
                ? "request.unknownIfTold"
                : "request.notTold",
          )}
        </strong>
        {!notSent && !unknown && t(error)}
      </p>
      <button
        type="button"
        aria-disabled={busy}
        onClick={() => !busy && onTell()}
        className={secondaryButton}
      >
        {t(notSent ? "request.tell" : "request.tellAgain")}
      </button>
    </div>
  );
}

// A Connect card's server, its address or command, and Add connection and Decline.
function ConnectProposal({
  server,
  sending,
  busy,
  onConnect,
  onDecline,
  closing,
  addedAlready,
}: {
  server: McpServerProposal;
  sending: boolean;
  busy: boolean;
  onConnect: () => void;
  onDecline: () => void;
  /** The member's Decline is on its way. */
  closing: boolean;
  /** The connection was added and only telling the agent failed, so adding it again is no step. */
  addedAlready: boolean;
}) {
  const { transport } = server;
  return (
    <>
      <p className="grid select-text gap-1">
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-2 flex-none rounded-full bg-waiting"
          />
          <span className={questionTitle}>{server.name}</span>
        </span>
        <span className="font-mono text-fg-2 text-small [overflow-wrap:anywhere]">
          {transport.type === "http"
            ? transport.url
            : [transport.command, ...transport.args].join(" ")}
        </span>
      </p>
      {/* Decline stays while the card is open, also once adding it worked and only telling the
          agent failed: only the member's answer or close, or the agent's withdrawal, closes a
          card. When the actions wrap, let them scroll with the proposal so the
          member can still read it. */}
      <div className="sticky bottom-0 -mb-4 flex flex-wrap gap-2 bg-card pt-1 pb-4 @max-[320px]:static [@media(max-height:500px)]:-mb-2 [@media(max-height:500px)]:pb-2">
        {!addedAlready && (
          <button
            type="button"
            aria-disabled={busy}
            onClick={() => !busy && onConnect()}
            className={primaryButton}
          >
            {sending && <Spinner />}
            {t("request.connectAction")}
          </button>
        )}
        <CloseButton
          label="request.decline"
          closing={closing}
          busy={busy}
          onClose={onDecline}
        />
      </div>
    </>
  );
}

/** The connection a Connect card's answer added, as the agent's servers were last read. */
type Added = { known: false } | { known: true; server: McpServer | undefined };

// The servers are read once for a card answered before they were, such as after a restart.
function addedServer(item: RequestItem, handlers: RequestHandlers): Added {
  const { answer } = item;
  if (answer?.type !== "server" || handlers.servers === undefined)
    return { known: false };
  return {
    known: true,
    server: handlers.servers.find(({ id }) => id === answer.serverId),
  };
}

/** How an added connection stands, in words: Connected only when its last attempt connected. */
function connectWords(state: McpServer["state"] | undefined): MessageKey {
  if (state === "connected") return "request.connected";
  if (state === "needs_sign_in") return "request.addedNeedsSignIn";
  return state === "failed" ? "request.addedFailed" : "request.added";
}

// Skip on a question, Decline on a Connect card: closes it unanswered, and the agent is told so.
// The close on its way shows the spinner.
function CloseButton({
  label,
  closing,
  busy,
  onClose,
}: {
  label: "request.skip" | "request.decline";
  closing: boolean;
  busy: boolean;
  onClose: () => void;
}) {
  return (
    <button
      type="button"
      aria-disabled={busy}
      onClick={() => !busy && onClose()}
      className={`${secondaryButton} justify-self-start`}
    >
      {closing && <Spinner />}
      {t(label)}
    </button>
  );
}

// The answers as buttons, then a field for one of the member's own with Send answer; the answer on
// its way shows the spinner, and nothing can be pressed meanwhile.
function QuestionAnswers({
  text,
  onText,
  options,
  sending,
  busy,
  onAnswer,
}: {
  /** The member's own answer as typed, kept with the card's draft. */
  text: string;
  onText: (text: string) => void;
  options: { id: string; label: string }[];
  sending: RequestAnswer | null;
  busy: boolean;
  onAnswer: (answer: RequestAnswer) => void;
}) {
  const canSend = !busy && text.trim() !== "";
  return (
    <>
      <div className={questionOptions}>
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-disabled={busy}
            onClick={() =>
              !busy && onAnswer({ type: "option", optionId: option.id })
            }
            className={optionButton}
          >
            {option.label}
            {sending?.type === "option" && sending.optionId === option.id && (
              <Spinner />
            )}
          </button>
        ))}
      </div>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSend) onAnswer({ type: "text", text: text.trim() });
        }}
      >
        <AnswerField text={text} onText={onText} />
        <button
          type="submit"
          aria-disabled={!canSend}
          className={primaryButton}
        >
          {sending?.type === "text" && <Spinner />}
          {t("request.sendAnswer")}
        </button>
      </form>
    </>
  );
}

// A field for an answer of the member's own, in its card's form: Enter submits it, Shift+Enter
// breaks the line, and an input method's Enter is its own.
function AnswerField({
  text,
  onText,
}: {
  text: string;
  onText: (text: string) => void;
}) {
  return (
    <textarea
      aria-label={t("request.answerField")}
      placeholder={t("request.otherAnswer")}
      value={text}
      onChange={(event) => onText(event.target.value)}
      onKeyDown={(event) => {
        if (
          event.key !== "Enter" ||
          event.shiftKey ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.currentTarget.form?.requestSubmit();
      }}
      className="field-sizing-content max-h-[min(8rem,20cqh)] min-h-8 min-w-0 flex-1 resize-none rounded-lg border border-line-strong bg-window px-3 py-1 text-body placeholder:text-fg-3 focus:focus-ring @max-[280px]:basis-full"
    />
  );
}

// How a request ended: a question answered, with the answer's words, either kind closed by the
// member, or withdrawn by the agent.
function Outcome({
  item,
  answered,
  closed,
}: {
  item: RequestItem;
  answered: string | null;
  closed: "request.skipped" | "request.declined";
}) {
  if (item.status === "closed")
    return <p className="text-fg-2 text-ui">{settledBy(t(closed), item.by)}</p>;
  if (item.status === "withdrawn")
    return <p className="text-fg-2 text-ui">{t("request.withdrawn")}</p>;
  return (
    <p className="flex items-start gap-2 text-ui [&>svg]:mt-px [&>svg]:text-fg-2">
      <CheckIcon />
      <span>
        <span className="font-medium">
          {settledBy(t("request.answered"), item.by)}
        </span>
        {answered !== null && (
          <span className="select-text whitespace-pre-wrap text-fg-2 [overflow-wrap:anywhere]">
            <span aria-hidden="true"> · </span>
            {answered}
          </span>
        )}
      </span>
    </p>
  );
}

/**
 * How the thread's newest card was settled, on its line once nothing else is to say: the answer as
 * the member gave it and who gave it ("✓ Send it · Answered by Sarah"), or that it was skipped or
 * declined and by whom ("Skipped by Sarah"); nothing while it is open, once the agent withdrew it
 * or before the first card.
 */
export function cardOutcome(card: Thread["card"]): string | null {
  if (card?.status === "answered")
    return card.answer === null
      ? settledBy(t("thread.answered"), card.by)
      : `${t("thread.answeredWith", { answer: card.answer })}${
          card.by === undefined
            ? ""
            : ` · ${settledBy(t("request.answered"), card.by)}`
        }`;
  if (card?.status === "closed")
    return settledBy(
      t(card.kind === "connect" ? "request.declined" : "request.skipped"),
      card.by,
    );
  return null;
}

/** A card's outcome with who settled it, when the card keeps that: "Answered by Sarah". */
export function settledBy(outcome: string, by: string | undefined): string {
  return by === undefined ? outcome : t("request.by", { outcome, name: by });
}

// The words of a question's answer: the option's label, or the text the member typed.
function answeredText(
  item: RequestItem,
  options: { id: string; label: string }[],
): string | null {
  const { answer } = item;
  if (answer?.type === "option")
    return (
      options.find((option) => option.id === answer.optionId)?.label ?? null
    );
  return answer?.type === "text" ? answer.text : null;
}

// A card of several questions, as Claude Code's
// question box: a chip per question, each with its header and a check once answered, then Submit;
// ← and → move between them while focus is not in a text field. The current question shows below.
// Choosing one answer moves to the next chip; several, or an answer of the member's own, move on
// with Next. Submit lists every answer, a question left unanswered as skipped, and Send answers
// sends them all at once, so the agent gets them as one message.
function QuestionSteps({
  draft,
  onDraft,
  questions,
  sending,
  busy,
  onSend,
}: {
  /** The step and answers so far, kept with the card's draft. */
  draft: Extract<CardDraft, { type: "questions" }> | undefined;
  onDraft: (draft: CardDraft | null) => void;
  questions: CardQuestion[];
  sending: boolean;
  busy: boolean;
  onSend: (answer: RequestAnswer) => void;
}) {
  const id = useId();
  const current = draft?.step ?? 0;
  const answers = draft?.answers ?? questions.map(() => null);
  const chips = useRef<(HTMLButtonElement | null)[]>([]);
  const last = questions.length;
  // Writes one after another before the next render, such as an answer and the step after it,
  // build on each other.
  const latest = useRef({ step: current, answers });
  latest.current = { step: current, answers };
  const write = (change: Partial<typeof latest.current>) => {
    latest.current = { ...latest.current, ...change };
    onDraft({ type: "questions", ...latest.current });
  };
  const go = (index: number, focus = false) => {
    const step = Math.min(Math.max(index, 0), last);
    write({ step });
    if (focus) requestAnimationFrame(() => chips.current[step]?.focus());
  };
  const answer = (index: number, value: QuestionAnswer | null) =>
    write({ answers: latest.current.answers.with(index, value) });
  const question = questions[current];
  return (
    // A fieldset, so the arrows reach every control of the card, not only the chips.
    <fieldset
      className="grid min-w-0 gap-3"
      onKeyDown={(event) => {
        if (event.target instanceof HTMLTextAreaElement) return;
        // Alt with an arrow steps between the request box's cards, never its chips.
        if (event.altKey) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        go(current + (event.key === "ArrowRight" ? 1 : -1), true);
      }}
    >
      <div
        role="tablist"
        aria-label={t("request.questionSteps")}
        className="flex flex-wrap gap-2"
      >
        {[...questions.map(({ header }) => header), t("request.submit")].map(
          (label, index) => {
            const answered = index < last && answers[index] !== null;
            return (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: the chips are the questions in order and Submit, which never move
                key={index}
                ref={(chip) => {
                  chips.current[index] = chip;
                }}
                type="button"
                role="tab"
                id={`${id}-${index}`}
                aria-selected={index === current}
                aria-label={
                  answered
                    ? t("request.answeredStep", { header: label })
                    : undefined
                }
                aria-controls={`${id}-panel`}
                tabIndex={index === current ? 0 : -1}
                onClick={() => go(index)}
                className={`control inline-flex min-h-8 items-center gap-2 rounded-lg px-3 text-ui [overflow-wrap:anywhere] ${index === current ? "bg-selected font-semibold" : "font-medium text-fg-2 hover:bg-hover"}`}
              >
                {answered && <CheckIcon />}
                {label}
              </button>
            );
          },
        )}
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-${current}`}
        aria-describedby={question ? `${id}-question` : undefined}
        className="grid min-w-0 gap-3"
      >
        {question === undefined ? (
          <AnswersReview
            questions={questions}
            answers={answers}
            sending={sending}
            busy={busy}
            onSend={() =>
              onSend({
                type: "answers",
                answers: answers.map((given) => given ?? { type: "skipped" }),
              })
            }
          />
        ) : (
          <QuestionStep
            // A step of its own per question, so its field starts from that question's answer.
            key={current}
            question={question}
            questionId={`${id}-question`}
            answer={answers[current] ?? null}
            busy={busy}
            onAnswer={(value) => answer(current, value)}
            // Moving on focuses the next chip, since the control the member used goes with its step.
            onNext={() => go(current + 1, true)}
          />
        )}
      </div>
    </fieldset>
  );
}

// One question of several: its answers as buttons, as checkboxes when several may be chosen, and a
// field for an answer of the member's own, which replaces any chosen; choosing one answer moves on.
function QuestionStep({
  question,
  questionId,
  answer,
  busy,
  onAnswer,
  onNext,
}: {
  question: CardQuestion;
  /** The question's ID, which its panel is described by. */
  questionId: string;
  answer: QuestionAnswer | null;
  busy: boolean;
  onAnswer: (answer: QuestionAnswer | null) => void;
  onNext: () => void;
}) {
  const [text, setText] = useState(answer?.type === "text" ? answer.text : "");
  const chosen = answer?.type === "options" ? answer.optionIds : [];
  const choose = (optionId: string) => {
    setText("");
    if (!question.multiSelect) {
      onAnswer({ type: "options", optionIds: [optionId] });
      onNext();
      return;
    }
    const optionIds = chosen.includes(optionId)
      ? chosen.filter((other) => other !== optionId)
      : [...chosen, optionId];
    onAnswer(optionIds.length === 0 ? null : { type: "options", optionIds });
  };
  return (
    <>
      <p id={questionId} className={questionTitle}>
        {question.question}
      </p>
      <div className={questionOptions}>
        {question.options.map((option) => (
          <button
            key={option.id}
            type="button"
            {...(question.multiSelect
              ? { role: "checkbox", "aria-checked": chosen.includes(option.id) }
              : { "aria-pressed": chosen.includes(option.id) })}
            aria-disabled={busy}
            onClick={() => !busy && choose(option.id)}
            className={optionButton}
          >
            {question.multiSelect && (
              <span
                aria-hidden="true"
                className="grid size-4 flex-none place-items-center rounded border border-line-contrast [&>svg]:size-3"
              >
                {chosen.includes(option.id) && <CheckIcon />}
              </span>
            )}
            {option.label}
          </button>
        ))}
      </div>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) onNext();
        }}
      >
        <AnswerField
          text={text}
          onText={(typed) => {
            setText(typed);
            const trimmed = typed.trim();
            if (trimmed !== "") onAnswer({ type: "text", text: trimmed });
            else if (answer?.type === "text") onAnswer(null);
          }}
        />
        <button type="submit" aria-disabled={busy} className={secondaryButton}>
          {t("request.next")}
        </button>
      </form>
    </>
  );
}

// Submit's step: each question with its answer, or Skipped, and Send answers once one is answered.
function AnswersReview({
  questions,
  answers,
  sending,
  busy,
  onSend,
}: {
  questions: CardQuestion[];
  answers: (QuestionAnswer | null)[];
  sending: boolean;
  busy: boolean;
  onSend: () => void;
}) {
  const canSend = !busy && answers.some((given) => given !== null);
  return (
    <>
      <AnswerList questions={questions} answers={answers} />
      <button
        type="button"
        aria-disabled={!canSend}
        onClick={() => canSend && onSend()}
        className={`${primaryButton} justify-self-start`}
      >
        {sending && <Spinner />}
        {t("request.sendAnswers")}
      </button>
    </>
  );
}

// Each question's header and question, then its answer's words, or Skipped.
function AnswerList({
  questions,
  answers,
}: {
  questions: CardQuestion[];
  answers: (QuestionAnswer | null)[];
}) {
  return (
    <dl className="grid select-text gap-2 text-ui">
      {questions.map((question, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the card's questions in order, which never move
        <div key={index} className="grid gap-1">
          <dt className="text-fg-2 [overflow-wrap:anywhere]">
            <span className="font-medium text-fg">{question.header}</span>
            <span aria-hidden="true"> · </span>
            {question.question}
          </dt>
          <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            {answerWords(question, answers[index] ?? null) ??
              t("request.skipped")}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// A settled card of several questions: answered, with each answer, closed or withdrawn.
function QuestionsOutcome({
  item,
  questions,
}: {
  item: RequestItem;
  questions: CardQuestion[];
}) {
  const { answer } = item;
  if (answer?.type !== "answers")
    return <Outcome item={item} answered={null} closed="request.skipped" />;
  return (
    <>
      <p className="flex items-start gap-2 font-medium text-ui [&>svg]:mt-px [&>svg]:text-fg-2">
        <CheckIcon />
        {t("request.answered")}
      </p>
      <AnswerList
        questions={questions}
        answers={answer.answers.map((given) =>
          given.type === "skipped" ? null : given,
        )}
      />
    </>
  );
}

// The words of one question's answer: the labels chosen, or the text typed; null for none.
function answerWords(
  question: CardQuestion,
  answer: QuestionAnswer | null,
): string | null {
  if (answer?.type === "text") return answer.text;
  if (answer?.type !== "options") return null;
  return question.options
    .filter((option) => answer.optionIds.includes(option.id))
    .map((option) => option.label)
    .join(", ");
}
