import * as Menu from "@radix-ui/react-dropdown-menu";
import { type ClientResult, type Skill, skill } from "@yourterms/protocol";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { IconButton } from "../IconButton.tsx";
import { ChevronDownIcon, StopIcon } from "../icons.tsx";
import { menuContent, menuPadding } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import {
  AddFiles,
  AttachmentChips,
  type Attachments,
  useFileDrop,
} from "./Files.tsx";
import { type DraftBox, type Earlier, type Recall, stepTo } from "./recall.ts";
import {
  insertSkill,
  matchEntries,
  removeToken,
  type SlashEntry,
  slashToken,
  THREAD_COMMAND,
  threadMessage,
} from "./slashPicker.ts";

export type ComposerAction = "send" | "stop" | "stopping";

// The composer, as Slack's box: a frame with the labelled editor, whose placeholder names the
// agent, and under it one row with Add files at its leading edge and, at its trailing end, the chat's tools (the context
// ring) and Send, a split button as Slack's whose arrow opens the menu of every way to send with
// its key, as Claude Code Desktop's, so every action has a visible place that shows its key; then,
// under the frame, the status row, as Slack's typing line, for notes on the draft and why Send
// waits; what the agent is doing shows in the chat. Enter sends and Shift+Enter breaks the line; an
// input method's Enter and a held key send nothing. The editor stays editable during a reply.
// While a reply runs, Stop is an icon button of its own beside Send, so a mouse user can still
// send, and a double click on Send cannot press Stop. While a saved chat's reply runs
// (`followUp`), Enter sends the message now, to join the reply at its next step, and Ctrl+Enter
// (⌘Return on a Mac) sends it after the reply, as Claude Code Desktop's steer and queue;
// the status row says so while the member types. In an agent's chat, Ctrl+Alt+Enter (⌘⌥Return),
// the menu's Send in new thread or a message that starts with `/thread` sends it as the first message
// of a new thread, also while a reply runs.
// In an agent's chat, Add files (the reference apps' `+`) opens the system's file picker, files
// dropped on the composer or pasted into the editor are added too, and the added files sit above
// the editor, as Slack's (`AttachmentChips`).
// A `/` at the start of the message opens the `/` menu above the editor: the chat's
// commands, then in an agent's chat its skills. The rest of the
// word filters them, the arrow keys move through them, Enter or Tab runs a command or puts `/name`
// in the word's place, and Escape closes it and keeps the text.
// In a chat or thread, Up brings back the member's last message there and Down a newer one, a
// draft kept aside meanwhile (`useRecall`).
export function Composer({
  draft,
  onDraftChange,
  action,
  followUp,
  blockedReason,
  reasonShownAbove,
  stopUnavailable,
  onSend,
  onStop,
  editorRef,
  status,
  notes,
  hint,
  tools,
  modelChoice,
  attach,
  slash,
  placeholder: idle,
  aside,
  startThread,
  onResume,
  recall,
  box,
}: {
  draft: string;
  onDraftChange: (text: string) => void;
  action: ComposerAction;
  /** A reply runs in this saved chat: Enter sends now and Ctrl+Enter after the reply. */
  followUp: boolean;
  /** Why Send is unavailable now, shown beside the action; null when it is available. */
  blockedReason: MessageKey | null;
  /** A notice above the composer already shows why, so the status line says it to screen readers only. */
  reasonShownAbove: boolean;
  /** Stop cannot reach the runner, such as while disconnected. */
  stopUnavailable: boolean;
  /**
   * True when the message left; false when it did not, so the same text can be sent again; a
   * promise while its files upload, during which Send waits with its reason. `queue` sends it
   * after the running reply.
   */
  onSend: (text: string, queue: boolean) => boolean | Promise<boolean>;
  onStop: () => void;
  editorRef: RefObject<HTMLTextAreaElement | null>;
  /** The status row's start: the turn's announcements to screen readers. */
  status: ReactNode;
  /**
   * After `status`: notes on the draft, such as Restore earlier draft; none while Up shows an
   * earlier message, the draft it kept aside coming back with Down.
   */
  notes?: ReactNode;
  /** A note for the draft when nothing blocks it, such as Review and send as a new turn. */
  hint: MessageKey | null;
  /** Before the action, at the trailing end of the row under the editor: the context ring. */
  tools: ReactNode;
  modelChoice?: ReactNode;
  /** In an agent's chat: the files added to the draft, and adding and removing them. */
  attach?: Attachments;
  /** The `/` menu's commands and skills. */
  slash?: SlashMenu;
  /** What the empty editor says while no reply runs: Message and the agent's name, or Reply…. */
  placeholder: string;
  /** The status row's end, such as a thread's Also send to the chat. */
  aside?: ReactNode;
  /** Move the draft with its files to a fresh thread. Only Send also submits it. */
  startThread?: (text: string, send: boolean) => boolean | Promise<boolean>;
  /**
   * In a saved chat or thread: Send with nothing in the box while no reply runs starts a turn
   * without a message; resolves with why it did not, or null.
   */
  onResume?: () => Promise<MessageKey | null>;
  /** In a chat or thread: the member's earlier messages there, for Up and Down. */
  recall?: Recall;
  /** The draft the box edits, by identity: what Up wrote or the member typed. */
  box: DraftBox;
}) {
  const editorId = useId();
  const editorSpace =
    "message-text col-start-1 row-start-1 max-h-[min(calc(8lh+16px),30vh)] min-h-10 px-4 pt-4 [@media(max-height:760px)]:min-h-8 [@media(max-height:760px)]:pt-2";
  const drop = useFileDrop(attach);
  // Why an empty Send did not start.
  const failed = useFailure(box);
  const earlier = useRecall(
    draft,
    onDraftChange,
    editorRef,
    recall,
    attach?.attachments.length,
    box,
    notes,
  );
  const picker = useSlashMenu(
    `${editorId}-slash`,
    draft,
    onDraftChange,
    editorRef,
    slash,
    box,
  );
  const [busyNotice, setBusyNotice] = useState(false);
  // The draft last sent, so a second gesture cannot send the same draft twice before the action
  // turns to Stop. Once it has, a restored draft can be sent again; a send that did not leave
  // never counts.
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (action !== "send") sent.current = null;
  }, [action]);

  const { sends, placeholder } = modeOf(action, followUp, idle);
  const { resume, canSend } = sendOf(
    draft,
    attach?.attachments ?? [],
    action,
    onResume,
    sends && blockedReason === null,
  );
  const thread = threadSend(
    startThread,
    draft,
    blockedReason,
    Boolean(attach?.attachments.length),
  );

  function send(queue = false) {
    if (thread.asThread) {
      thread.start();
      return;
    }
    if (!sends) {
      setBusyNotice(true);
      return;
    }
    if (!canSend) return;
    if (resume) {
      const revision = box.now();
      void resume().then((why) => failed.fail(why, revision));
      return;
    }
    if (sent.current === draft) return;
    // A message sent during a reply leaves the draft empty at once, so it needs no guard, and
    // the same text, such as one taken back with Edit, can go again.
    if (onSend(draft, queue) === true && !followUp) sent.current = draft;
  }

  function onEditorKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (picker.onKeyDown(event) || earlier.onKeyDown(event)) return;
    const chord = chordOf(event);
    if (chord === null) return;
    event.preventDefault();
    if (event.repeat) return;
    if (chord === "thread") thread.start();
    // Enter in an empty box does nothing: only Send continues without a message.
    else if (resume === undefined) send(followUp && chord === "queue");
  }

  const notice = noticeOf(
    action,
    busyNotice,
    blockedReason,
    failed.reason,
    hint,
  );
  const note = notice ? t(notice) : earlier.place;
  if (action === "send" && busyNotice) setBusyNotice(false);

  return (
    <div className="flex-none">
      {/* Dropping files is a shortcut; Add files is the way by keyboard. */}
      <div
        {...drop.handlers}
        className={`relative rounded-xl border bg-card has-[textarea:focus]:border-cue has-[textarea:focus]:outline has-[textarea:focus]:outline-cue ${drop.over ? "border-cue border-dashed" : "border-line-strong"}`}
      >
        {picker.list}
        {/* The toolbar takes its own height. Keep a file row (68 px) and a line of text (32 px). */}
        <div className="flex max-h-[28cqh] flex-col has-[ul]:min-h-25 [@media(max-height:420px)]:max-h-8">
          {attach && <AttachmentChips {...attach} />}
          <label htmlFor={editorId} className="sr-only">
            {t("composer.label")}
          </label>
          {/* A wrapping placeholder makes a content-sized field taller. Keep that space when
              the first character replaces it, so the caret stays in place. */}
          <div className="grid min-h-10 grid-cols-1 grid-rows-1 [@media(max-height:760px)]:min-h-8">
            <span
              className={`${editorSpace} invisible overflow-hidden whitespace-pre-wrap wrap-anywhere`}
            >
              {placeholder}
            </span>
            <textarea
              ref={editorRef}
              id={editorId}
              value={draft}
              onChange={(event) => {
                sent.current = null;
                onDraftChange(event.target.value);
                picker.onTyped();
                picker.onCaret(event.target.selectionStart);
              }}
              onKeyDown={onEditorKeyDown}
              onPaste={drop.onPaste}
              placeholder={placeholder}
              aria-describedby={note ? `${editorId}-notice` : undefined}
              {...picker.editorProps}
              className={`${editorSpace} field-sizing-content w-full resize-none bg-transparent outline-none placeholder:text-fg-3`}
            />
          </div>
        </div>
        {/* Below the standard pane width, keep the model legible when Stop joins Send. */}
        <div className="flex min-h-12 items-center justify-end gap-2 px-2 @max-[441px]:gap-1 @max-[441px]:px-1 @max-[350px]:flex-wrap @max-[350px]:py-1 @max-[220px]:gap-x-0 @max-[220px]:px-0 [@media(max-height:760px)]:min-h-10">
          <div className="me-auto flex min-w-0 items-center gap-[inherit] @max-[350px]:w-full">
            {attach && <AddFiles onAdd={attach.onAdd} />}
            {modelChoice}
          </div>
          {tools}
          {action !== "send" && (
            <StopButton
              disabled={action === "stopping" || stopUnavailable}
              onStop={onStop}
            />
          )}
          <SendButton
            canSend={canSend}
            onSend={() => send()}
            menu={{
              followUp,
              asThread: thread.asThread,
              onQueue: () => send(true),
              startThread: startThread && {
                onMove: thread.move,
                movable: thread.movable,
                ready: thread.ready,
                onStart: thread.start,
              },
              editorRef,
            }}
          />
        </div>
      </div>
      {/* Reserve the queue shortcut before typing, even when it needs a line of its own. */}
      <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 px-1 text-fg-2 text-small [@media(max-height:500px)]:min-h-0">
        {status}
        {earlier.notes}
        <p
          id={`${editorId}-notice`}
          role="status"
          className={
            reasonShownAbove && notice === blockedReason
              ? "sr-only"
              : "min-w-0 truncate"
          }
        >
          {note}
        </p>
        {followUp && (
          <span
            aria-hidden={draft.trim() === ""}
            className="ms-auto max-w-full text-fg-3 aria-hidden:invisible motion-safe:aria-[hidden=false]:animate-status-in"
          >
            {t("composer.queueHint")}
          </span>
        )}
        {aside}
      </div>
    </div>
  );
}

