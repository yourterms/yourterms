import type { AgentFile, McpServer, TaskItem } from "@yourterms/protocol";
import {
  type ComponentType,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  CheckIcon,
  ChevronIcon,
  ErrorIcon,
  MemoryIcon,
  SkillIcon,
  Spinner,
  StopIcon,
  ThoughtIcon,
} from "../icons.tsx";
import { workLine } from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { CopyButton } from "./CopyButton.tsx";
import { FileError, type FileRead, formatSize } from "./Files.tsx";
import { TaskMark, TaskOutput, TaskState, type TaskWork } from "./Tasks.tsx";
import {
  type Change,
  iconsToRead,
  isChange,
  outcomeOf,
  type RunItem,
  type RunSummary,
  runEntries,
  runNow,
  runSummary,
  type ToolCall,
  type ToolRow,
  toolRow,
  type Work,
} from "./toolRows.ts";
import { useRowState } from "./virtualRows.tsx";

// The work in a reply, as Codex's desktop app shows it: each run of tool calls and reasoning
// between two texts is one quiet line, no card, whose words change in place and whose height never
// does. While the run is the reply's latest, the line names what happens now: the first call still
// running (the calls of one step all start at once), else the latest call, or Thinking… while the
// model reasons. Once the reply moved on, it says only its outcome: "Worked for 12s", with no mark
// and no count of failed calls, the turn's first run the whole turn's time once the turn has ended,
// as Codex's line; a failed call's own row inside keeps its mark. The agent's own words between
// runs are never folded into one. A change to the agent's memory or a skill, a card it asked and a
// background task it started are rows of the run like any call. The run opens in place to one line
// per item; nothing opens by itself, a failed call neither, and nothing closes as the turn ends,
// except that a search or Activity showing a card or task opens its run.
//
// A call's line is its tool's row (toolRows.ts): the tool's icon, its verb in the call's tense
// ("Reading a file", then "Read a file") and, in ink, what it worked on ("notes.md"), as Claude
// sets the verb in grey and the target dark. The icon breathes while the call runs and stays the
// tool's own in every state: a failure, an interruption or a Stop says so in the label's words,
// never with a crimson mark (`RowMark`). Behind it, `·` and the
// outcome in words (`outcomeOf`): the result's summary ("12 lines", "5 results") for a call that
// succeeded; for a failure what went wrong in the tool's words ("Exit code 127", "No file at …"),
// as Claude Code's failed calls say it plainly, else Failed. Opened, it shows Details (the command,
// or the input the model gave, noting a connector tool's input the runner could not check) and
// Output, then a failure's text in grey unless Output shows it, with no second red line; Output
// scrolls past 12 lines and follows new output while the reader is at its end. An output the runner
// saved as a file shows its preview with Show the whole output, which reads the file in its place.
// Each line starts collapsed, also while it runs, and keeps the reader's choice.

type ReadFile = (fileId: string) => Promise<FileRead>;

/**
 * The lines the member opened in a turn, by ID (a call's or reasoning's, `run:` and its first
 * item's for a run), kept by the turn rather than each line, so each line keeps the reader's
 * choice.
 */
export const OpenLines = createContext<{
  opened: ReadonlySet<string>;
  toggle: (id: string) => void;
} | null>(null);

function useOpen(id: string): [boolean, () => void] {
  const lines = useContext(OpenLines);
  if (lines === null) throw new Error("A work line outside a turn");
  return [lines.opened.has(id), () => lines.toggle(id)];
}

/**
 * One run of work; `live` while it is the latest part of a reply that is still coming; `time`, how
 * long it worked once the reply moved on, when known. `servers` are the agent's MCP servers as last
 * read, for its connectors' icons; a run with a connector's call reads them while they are
 * undefined. `cardRow` draws a card's or a background task's row, and `tasks` reads a background
 * task's output in the row of the call that started it; `reveal`, an item a search or Activity
 * shows, opens the run that holds it.
 */
