import type { Agent, Routine, RoutineRun } from "@yourterms/protocol";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { useHandOnFocus } from "../focus.ts";
import { IconButton } from "../IconButton.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  ErrorIcon,
  PencilIcon,
  RoutineIcon,
  Spinner,
  ThreadIcon,
  TrashIcon,
} from "../icons.tsx";
import { quietLine, secondaryButton } from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";
import type { AgentMenuState, AgentMenu as Menu } from "../runner/agentMenu.ts";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { type Failure, LoadState, Switch, useLoad } from "./tabParts.tsx";

/** What the Routines tab asks of the window: Edit's message and a run's thread. */
export type RoutineActions = {
  /** Starts a message to the agent in its chat that begins "Edit your routine:". */
  onEdit: (agent: Agent, routine: Routine) => void;
  /** Opens the run's thread beside the agent's chat. */
  onOpenRun: (agent: Agent, run: RoutineRun) => void;
};

/**
 * A routine's time, as its row and history say it, in the routine's own time zone: "Mon 30 Nov,
 * 9:00".
 */
function whenOf(at: number, timeZone: string): string {
  return new Date(at).toLocaleString(undefined, {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

// Routines, as Grok Bot's Details tab: a line on what they are, then each routine,
// oldest first, with its name, when it runs or Paused, its next and last run, and the switch that
// pauses or resumes it. A routine opens in place to its instruction, when it runs, Pause or
// Resume, Test, Edit and Delete routine, and its run history (`RoutineDetails`). The agent makes
// routines in chat, so there is no Add here: the empty tab says to ask in chat, as Grok Bot's.
export function RoutinesTab({
  agent,
  ready,
  menu,
  routines,
  runs,
  actions,
}: {
  agent: Agent;
  ready: boolean;
  menu: Menu;
  routines: Routine[] | undefined;
  runs: AgentMenuState["runs"];
  actions: RoutineActions;
}) {
  // Read again each time the host is back, which may have run or changed them meanwhile.
  const load = useLoad(
    () => menu.loadRoutines(agent.id),
    `${agent.id} ${ready}`,
  );
  const [open, setOpen] = useState<string | null>(null);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const list = useRef<HTMLParagraphElement>(null);

  async function pause(routine: Routine, paused: boolean) {
    setProblem(null);
    const failed = await menu.pauseRoutine(routine.id, paused);
    if (failed) setProblem(failed);
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <p ref={list} tabIndex={-1} className="text-fg-2 outline-none">
        {t("routines.description", { name: agent.name })}
      </p>
      {problem && <Problem title="routines.changeFailed" reason={problem} />}
      {routines === undefined ? (
        <LoadState load={load} label="routines.loading" />
      ) : routines.length === 0 ? (
        <div className="grid grid-cols-[minmax(0,1fr)] justify-items-center gap-1 rounded-lg border border-line border-dashed px-4 py-8 text-center">
          <span className="text-fg-3 [&>svg]:size-5">
            <RoutineIcon />
          </span>
          <p className="font-black font-display tracking-[-0.01em]">
            {t("routines.empty")}
          </p>
          <p className="text-fg-2 text-ui">
            {t("routines.emptyHint", { name: agent.name })}
          </p>
        </div>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] divide-y divide-line rounded-lg border border-line">
          {routines.map((routine) => (
            <RoutineRow
              key={routine.id}
              agent={agent}
              routine={routine}
              open={open === routine.id}
              onToggle={() => setOpen(open === routine.id ? null : routine.id)}
              ready={ready}
              menu={menu}
              runs={runs[routine.id]}
              actions={actions}
              onPause={(paused) => void pause(routine, paused)}
              afterDelete={list}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

// One routine: its name, a line with when it runs or Paused and its next run, a line with how its
// last run ended, and the switch; the name opens its details under it.
function RoutineRow({
  agent,
  routine,
  open,
  onToggle,
  ready,
  menu,
  runs,
  actions,
  onPause,
  afterDelete,
}: {
  agent: Agent;
  routine: Routine;
  open: boolean;
  onToggle: () => void;
  ready: boolean;
  menu: Menu;
  runs: RoutineRun[] | undefined;
  actions: RoutineActions;
  onPause: (paused: boolean) => void;
  afterDelete: React.RefObject<HTMLElement | null>;
}) {
  const id = useId();
  const last = routine.lastRun;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)]">
      <div className="flex items-start gap-3 px-3 py-2.5">
        <span className="mt-0.5 text-fg-2">
          <RoutineIcon />
        </span>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
          className="control -my-1 -ms-1 grid min-w-0 flex-1 gap-0.5 rounded-md px-1 py-1 text-start hover:bg-hover"
        >
          <span className="flex items-center gap-1.5 font-medium">
            <span className="truncate">{routine.name}</span>
            <span
              className={`flex-none text-fg-3 transition-transform ${open ? "rotate-180" : ""}`}
            >
              <ChevronDownIcon />
            </span>
          </span>
          <span className="truncate text-fg-2 text-ui">
            {routine.paused
              ? t("routines.whenPaused", { when: routine.when })
              : routine.waiting
                ? t("routines.whenWaiting", { when: routine.when })
                : routine.nextRunAt === null
                  ? routine.when
                  : t("routines.whenNext", {
                      when: routine.when,
                      next: whenOf(routine.nextRunAt, routine.timeZone),
                    })}
          </span>
          {last && (
            <span className="truncate text-fg-2 text-small">
              {t("routines.lastRun", {
                outcome: runWords(last),
                at: whenOf(last.at, routine.timeZone),
              })}
              {last.result && ` · ${last.result}`}
            </span>
          )}
        </button>
        <span className="mt-1">
          <Switch
            label={t("routines.active", { name: routine.name })}
            on={!routine.paused}
            disabled={!ready}
            onChange={(on) => onPause(!on)}
          />
        </span>
      </div>
      {open && (
        <div id={id} className="border-line border-t px-3 pt-3 pb-3 ps-10">
          <RoutineDetails
            agent={agent}
            routine={routine}
            ready={ready}
            menu={menu}
            runs={runs}
            actions={actions}
            onPause={onPause}
            afterDelete={afterDelete}
          />
        </div>
      )}
    </li>
  );
}

/** How a run ended, in the history's words (Grok Bot's Running, Succeeded, Failed). */
function runWords(run: RoutineRun): string {
  return t(
    {
      running: "routines.running",
      completed: "routines.completed",
      failed: "routines.failed",
      missed: "routines.missed",
    }[run.status] as MessageKey,
  );
}

/**
 * Why no run of the routine can start now, if one cannot: the hourly cap, or a run that waits
 * on a card.
 */
function heldBy(
  routine: Routine,
): "routines.capped" | "routines.waiting" | null {
  if (routine.capped) return "routines.capped";
  return routine.waiting ? "routines.waiting" : null;
}

// A routine opened: its instruction and when it runs, then Pause or Resume, Test, Edit and Delete
// routine, then its run history, read as it opens and kept current from `routine/updated`.
function RoutineDetails({
  agent,
  routine,
  ready,
  menu,
  runs,
  actions,
  onPause,
  afterDelete,
}: {
  agent: Agent;
  routine: Routine;
  ready: boolean;
  menu: Menu;
  runs: RoutineRun[] | undefined;
  actions: RoutineActions;
  onPause: (paused: boolean) => void;
  afterDelete: React.RefObject<HTMLElement | null>;
}) {
  const load = useLoad(
    () => menu.loadRuns(routine.id),
    `${routine.id} ${ready}`,
  );
  const [testing, setTesting] = useState<string | null>(null);
  const [problem, setProblem] = useState<Failure | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const history = useRef<HTMLElement>(null);
  const running =
    runs?.some(({ status }) => status === "running") ??
    routine.lastRun?.status === "running";
  const held = heldBy(routine);
  const startable = ready && !running && held === null;
  const heldId = useId();
  // Test says Running… until the run it started ends, as Grok Bot's.
  const tested =
    testing !== null &&
    runs?.find(({ id }) => id === testing)?.status === "running";

  // Test, or Run now on the missed line `missedRunId`, whose button then goes (`RunLine`).
  async function runNow(missedRunId?: string) {
    setProblem(null);
    const run = await menu.runRoutine(routine.id, missedRunId);
    if (typeof run === "string")
      return setProblem({ title: "routines.testFailed", reason: run });
    if (run.status === "running") setTesting(run.id);
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <dl className="grid grid-cols-[minmax(0,1fr)] gap-2 text-ui">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
          <dt className="font-medium text-fg-2 text-small">
            {t("routines.instruction")}
          </dt>
          <dd className="whitespace-pre-wrap">{routine.instruction}</dd>
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
          <dt className="font-medium text-fg-2 text-small">
            {t("routines.whenToRun")}
          </dt>
          <dd>
            {t("routines.whenZone", {
              when: routine.when,
              zone: routine.timeZone,
            })}
          </dd>
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
          <dt className="font-medium text-fg-2 text-small">
            {t("routines.reports")}
          </dt>
          <dd>
            {t(
              routine.report === "every"
                ? "routines.reportsEvery"
                : "routines.reportsAttention",
            )}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-disabled={!ready}
          onClick={() => ready && onPause(!routine.paused)}
          className={secondaryButton}
        >
          {t(routine.paused ? "routines.resume" : "routines.pause")}
        </button>
        <button
          type="button"
          aria-disabled={!startable}
          aria-describedby={held === null ? undefined : heldId}
          onClick={() => startable && void runNow()}
          className={secondaryButton}
        >
          {tested && <Spinner />}
          {t(tested ? "routines.testing" : "routines.test")}
        </button>
        <button
          type="button"
          aria-disabled={!ready}
          onClick={() => ready && actions.onEdit(agent, routine)}
          className={secondaryButton}
        >
          <PencilIcon />
          {t("routines.edit")}
        </button>
        <span className="flex-1" />
        <IconButton
          ref={deleteButton}
          label={t("routines.delete", { name: routine.name })}
          aria-disabled={!ready}
          onClick={() => ready && setDeleting(true)}
        >
          <TrashIcon />
        </IconButton>
      </div>
      <p className="text-fg-2 text-small">{t("routines.testNote")}</p>
      {held !== null && (
        <p id={heldId} className="text-fg-2 text-small">
          {t(held)}
        </p>
      )}
      {problem && <Problem title={problem.title} reason={problem.reason} />}
      <section
        ref={history}
        className="grid grid-cols-[minmax(0,1fr)] gap-1.5"
        aria-label={t("routines.history")}
      >
        <h3 className="font-medium text-fg-2 text-small">
          {t("routines.history")}
        </h3>
        {runs === undefined ? (
          <LoadState load={load} label="routines.historyLoading" />
        ) : (
          <RunHistory
            routine={routine}
            runs={runs}
            ready={startable}
            onOpen={(run) => actions.onOpenRun(agent, run)}
            onRunNow={(run) => void runNow(run.id)}
          />
        )}
      </section>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t("routines.deleteTitle", { name: routine.name })}
        description={t("routines.deleteDescription")}
        cancel="routines.keep"
        confirm="routines.deleteAction"
        working="dialog.removing"
        danger
        onConfirm={() => menu.deleteRoutine(agent.id, routine.id)}
        returnFocus={deleteButton}
        afterConfirm={() => afterDelete.current}
      />
    </div>
  );
}

// The runs read, newest first, or when there are none yet, when the first is.
function RunHistory({
  routine,
  runs,
  ready,
  onOpen,
  onRunNow,
}: {
  routine: Routine;
  runs: RoutineRun[];
  ready: boolean;
  onOpen: (run: RoutineRun) => void;
  onRunNow: (run: RoutineRun) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const latest = useRef(runs);
  useLayoutEffect(() => {
    latest.current = runs;
  });
  // Where focus goes as a missed time's Run now goes: the run it started, once the history shows
  // it, else the time's own line, else the history. A host sends the run and the line naming it in
  // either order (older ones the line first), and at the history's limit the run pushes the line
  // out.
  function afterRunNow(missedId: string, line: HTMLElement | null) {
    const rerun = latest.current.find(({ id }) => id === missedId)?.rerun;
    const started = latest.current.find(
      ({ id, manual, status }) =>
        id === rerun || (manual === "runNow" && status === "running"),
    );
    return (
      (started &&
        list.current?.querySelector<HTMLElement>(
          `[data-run="${started.id}"]`,
        )) ||
      (line?.isConnected ? line : null) ||
      list.current
    );
  }
  if (runs.length === 0)
    return (
      <p className="text-fg-2 text-ui">
        {routine.nextRunAt === null
          ? t("routines.noRunsPaused")
          : t("routines.noRuns", {
              next: whenOf(routine.nextRunAt, routine.timeZone),
            })}
      </p>
    );
  return (
    <ul
      ref={list}
      tabIndex={-1}
      className="grid grid-cols-[minmax(0,1fr)] gap-0.5 outline-none"
    >
      {runs.map((run) => (
        <RunLine
          key={run.id}
          run={run}
          timeZone={routine.timeZone}
          ready={ready}
          onOpen={() => onOpen(run)}
          onRunNow={() => onRunNow(run)}
          afterRunNow={(line) => afterRunNow(run.id, line)}
        />
      ))}
    </ul>
  );
}

// One run in the history, on two lines that fit the dialog: its mark, how it ended, when and how the
// member started it; then its result or why it did not run. Open the run's thread for one that
// ran, and Run now on a time that did not run until it has been run. Run now goes as the run it
// started arrives, and the line too at the history's limit: focus on either goes on
// (`afterRunNow`), so the keyboard keeps a place.
function RunLine({
  run,
  timeZone,
  ready,
  onOpen,
  onRunNow,
  afterRunNow,
}: {
  run: RoutineRun;
  timeZone: string;
  ready: boolean;
  onOpen: () => void;
  onRunNow: () => void;
  afterRunNow: (line: HTMLElement | null) => HTMLElement | null;
}) {
  const line = useRef<HTMLLIElement | null>(null);
  const runNow = useHandOnFocus(() => afterRunNow(line.current));
  const lineHandOn = useHandOnFocus(() => afterRunNow(null));
  const { ref: handLineOn } = lineHandOn;
  // Stable, as a new ref each render would detach and attach the line each time.
  const lineRef = useCallback(
    (node: HTMLLIElement | null) => {
      line.current = node;
      handLineOn(node);
    },
    [handLineOn],
  );
  const mark = {
    running: <Spinner />,
    completed: <CheckIcon />,
    failed: <ErrorIcon />,
    missed: <RoutineIcon />,
  }[run.status];
  const detail =
    run.status === "missed"
      ? t(
          run.missed === "busy"
            ? "routines.missedBusy"
            : run.missed === "waiting"
              ? "routines.missedWaiting"
              : "routines.missedReason",
        )
      : run.result;
  return (
    <li
      {...lineHandOn}
      ref={lineRef}
      data-run={run.id}
      tabIndex={-1}
      aria-label={[runWords(run), whenOf(run.at, timeZone), detail]
        .filter(Boolean)
        .join(", ")}
      className="flex min-w-0 items-start gap-2 rounded-md py-1 outline-none focus-visible:focus-ring"
    >
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className={`${quietLine} flex-wrap gap-x-1.5`}>
          {mark}
          <span className="text-fg">{runWords(run)}</span>
          <span>
            {run.until === undefined
              ? whenOf(run.at, timeZone)
              : t("routines.span", {
                  from: whenOf(run.at, timeZone),
                  to: whenOf(run.until, timeZone),
                })}
          </span>
          {run.manual && (
            <span>
              ·{" "}
              {t(
                run.manual === "runNow"
                  ? "routines.manualRunNow"
                  : "routines.manual",
              )}
            </span>
          )}
        </span>
        {detail && (
          <span className="truncate ps-5 text-fg-2 text-small">{detail}</span>
        )}
      </span>
      {run.status === "missed" && run.rerun === undefined ? (
        <button
          {...runNow}
          type="button"
          aria-disabled={!ready}
          onClick={() => ready && onRunNow()}
          className={secondaryButton}
        >
          {t("routines.runNow")}
        </button>
      ) : (
        run.threadId && (
          <IconButton label={t("routines.openRun")} onClick={onOpen}>
            <ThreadIcon />
          </IconButton>
        )
      )}
    </li>
  );
}