/**
 * What Send does with the box as it is: files alone (`chips`) send as a message, as Slack's; with nothing at all, Send goes on without a message (`onResume`, given while
 * no reply runs), as Codex's.
 */
function sendOf(
  draft: string,
  chips: unknown[],
  action: ComposerAction,
  onResume: (() => Promise<MessageKey | null>) | undefined,
  open: boolean,
) {
  const empty = draft.trim() === "" && chips.length === 0;
  const resume = empty && action === "send" ? onResume : undefined;
  return { resume, canSend: open && (!empty || resume !== undefined) };
}

/**
 * Start a thread with the draft: a draft that starts with `/thread` goes as one with the
 * rest. It works while a reply runs too, since the chat's turn is not the thread's.
 */
function threadSend(
  startThread: ((text: string, send: boolean) => unknown) | undefined,
  draft: string,
  blockedReason: MessageKey | null,
  files: boolean,
) {
  const slash = startThread && threadMessage(draft);
  const message = slash ?? draft;
  const movable =
    (message.trim() !== "" || files) && blockedReason !== "attach.waiting";
  const ready = movable && blockedReason === null;
  return {
    asThread: slash != null,
    movable,
    ready,
    start() {
      if (ready) startThread?.(message, true);
    },
    move() {
      if (movable) startThread?.(message, false);
    },
  };
}