export function WorkRun({
  items,
  live,
  time,
  onReadFile,
  servers,
  onLoadServers,
  onOpenMenu,
  cardRow,
  tasks,
  reveal,
}: {
  items: RunItem[];
  live: boolean;
  time: string | undefined;
  onReadFile: ReadFile;
  servers: McpServer[] | undefined;
  onLoadServers: () => void;
  onOpenMenu: (tab: "memory" | "skills") => void;
  cardRow: (item: Extract<RunItem, { type: "request" | "task" }>) => ReactNode;
  tasks: TaskWork;
  reveal: { itemId: string } | undefined;
}) {
  const [open, toggle] = useOpen(`run:${items[0]?.id}`);
  const work = items.filter(
    (item): item is Work =>
      item.type === "toolCall" || item.type === "reasoning",
  );
  useServersFor(work, servers, onLoadServers);
  const now = live ? runNow(work) : undefined;
  const revealed =
    reveal !== undefined && items.some(({ id }) => id === reveal.itemId);
  // Opens once per request to show its item, so the member can close it again and a request to
  // show it again opens it again (code review).
  const state = useRef({ open, toggle });
  state.current = { open, toggle };
  const request = revealed ? reveal : undefined;
  useEffect(() => {
    if (request !== undefined && !state.current.open) state.current.toggle();
  }, [request]);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] justify-items-start">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className={workLine}
      >
        {now === undefined ? (
          <RunLine summary={runSummary(items, time)} />
        ) : now.type === "toolCall" ? (
          // The call happening now, as its own row reads it, without its outcome, so the line
          // changes its words and nothing else.
          <CallNow call={now} servers={servers} />
        ) : (
          <>
            <Breathing />
            <span className="min-w-0 truncate">{t("reasoning.live")}</span>
          </>
        )}
        <Disclosure open={open} />
      </button>
      {open && (
        <div className="grid w-full grid-cols-[minmax(0,1fr)] ps-5 motion-safe:animate-fade-in">
          {runEntries(items).map(({ item, changes, task }) =>
            isChange(item) ? (
              <ChangeLine
                key={item.id}
                changes={[item]}
                onOpenMenu={onOpenMenu}
              />
            ) : item.type === "request" || item.type === "task" ? (
              <div key={item.id} className="py-0.5">
                {cardRow(item)}
              </div>
            ) : item.type === "toolCall" ? (
              // A search or Show in chat finds a task by its own item, in its call's row, which
              // stays the same element as the task joins it.
              <div
                key={item.id}
                data-item={task?.id}
                data-unsearched={task && ""}
              >
                <ToolCallRow
                  call={item}
                  changes={changes}
                  task={task && { item: task, work: tasks }}
                  onOpenMenu={onOpenMenu}
                  onReadFile={onReadFile}
                  servers={servers}
                />
              </div>
            ) : (
              <ReasoningRow
                key={item.id}
                id={item.id}
                text={item.text}
                live={live && item === work.at(-1)}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
}

// A line where the agent changed its memory or a skill, as Hermes and ChatGPT show it, for a change
// no call of the run made, as one kept before the host named calls; a call's own changes are inside
// its row (`ToolCallRow`). It opens the agent's menu where the change can be read.
export function ChangeLine({
  changes,
  onOpenMenu,
}: {
  changes: Change[];
  onOpenMenu: (tab: "memory" | "skills") => void;
}) {
  const memory = changes[0]?.type === "memoryChanged";
  return (
    <button
      type="button"
      onClick={() => onOpenMenu(memory ? "memory" : "skills")}
      className={`${workLine} justify-self-start`}
    >
      {memory ? <MemoryIcon /> : <SkillIcon />}
      {/* Wraps rather than cuts, so a long skill name never hides a warning. */}
      <span className="min-w-0 py-0.5 [overflow-wrap:anywhere]">
        {changes.map(changeWords).join(" · ")}
      </span>
    </button>
  );
}

export function changeWords(change: Change): string {
  switch (change.type) {
    case "memoryChanged":
      return t("line.memoryUpdated");
    case "skillChanged":
      return t(
        change.change === "created" ? "line.skillCreated" : "line.skillUpdated",
        { name: change.name },
      );
    case "skillNotCleared":
      return t("line.skillNotCleared", { name: change.name });
  }
}

/**
 * Reads the agent's servers as the run shows and as each of its calls to a connector the app has
 * no icon for starts and ends (`iconsToRead`); the reads of every run share the one on its way
 * (agentMenu.ts).
 */
function useServersFor(
  items: Work[],
  servers: McpServer[] | undefined,
  onLoadServers: () => void,
) {
  const lacking = iconsToRead(items, servers);
  // The handler changes with every render of the app; a read follows only what the run lacks.
  const load = useRef(onLoadServers);
  load.current = onLoadServers;
  useEffect(() => {
    if (lacking !== "") load.current();
  }, [lacking]);
}

// A finished run's line: its words alone, and a skill it saved that may still hold what the
// member asked to forget, in the same grey, as a failed step's words.
function RunLine({ summary }: { summary: RunSummary }) {
  const { label, notCleared } = summary;
  return (
    <>
      <span className="min-w-0 truncate">{label}</span>
      {notCleared.map((name) => (
        // The warning before the name, so a long name is what gets cut.
        <span key={name} className="min-w-0 truncate">
          <span aria-hidden="true">· </span>
          {t("work.notCleared", { name })}
        </span>
      ))}
    </>
  );
}

/** The call a live run names: its mark and its row's words. */
function CallNow({
  call,
  servers,
}: {
  call: ToolCall;
  servers: McpServer[] | undefined;
}) {
  const row = toolRow(call, servers);
  return (
    <>
      <RowMark status={call.status} icon={row.icon} />
      <span className="min-w-0 truncate">
        <RowText row={row} />
      </span>
    </>
  );
}

/** A call's line: its mark, its row's words and its outcome after `·`. */
function CallLine({
  call,
  servers,
}: {
  call: ToolCall;
  servers: McpServer[] | undefined;
}) {
  const outcome = outcomeOf(call);
  return (
    <>
      <CallNow call={call} servers={servers} />
      {outcome && (
        // A long reason gives way before the title does.
        <span
          key={outcome}
          className="min-w-0 shrink-[1000] truncate text-fg-3 motion-safe:animate-status-in"
        >
          <span aria-hidden="true">· </span>
          {outcome}
        </span>
      )}
    </>
  );
}

/**
 * A row's icon, the tool's own in every state, which breathes while the call runs; how it ended is
 * the row's grey words, as Codex desktop's: a step the agent dealt with is no failure the member
 * must fix, so it is never crimson. A connector's own icon shows as it is, in the 16 px of a drawn
 * one.
 */
function RowMark({
  status,
  icon: Icon,
}: {
  status: ToolCall["status"];
  icon: ComponentType | string;
}) {
  return (
    <span
      className={`flex-none ${status === "running" ? "text-fg-2 motion-safe:animate-breathe" : "text-fg-3"}`}
    >
      {typeof Icon === "string" ? (
        // A connector's own colours stay for a call that went well; one that did not is grey too.
        <img
          src={Icon}
          alt=""
          className={`size-4 rounded-sm object-contain ${status === "running" || status === "completed" ? "" : "grayscale"}`}
        />
      ) : (
        <Icon />
      )}
    </span>
  );
}

function RowText({ row }: { row: ToolRow }) {
  return (
    <>
      {row.label}
      {row.target !== null && (
        <>
          {" "}
          {!row.joined && <span aria-hidden="true">· </span>}
          <span className="text-fg">{row.target}</span>
        </>
      )}
    </>
  );
}

// A call's row, which opens to its details and output; a save's row keeps them as its change
// arrives, and holds the change's words with the way to the agent's Memory or Skills (design
// review: a row the member opened never turns into another). A call that started a background
// task, or moved its command there, is that task's row in the run: the task's mark and words
// (`TaskLine`'s), the call's details and the task's output, the same row, open or not, before and
// after the move.
function ToolCallRow({
  call,
  changes,
  task,
  onOpenMenu,
  onReadFile,
  servers,
}: {
  call: ToolCall;
  /** The changes the call made to the agent's memory or skills (`runEntries`). */
  changes: Change[];
  /** The background task it started or moved there (`runEntries`), and how to read its output. */
  task: { item: TaskItem; work: TaskWork } | undefined;
  onOpenMenu: (tab: "memory" | "skills") => void;
  onReadFile: ReadFile;
  servers: McpServer[] | undefined;
}) {
  const [open, toggle] = useOpen(call.id);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] justify-items-start">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className={workLine}
      >
        {task ? (
          <>
            <TaskMark item={task.item} />
            <span className="min-w-0 shrink truncate text-fg">
              {task.item.title}
            </span>
            <TaskState item={task.item} />
          </>
        ) : (
          <CallLine call={call} servers={servers} />
        )}
        {!task && call.status === "running" && (
          <span className="sr-only">{t("tool.running")}</span>
        )}
        <Disclosure open={open} />
      </button>
      {open && (
        <div className="mt-1 grid w-full gap-3 rounded-lg border border-line bg-sunk p-3 motion-safe:animate-fade-in">
          {changes.map((change) => (
            <button
              key={change.id}
              type="button"
              onClick={() =>
                onOpenMenu(
                  change.type === "memoryChanged" ? "memory" : "skills",
                )
              }
              className="control flex items-start gap-1.5 justify-self-start rounded-md text-start text-small hover:underline [&>svg]:mt-px [&>svg]:size-3.5"
            >
              {change.type === "memoryChanged" ? <MemoryIcon /> : <SkillIcon />}
              <span className="[overflow-wrap:anywhere]">
                {changeWords(change)}
              </span>
            </button>
          ))}
          <section className="grid gap-1">
            <h3 className="font-medium text-fg-3 text-small">
              {t("tool.details")}
            </h3>
            <pre className="max-h-[calc(8lh)] select-text overflow-auto whitespace-pre-wrap font-mono text-small leading-relaxed [overflow-wrap:anywhere]">
              {detailsOf(call)}
            </pre>
            {call.server?.unchecked && (
              <p className="text-fg-2 text-small">{t("tool.unchecked")}</p>
            )}
          </section>
          {task ? (
            <TaskOutput item={task.item} work={task.work} />
          ) : (
            <Output call={call} onReadFile={onReadFile} />
          )}
          {/* How it ended, in grey, as the row already says it failed; a file tool's output is
              its error already, so it shows once. */}
          {!task &&
            call.status === "failed" &&
            call.error &&
            call.error !== call.output && (
              <p className="select-text whitespace-pre-wrap text-fg-2 text-small [overflow-wrap:anywhere]">
                {call.error}
              </p>
            )}
        </div>
      )}
    </div>
  );
}

function Output({
  call,
  onReadFile,
}: {
  call: ToolCall;
  onReadFile: ReadFile;
}) {
  const whole = useWholeText(
    call.outputFile,
    onReadFile,
    "tool.showWhole",
    "tool.loadFailed",
  );
  const output = whole.text ?? call.output;
  const box = useRef<HTMLPreElement>(null);
  // Within 48 px of its end before new output, the output follows it.
  const atEnd = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows the output to its end each time it changes
  useLayoutEffect(() => {
    const element = box.current;
    if (element && atEnd.current) element.scrollTop = element.scrollHeight;
  }, [output]);

  const empty = output === "";
  return (
    <section className="grid gap-1">
      <div className="flex h-6 items-center justify-between">
        <h3 className="font-medium text-fg-3 text-small">{t("tool.output")}</h3>
        {!empty && (
          // Copy takes the whole output: a long one loads first, and then shows whole too.
          <CopyButton
            label={t("tool.copyOutput")}
            text={whole.text === null && whole.load ? whole.load : output}
            side="left"
          />
        )}
      </div>
      {empty ? (
        <p className="text-fg-2 text-small">
          {t(call.status === "running" ? "tool.noOutputYet" : "tool.noOutput")}
        </p>
      ) : (
        <pre
          ref={box}
          onScroll={(event) => {
            const element = event.currentTarget;
            atEnd.current =
              element.scrollHeight - element.scrollTop - element.clientHeight <=
              48;
          }}
          className="max-h-[calc(12lh+2px)] select-text overflow-auto whitespace-pre-wrap font-mono text-small leading-relaxed [overflow-wrap:anywhere]"
        >
          {output}
        </pre>
      )}
      {whole.control}
    </section>
  );
}

/**
 * A text the runner saved whole as a file, such as a long output or message, beside its preview:
 * `control` shows the whole text, labelled `label` with the file's size, and `text` is then the
 * whole text, decoded as UTF-8; there is no control once shown, or without a file or `onRead`.
 * `load` reads it as the control does and resolves it, or null when it could not be read, which
 * the control then says with `failed`; it is null where there is nothing to load.
 */
export function useWholeText(
  file: AgentFile | undefined,
  onRead: ReadFile | undefined,
  label: MessageKey,
  failed: MessageKey,
) {
  // Kept by the conversation, so the whole text stays when its row scrolls away and back.
  const [text, setText] = useRowState<string | null>(`whole:${file?.id}`, null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  async function show(fileId: string, read: ReadFile): Promise<string | null> {
    setBusy(true);
    setError(null);
    const result = await read(fileId);
    setBusy(false);
    if ("error" in result) {
      setError(result.error);
      return null;
    }
    const whole = new TextDecoder().decode(result.bytes);
    setText(() => whole);
    return whole;
  }
  const load = file && onRead ? () => show(file.id, onRead) : null;
  const control = file && onRead && text === null && (
    <div className="flex flex-wrap items-center gap-x-3">
      <button
        type="button"
        aria-disabled={busy}
        onClick={() => !busy && show(file.id, onRead)}
        className="control inline-flex h-7 items-center gap-1.5 rounded-md px-1 -mx-1 text-fg-2 text-small hover:text-fg"
      >
        {busy && <Spinner />}
        {t(label, { size: formatSize(file.size) })}
      </button>
      <FileError error={error && { failed, reason: error }} />
    </div>
  );
  return { text, control, load, failed: error !== null };
}

// The model's reasoning: Thinking while it streams, Thought process once the next item started
// or the turn ended, with its own icon as a tool's row and no state mark; opened, its text,
// quiet beside a line, as a quote is.
function ReasoningRow({
  id,
  text,
  live,
}: {
  id: string;
  text: string;
  live: boolean;
}) {
  const [open, toggle] = useOpen(id);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] justify-items-start">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className={workLine}
      >
        <RowMark status={live ? "running" : "completed"} icon={ThoughtIcon} />
        <span>{t(live ? "reasoning.live" : "reasoning.done")}</span>
        <Disclosure open={open} />
      </button>
      {open && (
        <p className="mt-1 select-text whitespace-pre-wrap border-line-strong border-s-2 ps-3 text-fg-2 text-ui [overflow-wrap:anywhere] motion-safe:animate-fade-in">
          {text}
        </p>
      )}
    </div>
  );
}

export function Disclosure({ open }: { open: boolean }) {
  return (
    <span
      className={`flex-none text-fg-3 [&>svg]:size-3.5 ${open ? "rotate-90" : ""}`}
    >
      <ChevronIcon />
    </span>
  );
}

function Breathing() {
  return (
    <span className="grid size-3.5 flex-none place-items-center">
      <span className="size-1.5 rounded-full bg-fg-2 motion-safe:animate-breathe" />
    </span>
  );
}

export function StatusMark({ status }: { status: ToolCall["status"] }) {
  switch (status) {
    case "running":
      return <Breathing />;
    case "failed":
    case "interrupted":
      return <ErrorIcon />;
    case "cancelled":
      return (
        <span className="grid size-3.5 flex-none place-items-center">
          <StopIcon />
        </span>
      );
    case "completed":
      return (
        <span className="text-fg-3">
          <CheckIcon />
        </span>
      );
  }
}

// What the model asked for: a command as it runs, otherwise the input as JSON.
function detailsOf(call: ToolCall): string {
  const { command } = call.input;
  if (call.tool === "shell" && typeof command === "string") return command;
  return JSON.stringify(call.input, null, 2);
}
