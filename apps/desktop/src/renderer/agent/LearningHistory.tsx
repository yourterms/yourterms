import * as Dialog from "@radix-ui/react-dialog";
import type { ClientResult, LearningChange } from "@yourterms/protocol";
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useId,
  useRef,
  useState,
} from "react";
import { useRowDialog, useRowState } from "../chat/virtualRows.tsx";
import {
  keepFocusedInView,
  useHandOnFocus,
  useShowMoreFocus,
} from "../focus.ts";
import { IconButton } from "../IconButton.tsx";
import { ChevronDownIcon, CloseIcon, Spinner } from "../icons.tsx";
import { dialogOverlay, secondaryButton } from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";
import type { AgentMenu } from "../runner/agentMenu.ts";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { LoadState, useLoad } from "./tabParts.tsx";

type HistoryProps = {
  menu: AgentMenu;
  agentId: string;
  ready: boolean;
};

export const LearningContext = createContext<HistoryProps | null>(null);

// Each save is one change, even when it affected both memory and skills.
export function LearningHistory(props: HistoryProps) {
  const { agentId, menu, ready } = props;
  const [page, setPage] = useState<ClientResult<"learning/list">>();
  const [loading, setLoading] = useState(true);
  const list = useRef<HTMLOListElement>(null);
  const moreFocus = useShowMoreFocus(list);
  const load = useLoad(async () => {
    setLoading(true);
    const result = await menu.learningPage(agentId, page?.next ?? undefined);
    setLoading(false);
    if (typeof result === "string") return result;
    setPage({
      changes: [...(page?.changes ?? []), ...result.changes],
      next: result.next,
    });
    return null;
  }, agentId);

  if (!page) return <LoadState load={load} label="learning.loading" />;
  if (!page.changes.length)
    return <p className="text-fg-2">{t("learning.empty")}</p>;
  return (
    <div className="grid min-w-0 gap-4">
      <p className="text-fg-2">{t("learning.description")}</p>
      <ol ref={list} tabIndex={-1} className="min-w-0 divide-y divide-line">
        {page.changes.map((change) => (
          <Change key={change.id} {...props} change={change} />
        ))}
      </ol>
      {page.next !== null && (
        <div
          ref={load.error ? keepFocusedInView : undefined}
          className="grid justify-items-start gap-4"
        >
          {load.error && (
            <Problem title="agentMenu.loadFailed" reason={load.error} />
          )}
          <button
            key={page.next}
            {...moreFocus}
            type="button"
            className={secondaryButton}
            aria-disabled={!ready || loading}
            onClick={() => ready && !loading && load.retry()}
          >
            {loading && <Spinner />}
            {t(load.error ? "runner.tryAgain" : "learning.more")}
          </button>
        </div>
      )}
    </div>
  );
}

function titleOf(change: LearningChange) {
  const memory = change.files.some(({ path }) => path.startsWith("memory/"));
  const skills = new Set(
    change.files
      .filter(({ path }) => path.startsWith("skills/"))
      .map(({ path }) => path.split("/")[1]),
  );
  const [skill] = skills;
  return memory
    ? t(skills.size ? "learning.both" : "memory.tab")
    : skills.size === 1 && skill
      ? t("learning.skill", { name: skill })
      : t("skills.tab");
}