// Stop while a reply runs, an icon button of its own beside Send, with its key in
// the tooltip; a double click's second press does nothing.
function StopButton({
  disabled,
  onStop,
}: {
  disabled: boolean;
  onStop: () => void;
}) {
  return (
    <IconButton
      label={t("composer.stop")}
      shortcut={t("composer.stopKey")}
      aria-keyshortcuts="Escape"
      aria-disabled={disabled}
      onClick={(event) => {
        if (!disabled && event.detail <= 1) onStop();
      }}
      className="aria-disabled:opacity-35 aria-disabled:hover:bg-transparent"
    >
      <StopIcon />
    </IconButton>
  );
}

// Send as Slack's, with the arrow beside it that opens every way to send, each with its key at
// the end, as Claude Code Desktop's Send while Claude works: Send now; while a saved
// chat's reply runs, Send after this reply; in a saved conversation, Send in new thread, with a line under
// it saying what happens; for /thread, only Send in new thread or Move to new thread. An item
// that cannot go now stays shown and dimmed. Choosing one gives focus back to the message box, and
// Escape gives it back to the arrow.
function SendButton({
  canSend: sendable,
  onSend,
  menu,
}: {
  /** Send can send the draft as a message, not as a thread. */
  canSend: boolean;
  onSend: () => void;
  menu: {
    followUp: boolean;
    /** The draft starts with /thread, so it goes only as a thread. */
    asThread: boolean;
    onQueue: () => void;
    startThread:
      | {
          onMove: () => void;
          movable: boolean;
          ready: boolean;
          onStart: () => void;
        }
      | undefined;
    editorRef: RefObject<HTMLTextAreaElement | null>;
  };
}) {
  // A message that starts with /thread goes only as a thread: Send starts it, and the menu offers
  // nothing else.
  const sends = !menu.asThread;
  const canSend = sends ? sendable : (menu.startThread?.ready ?? false);
  const half = `inline-flex h-8 items-center justify-center font-semibold text-ui focus-visible:relative focus-visible:z-10 focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-window ${canSend ? "control-primary bg-accent text-on-accent hover:bg-accent-hover" : "control bg-hover text-fg-2"}`;
  // A way chosen gives focus back to the message box; Escape leaves it on the arrow, as Radix does.
  const chosen = useRef<"send" | "thread" | null>(null);
  const item = (
    label: MessageKey,
    key: MessageKey | null,
    keys: string | undefined,
    disabled: boolean,
    onSelect: () => void,
    note?: string,
  ) => (
    <Menu.Item
      disabled={disabled}
      onSelect={() => {
        chosen.current =
          label === "composer.startThread" || label === "composer.moveThread"
            ? "thread"
            : "send";
        onSelect();
      }}
      aria-keyshortcuts={keys}
      className="grid min-h-8 grid-cols-[1fr_auto] items-center gap-x-6 gap-y-1 rounded-row px-3 py-1.5 text-body data-[disabled]:text-fg-3 data-[highlighted]:bg-hover"
    >
      <span>{t(label)}</span>
      {key && <span className="text-fg-3 text-small">{t(key)}</span>}
      {note && (
        <span className="col-span-2 max-w-64 text-fg-2 text-ui">{note}</span>
      )}
    </Menu.Item>
  );
  return (
    <span className="inline-flex flex-none">
      <button
        type="button"
        aria-disabled={!canSend}
        aria-keyshortcuts="Enter"
        // A double click's second press does nothing, so it cannot start a second turn once the
        // first one ended.
        onClick={(event) => {
          if (event.detail <= 1) onSend();
        }}
        onKeyDown={(event) => {
          if (event.repeat) event.preventDefault();
        }}
        className={`${half} rounded-s-lg px-3`}
      >
        {t("composer.send")}
      </button>
      <Menu.Root modal={false}>
        <Menu.Trigger asChild>
          <button
            type="button"
            aria-label={t("composer.moreWays")}
            className={`${half} w-8 rounded-e-lg border-s ${canSend ? "border-on-accent/30" : "border-window hover:bg-press"}`}
          >
            <ChevronDownIcon />
          </button>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            align="end"
            side="top"
            sideOffset={8}
            collisionPadding={menuPadding}
            className={menuContent}
            onCloseAutoFocus={(event) => {
              if (!chosen.current) return;
              const restore = chosen.current === "send";
              chosen.current = null;
              event.preventDefault();
              if (restore) menu.editorRef.current?.focus();
            }}
          >
            {sends &&
              item(
                "composer.sendNow",
                "composer.sendKey",
                "Enter",
                !sendable,
                onSend,
              )}
            {sends &&
              menu.followUp &&
              item(
                "composer.sendAfter",
                "composer.queueKey",
                "Control+Enter Meta+Enter",
                !sendable,
                menu.onQueue,
              )}
            {menu.startThread && (
              <>
                {sends && <Menu.Separator className="my-1 h-px bg-line" />}
                {item(
                  "composer.startThread",
                  "composer.threadKey",
                  "Control+Alt+Enter Meta+Alt+Enter",
                  !menu.startThread.ready,
                  menu.startThread.onStart,
                  t("composer.startThreadNote"),
                )}
                {item(
                  "composer.moveThread",
                  null,
                  undefined,
                  !menu.startThread.movable,
                  menu.startThread.onMove,
                )}
              </>
            )}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </span>
  );
}

/**
 * Whether the editor sends: when Send is the action, and while a saved chat's reply runs
 * (`followUp`), when the placeholder says how.
 */
function modeOf(
  action: ComposerAction,
  followUp: boolean,
  idle: string,
): { sends: boolean; placeholder: string } {
  return {
    sends: action === "send" || followUp,
    placeholder: followUp ? t("composer.placeholderWorking") : idle,
  };
}

/**
 * The way an Enter sends, by its exact chord, or null for a key that sends nothing:
 * Enter alone sends, and so does AltGr+Enter, which is Enter on a layout's third level
 * (AltGraph); Ctrl+Enter, ⌘Return on a Mac, sends after the running reply; Ctrl+Alt+Enter,
 * ⌘⌥Return, starts a thread, Claude Code Desktop's key for Send in a forked session. Shift+Enter
 * breaks the line, Alt+Enter is no chord, and an input method's Enter is its own.
 */
function chordOf(
  event: KeyboardEvent<HTMLTextAreaElement>,
): "send" | "queue" | "thread" | null {
  if (
    event.key !== "Enter" ||
    event.shiftKey ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229
  )
    return null;
  if (event.getModifierState("AltGraph")) return "send";
  const command = event.ctrlKey || event.metaKey;
  if (command) return event.altKey ? "thread" : "queue";
  return event.altKey ? null : "send";
}