function whenOf(change: LearningChange) {
  return new Date(change.at).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function subtitle(change: LearningChange) {
  return t(change.automatic ? "learning.automatic" : "learning.requested", {
    when: whenOf(change),
  });
}

function Change({
  change,
  ...props
}: HistoryProps & { change: LearningChange }) {
  const id = useId();
  const row = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [undone, setUndone] = useState(change.undone);

  return (
    <li className="py-1">
      <button
        ref={row}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className="control flex w-full items-center gap-2 rounded-row px-2 py-2 text-start hover:bg-hover focus-visible:-outline-offset-2"
        onClick={() => setOpen(!open)}
      >
        <span
          className={`flex-none text-fg-2 transition-transform duration-150 ${open ? "" : "-rotate-90"}`}
        >
          <ChevronDownIcon />
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate font-medium">{titleOf(change)}</span>
          <span className="text-fg-2 text-small tabular-nums">
            {subtitle(change)}
          </span>
        </span>
        <span className="text-fg-2 text-ui">
          {undone && t("learning.undone")}
        </span>
      </button>
      {open && (
        <div id={id} className="px-2 pt-2 pb-3">
          <Comparison
            {...props}
            change={change}
            undone={undone}
            afterConfirm={row}
            onUndone={() => setUndone(true)}
          />
        </div>
      )}
    </li>
  );
}

// A chat line holds the save's ID and outcome only. Read its previews on demand
// and drop them when the comparison or confirmation closes.
export function LearningActions({ id }: { id: number }) {
  const history = useContext(LearningContext);
  const keepRow = useRowDialog();
  const show = useRef<HTMLButtonElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const unavailable = useRef<HTMLSpanElement>(null);
  const links = useHandOnFocus(() => unavailable.current);
  const { ref, ...undoFocus } = useHandOnFocus(() => show.current);
  const undoButton = useCallback(
    (node: HTMLButtonElement | null) => {
      undo.current = node;
      ref(node);
    },
    [ref],
  );
  const [undone, setUndone] = useRowState(`undone:${id}`, false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const [open, setOpen] = useState<{
    change: LearningChange;
    action: "show" | "undo";
  }>();
  if (!history) return null;
  const disabled = !history.ready || loading;
  const read = async (action: "show" | "undo") => {
    if (disabled) return;
    setError(undefined);
    setLoading(true);
    const change = await history.menu.learningChange(history.agentId, id);
    setLoading(false);
    if (typeof change === "string") {
      setError(change);
      return;
    }
    if (change.undone) {
      setUndone(() => true);
      if (action === "undo") return;
    }
    setOpen({ change, action });
  };
  if (error === "learning.gone")
    return (
      <span role="status" ref={unavailable} tabIndex={-1}>
        {t(error)}
      </span>
    );
  return (
    <span
      {...links}
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
    >
      <button
        type="button"
        className="link"
        ref={show}
        aria-disabled={disabled}
        onClick={() => void read("show")}
      >
        {t("learning.show")}
      </button>
      {undone ? (
        <span role="status">{t("learning.undone")}</span>
      ) : (
        <button
          type="button"
          className="link"
          ref={undoButton}
          {...undoFocus}
          aria-disabled={disabled}
          onClick={() => void read("undo")}
        >
          {t("learning.undo")}
        </button>
      )}
      {loading && <span role="status">{t("learning.loading")}</span>}
      {error && <span role="alert">{t(error)}</span>}
      {open?.action === "show" && (
        <Dialog.Root open onOpenChange={() => setOpen(undefined)}>
          <Dialog.Portal>
            <Dialog.Overlay className={`${dialogOverlay} z-40`} />
            <Dialog.Content
              onOpenAutoFocus={() => keepRow(true)}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                show.current?.focus();
                keepRow(false);
              }}
              className="dialog-panel z-40 flex h-fit max-w-[928px] flex-col gap-4 bg-window p-5 max-[320px]:p-2"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="grid min-w-0 gap-1">
                  <Dialog.Title className="title [overflow-wrap:anywhere]">
                    {titleOf(open.change)}
                  </Dialog.Title>
                  <Dialog.Description className="text-fg-2 text-ui">
                    {subtitle(open.change)}
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild>
                  <IconButton label={t("dialog.close")} ref={close}>
                    <CloseIcon />
                  </IconButton>
                </Dialog.Close>
              </div>
              <div className="overflow-y-auto short:flex-none">
                <Comparison
                  {...history}
                  change={open.change}
                  undone={undone}
                  afterConfirm={close}
                  onUndone={() => setUndone(() => true)}
                />
                {undone && (
                  <p role="status" className="mt-4 text-fg-2">
                    {t("learning.undone")}
                  </p>
                )}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
      {open?.action === "undo" && (
        <UndoDialog
          {...history}
          change={open.change}
          returnFocus={undo}
          afterConfirm={show}
          onClose={() => setOpen(undefined)}
          onUndone={() => setUndone(() => true)}
        />
      )}
    </span>
  );
}

type ComparisonProps = HistoryProps & {
  change: LearningChange;
  onUndone: () => void;
  afterConfirm: RefObject<HTMLElement | null>;
};

function Comparison({
  undone,
  ...props
}: ComparisonProps & { undone: boolean }) {
  const undo = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="@container grid min-w-0 gap-4">
      <FileChanges change={props.change} />
      {!undone && (
        <button
          type="button"
          ref={undo}
          className={`${secondaryButton} justify-self-start`}
          aria-disabled={!props.ready}
          onClick={() => props.ready && setConfirming(true)}
        >
          {t("learning.undo")}
        </button>
      )}
      {confirming && (
        <UndoDialog
          {...props}
          returnFocus={undo}
          onClose={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

function UndoDialog({
  menu,
  agentId,
  ready,
  change,
  onUndone,
  afterConfirm,
  returnFocus,
  onClose,
}: ComparisonProps & {
  returnFocus: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const added = change.files.filter(({ before }) => before === null).length;
  const action =
    added === 0
      ? "learning.restore"
      : added === change.files.length
        ? "learning.remove"
        : "learning.mixed";
  return (
    <ConfirmDialog
      open
      onOpenChange={onClose}
      title={t("learning.title", { when: whenOf(change) })}
      description={t("learning.effect", { action: t(action) })}
      cancel="learning.keep"
      confirm="learning.confirm"
      working="learning.working"
      danger
      onConfirm={async () => {
        if (!ready) return "host.notConnected";
        const failed = await menu.undoLearning(agentId, change.id);
        if (!failed) onUndone();
        return failed;
      }}
      returnFocus={returnFocus}
      afterConfirm={() => afterConfirm.current}
    >
      <section
        aria-label={titleOf(change)}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the preview scrolls by keyboard
        tabIndex={0}
        className="grid min-h-20 gap-4 overflow-y-auto rounded-lg focus-visible:focus-ring [&_dd]:max-h-none"
      >
        <FileChanges change={change} />
      </section>
    </ConfirmDialog>
  );
}

function FileChanges({ change }: { change: LearningChange }) {
  return change.files.map(({ path, before, after }) => (
    <div key={path} className="grid min-w-0 gap-2">
      <p className="select-text font-medium [overflow-wrap:anywhere]">{path}</p>
      <dl className="grid min-w-0 gap-2 @2xl:grid-cols-2">
        <Preview label={t("learning.before")} value={before} />
        <Preview label={t("learning.after")} value={after} />
      </dl>
    </div>
  ));
}

function Preview({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="grid min-w-0 gap-1">
      <dt className="font-semibold text-fg-2 text-small">{label}</dt>
      <dd className="max-h-44 select-text overflow-y-auto whitespace-pre-wrap rounded-lg bg-sunk px-3 py-2 [overflow-wrap:anywhere]">
        {value || (
          <span className="text-fg-3 text-ui">
            {t(value === null ? "learning.absent" : "learning.emptyFile")}
          </span>
        )}
      </dd>
    </div>
  );
}