// In the status row: while a reply runs, why Send waits once the user tried; otherwise why
// Send is unavailable, why an empty Send did not start or an earlier message could not be read, or
// a note for the draft.
function noticeOf(
  action: ComposerAction,
  busy: boolean,
  blockedReason: MessageKey | null,
  failed: MessageKey | null,
  hint: MessageKey | null,
): MessageKey | null {
  if (action !== "send") return busy ? "composer.busy" : null;
  return blockedReason ?? failed ?? hint;
}

/**
 * Why the box's last action did not work, said while the draft is the one it was about (`revision`),
 * so any change to the box (typed, sent, replaced, brought back or another draft) ends it for good.
 */
function useFailure(box: DraftBox) {
  const [failed, setFailed] = useState<{
    reason: MessageKey;
    revision: number;
  } | null>(null);
  if (failed !== null && failed.revision !== box.revision) setFailed(null);
  return {
    reason: failed?.revision === box.revision ? failed.reason : null,
    fail: (reason: MessageKey | null, revision = box.now()) =>
      setFailed(reason && { reason, revision }),
  };
}

/**
 * Up and Down for earlier messages, as a shell's history (bash's readline): Up shows the member's
 * last message here, each further Up an earlier one, and Down a newer one. Up over a draft, text or
 * files, keeps it aside as the newest recovery copy (`recall.over`), and Down past the newest
 * brings it back as it was, the caret at its end (`recall.back`); from an empty box Down past the
 * newest empties it again. While the box holds the message shown, as Up or Down wrote it
 * (`revision`), Up steps on from its first line and Down from its last, and elsewhere the arrows
 * move the caret through its lines; Up leaves the caret at the start, Down at the end. Each press
 * reads the messages as they are then (`stepTo`); any other change to the box, a send or an edit,
 * a file added, a turn sent or the message shown gone ends it for good, and the draft kept aside
 * stays the recovery copy, which Restore earlier draft offers. `place` says in the status row which
 * message shows, in place of the draft's `notes`.
 */
function useRecall(
  draft: string,
  onDraftChange: (text: string) => void,
  editor: RefObject<HTMLTextAreaElement | null>,
  recall: Recall | undefined,
  /** How many files the draft holds. */
  files: number | undefined,
  box: DraftBox,
  notes: ReactNode,
) {
  const count = files ?? 0;
  // The message shown: its ID, the conversation's newest turn then, its place and the list's
  // length, the draft's revision Up or Down's write gave it, and whether a draft was kept aside.
  const [browse, setBrowse] = useState<{
    id: string;
    newest: string | null;
    at: number;
    count: number;
    revision: number;
    kept: boolean;
  } | null>(null);
  // Any other revision of the box (another draft too, as New message's recipient changing), a file
  // added, or no earlier messages here end it for good, so the same revision coming back later does
  // not revive it.
  if (
    browse !== null &&
    (browse.revision !== box.revision || count > 0 || !recall)
  )
    setBrowse(null);
  const current =
    browse?.revision === box.revision && count === 0 ? browse : null;
  const placeCaret = useCaretOnWrite(editor, box);

  /** Handles the arrows that step through earlier messages; true when the key was one. */
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!recall) return false;
    const up = arrowStep(event, current !== null);
    if (up === null) return false;
    const now = recall.earlier();
    const to = stepTo(now, current, up);
    if (to === null) {
      setBrowse(null);
      return false;
    }
    event.preventDefault();
    if (to < 0) leave(recall);
    // Past the oldest the oldest stays, its place counted again.
    else show(recall, now, Math.min(to, now.list.length - 1), up);
    return true;
  }

  // Down past the newest: the draft Up kept comes back, else the box empties. While the box holds
  // the message shown, the newest recovery copy is that draft: every other change to the copies
  // changes the draft too, and Dismiss is among the notes hidden meanwhile.
  // When the storage refuses it, nothing changes and the message stays shown.
  function leave(recall: Recall) {
    if (current?.kept) {
      if (!recall.back()) return;
    } else onDraftChange("");
    setBrowse(null);
    placeCaret(false);
  }

  // Shows the message at `at`; the first Up over a draft keeps the draft aside.
  function show(recall: Recall, now: Earlier, at: number, up: boolean) {
    const item = now.list[at];
    if (item === undefined) return;
    const kept = current?.kept ?? (draft !== "" || count > 0);
    // When the storage refuses the draft's copy, the box stays as it was.
    if (current === null && kept) {
      if (!recall.over(item.text)) return;
    } else onDraftChange(item.text);
    const revision = placeCaret(up);
    setBrowse({
      id: item.id,
      newest: now.newest,
      at,
      count: now.list.length,
      revision,
      kept,
    });
  }

  return {
    place: current
      ? t("composer.earlierPlace", { at: current.at + 1, count: current.count })
      : null,
    notes: current ? null : notes,
    onKeyDown,
  };
}

/**
 * After a write to the box: places the caret at the start (`start`) or the end of the text once the
 * box shows the revision written, which it returns.
 */
function useCaretOnWrite(
  editor: RefObject<HTMLTextAreaElement | null>,
  box: DraftBox,
) {
  const caret = useRef<{ revision: number; start: boolean } | null>(null);
  useLayoutEffect(() => {
    const wanted = caret.current;
    if (wanted === null || wanted.revision !== box.revision) return;
    caret.current = null;
    const place = wanted.start ? 0 : (editor.current?.value.length ?? 0);
    editor.current?.setSelectionRange(place, place);
  });
  return (start: boolean) => {
    const revision = box.now();
    caret.current = { revision, start };
    return revision;
  };
}

/**
 * Whether Up (true) or Down (false) steps among earlier messages; null when the key is the caret's:
 * not an arrow, with a modifier, while an input method composes, with text selected, with the caret
 * off the box's first line for Up or its last for Down, or Down while no message shows
 * (`browsing`). The lines are the editor's own, whose offsets the caret's are: a text with Windows
 * line breaks has fewer characters there than in the draft.
 */
function arrowStep(
  event: KeyboardEvent<HTMLTextAreaElement>,
  browsing: boolean,
): boolean | null {
  const up = event.key === "ArrowUp";
  if (!up && event.key !== "ArrowDown") return null;
  const { shiftKey, altKey, ctrlKey, metaKey, nativeEvent } = event;
  if (shiftKey || altKey || ctrlKey || metaKey || nativeEvent.isComposing)
    return null;
  const { selectionStart: from, selectionEnd: to, value } = event.currentTarget;
  const lines = up ? value.slice(0, from) : value.slice(to);
  if (from !== to || lines.includes("\n")) return null;
  return up || browsing ? up : null;
}

/** A command of the `/` menu: its name without the `/`, and what it does. */
export type SlashCommand = { name: string; description: string };

/** The `/` menu of a chat: its commands, then in an agent's chat the agent's skills. */
export type SlashMenu = {
  commands: SlashCommand[];
  /** Runs a command the member chose; its word has left the editor by then. */
  onCommand: (name: string) => void;
  /** In an agent's chat: its skills, null until loaded, read again on each opening. */
  skills?: {
    page: ClientResult<"skill/list"> | null;
    load: (after?: string) => Promise<MessageKey | null>;
    find: (name: string) => Promise<Skill | undefined | MessageKey>;
  };
};

type Entry = (SlashEntry & { kind: "command" | "skill" }) | { kind: "load" };

// Keep filtering the pages already read. A full name can reach a later skill in
// one read. Its reply belongs to this filter and this version of the list only.
function useSlashSkills(skills: SlashMenu["skills"], query: string | null) {
  const source = useRef(skills);
  source.current = skills;
  const open = !!skills && query !== null;
  // A cached page can still be on screen during a refresh. Its lack of a
  // match must not turn Enter into Send while the answer is on its way.
  const [request, setRequest] = useState<{ after?: string }>();
  const [status, setStatus] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  useEffect(() => {
    setStatus("loading");
    if (!open) {
      setRequest(undefined);
      return;
    }
    let current = true;
    void source.current?.load(request?.after).then((error) => {
      if (current) setStatus(error ? "failed" : "ready");
    });
    return () => {
      current = false;
    };
  }, [open, request]);
  const page = skills?.page;
  const word = query?.toLowerCase();
  const name =
    word &&
    page?.next &&
    word > page.next &&
    !page.skills.some((entry) => entry.name === word)
      ? skill.shape.name.safeParse(word).data
      : undefined;
  const [found, setFound] = useState<{
    page: typeof page;
    name: string;
    entry: Skill | undefined | MessageKey;
  }>();
  const exact =
    found?.page === page && found?.name === name ? found : undefined;
  const lookup = exact ? undefined : name;
  useEffect(() => {
    if (!lookup) return;
    let current = true;
    void source.current?.find(lookup).then((entry) => {
      if (current) setFound({ page, name: lookup, entry });
    });
    return () => {
      current = false;
    };
  }, [lookup, page]);
  const list = page?.skills ?? [];
  const entry = exact?.entry;
  const failed = status === "failed" || typeof entry === "string";
  return {
    list: entry && typeof entry !== "string" ? [entry, ...list] : list,
    loading: open && !failed && (status === "loading" || !!lookup),
    failed,
    next: !lookup && page?.next,
    load() {
      if (status === "failed") setRequest({ after: request?.after });
      else if (typeof entry === "string") setFound(undefined);
      else setRequest({ after: page?.next });
    },
  };
}

/**
 * A mark on the box's draft as it is now (`set`), on while that revision lasts and gone for good
 * once it changes, so the same revision coming back later does not bring it back.
 */
function useRevisionMark(box: DraftBox) {
  const [mark, setMark] = useState<number | null>(null);
  if (mark !== null && mark !== box.revision) setMark(null);
  return { on: mark === box.revision, set: () => setMark(box.now()) };
}

// The `/` menu's state: open while the editor has focus and its caret is in the `/` word that
// starts the message, unless the member closed it with Escape, until their next keystroke
// (`closed`); each opening reads the agent's skills again. It opens only on the text the member
// typed with their last keystroke (`typed`): never on a text the app put in the box (an earlier
// message Up brought back, Use again, a message put back, a recovery copy, a draft loaded with its
// chat or moved to another recipient's), so Enter on it sends it rather than choosing a command.
// Both are kept by the draft's revision and end for good once it changes, so the same revision
// coming back later revives neither.
function useSlashMenu(
  id: string,
  draft: string,
  onDraftChange: (text: string) => void,
  editor: RefObject<HTMLTextAreaElement | null>,
  menu: SlashMenu | undefined,
  box: DraftBox,
) {
  const [caret, setCaret] = useState(0);
  const closed = useRevisionMark(box);
  const typed = useRevisionMark(box);
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const placeCaret = useRef<number | null>(null);
  const token = menu ? slashToken(draft, caret) : null;
  const open = focused && token !== null && !closed.on && typed.on;
  const skills = useSlashSkills(menu?.skills, open ? token.query : null);
  const entries: Entry[] =
    open && menu
      ? [
          ...matchEntries(menu.commands, token.query).map(
            (command): Entry => ({ kind: "command", ...command }),
          ),
          ...matchEntries(skills.list, token.query).map(
            ({ name, description }): Entry => ({
              kind: "skill",
              name,
              description,
            }),
          ),
        ]
      : [];
  if (open && (skills.next || skills.failed)) entries.push({ kind: "load" });
  if (active >= entries.length && active !== 0) setActive(0);

  // The caret goes after an inserted name once the editor shows the new text.
  useLayoutEffect(() => {
    if (placeCaret.current === null) return;
    editor.current?.setSelectionRange(placeCaret.current, placeCaret.current);
    setCaret(placeCaret.current);
    placeCaret.current = null;
  });

  function choose(entry: Entry | undefined) {
    if (!token || !menu || !entry) return;
    editor.current?.focus();
    if (entry.kind === "load") {
      setActive(entries.length - 1);
      skills.load();
      return;
    }
    // A skill, and `/thread`, which the message then starts with, stay as the word.
    if (entry.kind === "skill" || entry.name === THREAD_COMMAND) {
      const next = insertSkill(draft, token, entry.name);
      placeCaret.current = next.caret;
      onDraftChange(next.text);
      return;
    }
    placeCaret.current = 0;
    onDraftChange(removeToken(draft, token));
    menu.onCommand(entry.name);
  }

  /** Handles the menu's keys; true when the key was the menu's. */
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closed.set();
      return true;
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    // The arrows stay the menu's while it is open, also with nothing to choose, when they move the
    // caret only and bring back no earlier message.
    if (step !== undefined && entries.length > 0) {
      event.preventDefault();
      setActive((active + step + entries.length) % entries.length);
      return true;
    }
    const chosen = entries[active];
    if (
      (event.key === "Enter" || event.key === "Tab") &&
      !event.shiftKey &&
      (chosen || skills.loading)
    ) {
      event.preventDefault();
      choose(chosen);
      return true;
    }
    return step !== undefined;
  }

  function onCaret(position: number) {
    setCaret(position);
    setActive(0);
  }

  /** The member has just typed into the box. */
  function onTyped() {
    typed.set();
  }

  // The editor is the menu's combobox wherever the chat has one.
  const editorProps = menu && {
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
    onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) => {
      // The first arrow can repeat the editor's last selection after moving the menu.
      const position = event.currentTarget.selectionStart;
      if (position !== caret) onCaret(position);
    },
    role: "combobox",
    "aria-autocomplete": "list" as const,
    "aria-expanded": open,
    "aria-controls": id,
    "aria-activedescendant":
      open && entries.length > 0 ? `${id}-${active}` : undefined,
  };

  const list = open && token && (
    <SlashList
      id={id}
      query={token.query}
      loading={skills.loading}
      failed={skills.failed}
      entries={entries}
      active={active}
      onChoose={choose}
    />
  );

  return { list, onKeyDown, onCaret, onTyped, editorProps };
}

// The menu above the editor, one line per entry: the commands, then
// the agent's skills, the active entry highlighted. A click chooses one and keeps focus in the
// editor.
function SlashList({
  id,
  query,
  loading,
  failed,
  entries,
  active,
  onChoose,
}: {
  id: string;
  query: string;
  loading: boolean;
  failed: boolean;
  entries: Entry[];
  active: number;
  onChoose: (entry: Entry) => void;
}) {
  // The list shares the panel's height with the composer. Follow the active command by keyboard.
  useLayoutEffect(() => {
    document
      .getElementById(`${id}-${active}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, id]);
  const option = (entry: Entry, index: number) => (
    <div
      key={entry.kind === "load" ? "load" : `${entry.kind}:${entry.name}`}
      id={`${id}-${index}`}
      role="option"
      tabIndex={-1}
      aria-selected={index === active}
      onMouseDown={(event) => {
        event.preventDefault();
        onChoose(entry);
      }}
      className={`flex h-8 items-center gap-4 rounded-row px-3 hover:bg-hover ${index === active ? "bg-selected" : ""}`}
    >
      {entry.kind === "load" ? (
        t(failed ? "runner.tryAgain" : "skills.more")
      ) : (
        <>
          <span className="w-36 flex-none truncate font-medium">
            /{entry.name}
          </span>
          <span className="min-w-0 flex-1 truncate text-fg-2 text-ui">
            {entry.description}
          </span>
        </>
      )}
    </div>
  );
  const commands = entries.filter((entry) => entry.kind === "command");
  const heading = "px-3 pt-2 pb-1 font-semibold text-fg-2 text-small";
  const note = "flex h-8 items-center px-3 text-fg-2 text-ui";
  return (
    <div className="absolute inset-x-0 bottom-full z-30 mb-2 rounded-xl border border-line-strong bg-card p-1 text-fg shadow-lg animate-fade-in">
      <div
        id={id}
        role="listbox"
        aria-label={t("slash.label")}
        className="max-h-[min(18rem,36cqh)] overflow-y-auto"
      >
        {commands.length > 0 && (
          // biome-ignore lint/a11y/useSemanticElements: a listbox's group of options, which a fieldset cannot be
          <div role="group" aria-label={t("slash.commands")}>
            <p aria-hidden className={heading}>
              {t("slash.commands")}
            </p>
            {commands.map(option)}
          </div>
        )}
        {entries.length > commands.length && (
          // biome-ignore lint/a11y/useSemanticElements: a listbox's group of options, which a fieldset cannot be
          <div role="group" aria-label={t("slash.skills")}>
            <p aria-hidden className={heading}>
              {t("slash.skills")}
            </p>
            {entries
              .slice(commands.length)
              .map((entry, index) => option(entry, commands.length + index))}
          </div>
        )}
      </div>
      {loading && <p className={note}>{t("slash.loading")}</p>}
      {failed && (
        <p role="status" className={note}>
          {t("slash.failed")}
        </p>
      )}
      {entries.length === 0 && !loading && (
        <p className={note}>{t("slash.noMatches", { query })}</p>
      )}
    </div>
  );
}
