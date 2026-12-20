import type {
  Agent,
  Model,
  ModelAlias,
  Routine,
  RoutineRun,
} from "@yourterms/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { IconButton } from "../IconButton.tsx";
import {
  CheckIcon,
  ErrorIcon,
  MoreIcon,
  PencilIcon,
  RoutineIcon,
  Spinner,
  TrashIcon,
} from "../icons.tsx";
import { quietLine, secondaryButton, workLine } from "../look.ts";
import { DropdownOn, MenuItem } from "../MenuParts.tsx";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";
import { runLine, runState } from "../routineRuns.ts";
import type { AgentMenuState, AgentMenu as Menu } from "../runner/agentMenu.ts";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { ModelField, ModelPicker, selectionLabel } from "./ModelPicker.tsx";
import { sameSelection } from "./models.ts";
import {
  type Failure,
  LoadState,
  Switch,
  useCurrentRow,
  useLoad,
} from "./tabParts.tsx";

/** What the Routines tab asks of the window: Edit's message and a run's thread. */
export type RoutineActions = {
  /** Starts a message to the agent in its chat that begins "Edit your routine:". */
  onEdit: (agent: Agent, routine: Routine) => void;
  /** Opens the routine's thread at the run beside the agent's chat. */
  onOpenRun: (agent: Agent, run: RoutineRun) => void;
};

/**
 * A routine's time, as its row and history say it, in the routine's own time zone: "Mon 30 Nov,
 * 9:00".
 */
function whenOf(at: number, timeZone: string, short = false): string {
  const date = new Date(at);
  const day = date.toLocaleDateString("en-GB", {
    timeZone,
    weekday: "short",
    ...(!short && { day: "numeric", month: "short" }),
  });
  const time = date
    .toLocaleTimeString("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
    })
    .replace(/^0/, "");
  return `${day}${short ? " " : ", "}${time}`;
}

// Open the routine named by Activity or the oldest one. Only the selected
// routine loads its runs, and the list stays in place while they scroll.
type Catalogue = {
  models: Model[];
  aliases: ModelAlias[];
  modelsVerified: boolean;
};

export function RoutinesTab({
  catalogue,
  agent,
  opened,
  ready,
  menu,
  routines,
  error = null,
  runs,
  moreRuns,
  actions,
}: {
  agent: Agent;
  catalogue: Catalogue;
  /** The routine shown opened at first, as a failure's Activity row names it. */
  opened?: string | undefined;
  ready: boolean;
  menu: Menu;
  routines: Routine[] | undefined;
  error: MessageKey | null | undefined;
  runs: AgentMenuState["runs"];
  moreRuns: AgentMenuState["moreRuns"];
  actions: RoutineActions;
}) {
  useEffect(() => menu.watchRoutines(agent.id), [menu, agent.id]);
  const [open, setOpen] = useState<string | null>(opened ?? null);
  const list = useRef<HTMLDivElement>(null);
  const active = routines?.find(({ id }) => id === open) ?? routines?.[0];
  const details = useId();
  const current = useCurrentRow(active?.id);
  if (!routines || !active)
    return (
      <div
        ref={list}
        tabIndex={-1}
        className="grid gap-1 border-line border-t px-6 py-4 outline-none max-[760px]:px-4"
      >
        {!routines ? (
          <LoadState
            load={{ error, retry: () => void menu.loadRoutines(agent.id) }}
            label="routines.loading"
          />
        ) : (
          <>
            <p className="font-semibold">{t("routines.empty")}</p>
            {agent.features?.routines !== false && (
              <p className="text-fg-3 text-ui">
                {t("routines.emptyHint", { name: agent.name })}
              </p>
            )}
          </>
        )}
      </div>
    );

  return (
    <div className="grid h-full grid-cols-[248px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] border-line border-t max-[960px]:grid-cols-[minmax(0,1fr)] max-[960px]:grid-rows-[auto_minmax(0,1fr)]">
      <div
        ref={list}
        tabIndex={-1}
        className="flex flex-col overflow-y-auto border-line border-e p-3 outline-none max-[960px]:flex-row max-[960px]:overflow-x-auto max-[960px]:border-e-0 max-[960px]:border-b max-[960px]:px-1 max-[960px]:py-2 max-[960px]:[scrollbar-width:none]"
      >
        {routines.map((routine) => (
          <button
            key={routine.id}
            ref={routine.id === active.id ? current : undefined}
            type="button"
            aria-current={routine.id === active.id}
            aria-controls={details}
            onClick={() => setOpen(routine.id)}
            className="control flex min-h-8 flex-none scroll-mx-2 items-center gap-2 rounded-row px-3 py-1 text-start hover:bg-hover focus-visible:-outline-offset-2 aria-[current=true]:bg-selected aria-[current=true]:font-medium max-[960px]:max-w-60 max-[960px]:px-2"
          >
            <span className="min-w-0 flex-1 truncate">{routine.name}</span>
            <span className="sr-only">{routineState(agent, routine)}</span>
            <span
              aria-hidden="true"
              className="flex-none font-normal text-fg-3 text-small tabular-nums"
            >
              {routine.paused || agent.archived
                ? t("routines.off")
                : routine.nextRunAt === null
                  ? t("routines.on")
                  : whenOf(routine.nextRunAt, routine.timeZone, true)}
            </span>
          </button>
        ))}
      </div>
      <div
        id={details}
        key={active.id}
        className="overflow-y-auto px-6 pt-5 pb-6 max-[760px]:p-4"
      >
        <RoutineDetails
          catalogue={catalogue}
          agent={agent}
          routine={active}
          ready={ready}
          menu={menu}
          runs={runs[active.id]}
          more={moreRuns[active.id] ?? false}
          actions={actions}
          afterDelete={list}
        />
      </div>
    </div>
  );
}

/** Why a time did not run, in the history's words. */
const MISSED: Record<NonNullable<RoutineRun["missed"]>, MessageKey> = {
  off: "routines.missedReason",
  busy: "routines.missedBusy",
  waiting: "routines.missedWaiting",
  archived: "routines.missedArchived",
  signIn: "routines.missedSignIn",
};

/**
 * A routine's own line in its agent's chat, worded from the routine as it is now: its
 * name and its row's state ("Open invoices · Every Monday at 9:00 · Failing (2 in a row)"), that it
 * was deleted, or its name alone while the host has not listed the routines.
 */
export function routineLineWords(
  agent: Agent,
  routines: Routine[] | null,
  routineId: string,
): string {
  if (routines === null) return t("routines.line");
  const routine = routines.find(({ id }) => id === routineId);
  return routine === undefined
    ? t("routines.lineDeleted")
    : `${routine.name} · ${routineState(agent, routine)}`;
}

/**
 * When the routine runs, in its row's words: paused while its agent is archived, worded
 * from the agent's state, paused by the member, waiting on a card, held while a connection
 * of the agent needs a sign-in, failing, out of scheduled runs once its one time has passed,
 * or its next time, in the routine's own zone.
 */
function routineState(agent: Agent, routine: Routine): string {
  const when = routine.when;
  if (agent.archived)
    return t("routines.whenArchived", { when, name: agent.name });
  if (routine.paused) return t("routines.whenPaused", { when });
  if (routine.waiting) return t("routines.whenWaiting", { when });
  if (agent.signIns > 0) return t("routines.whenSignIn", { when });
  if (routine.failing === 1) return t("routines.whenFailed", { when });
  if (routine.failing)
    return t("routines.whenFailing", { when, count: String(routine.failing) });
  if (routine.finished) return t("routines.whenFinished", { when });
  return routine.nextRunAt === null
    ? when
    : t("routines.whenNext", {
        when,
        next: whenOf(routine.nextRunAt, routine.timeZone),
      });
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

function RoutineModel({
  agent,
  routine,
  ready,
  menu,
  catalogue: { models, aliases, modelsVerified },
}: {
  agent: Agent;
  routine: Routine;
  ready: boolean;
  menu: Menu;
  catalogue: Catalogue;
}) {
  const modelLabel = useId();
  const selection = routine.selection ?? agent;
  const current = routine.threadSelection ?? selection;
  return (
    <div className="grid min-w-0 justify-items-start gap-1 py-3">
      <dt id={modelLabel} className="font-medium">
        {t("settings.model")}
        {!routine.selection && ` · ${t("modelPicker.routineDefault")}`}
      </dt>
      <dd className="grid min-w-0 max-w-full gap-1">
        <ModelPicker
          value={routine.selection ?? null}
          kept={selection.modelId}
          models={models}
          aliases={aliases}
          from={[selection, current]}
          note={t("modelPicker.routine")}
          inherit={{
            selection: agent,
            onPick: () => menu.setRoutineModel(routine.id, null),
          }}
          onChange={(choice) => menu.setRoutineModel(routine.id, choice)}
        >
          <ModelField
            model={models.find(({ id }) => id === selection.modelId)}
            alias={aliases.find(({ id }) => id === selection.aliasId)}
            selection={selection}
            valueId={`${modelLabel}-value`}
            disabled={!ready || !modelsVerified}
            aria-labelledby={modelLabel}
            aria-describedby={`${modelLabel}-value`}
            className="min-w-0 w-72 max-w-full"
          />
        </ModelPicker>
        {!sameSelection(selection, current) && (
          <p className="text-fg-2 text-small">
            {t("modelPicker.routineThread", {
              selection: selectionLabel(current, models, aliases),
            })}
          </p>
        )}
      </dd>
    </div>
  );
}

// A routine opened: its instruction and when it runs, then Pause or Resume, Test, Edit and Delete
// routine, then its run history, read as it opens and kept current from `routine/updated`.
function RoutineDetails({
  catalogue,
  agent,
  routine,
  ready,
  menu,
  runs,
  more,
  actions,
  afterDelete,
}: {
  agent: Agent;
  catalogue: Catalogue;
  routine: Routine;
  ready: boolean;
  menu: Menu;
  runs: RoutineRun[] | undefined;
  more: boolean;
  actions: RoutineActions;
  afterDelete: React.RefObject<HTMLElement | null>;
}) {
  const load = useLoad(
    () => menu.loadRuns(routine.id),
    `${routine.id} ${ready}`,
  );
  const [testing, setTesting] = useState<string | null>(null);
  const [problem, setProblem] = useState<Failure | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [changing, setChanging] = useState(false);
  async function pause(paused: boolean) {
    setProblem(null);
    setChanging(true);
    const failed = await menu.pauseRoutine(routine.id, paused);
    setChanging(false);
    if (failed) setProblem({ title: "routines.changeFailed", reason: failed });
  }
  const deleteButton = useRef<HTMLButtonElement>(null);
  const history = useRef<HTMLElement>(null);
  const running =
    runs?.some(({ status }) => status === "running") ??
    routine.lastRun?.status === "running";
  const held = heldBy(routine);
  const startable = ready && !running && held === null;
  const canChange = ready && !changing;
  const showMore =
    more && ready ? () => menu.loadMoreRuns(routine.id) : undefined;
  const heldId = useId();
  // Test says Running… until the run it started ends, as Grok Bot's.
  const tested =
    testing !== null &&
    runs?.find(({ id }) => id === testing)?.status === "running";

  // Test, or Run now on the missed line `missedRunId`, whose button then goes: focus moves to the
  // line of the run it started, so the keyboard keeps a place.
  async function runNow(missedRunId?: string) {
    setProblem(null);
    const run = await menu.runRoutine(routine.id, missedRunId);
    if (typeof run === "string")
      return setProblem({ title: "routines.testFailed", reason: run });
    if (run.status === "running") setTesting(run.id);
    if (missedRunId === undefined) return;
    await new Promise(requestAnimationFrame);
    history.current
      ?.querySelector<HTMLElement>(`[data-run="${run.id}"]`)
      ?.focus();
  }

  return (
    <div className="grid min-w-0 gap-2 wrap-anywhere">
      <div className="flex flex-wrap items-center gap-2">
        <div className="grid min-w-0 flex-1 basis-44 gap-1">
          <h3 className="title">{routine.name}</h3>
          <p className="text-fg-3 text-ui tabular-nums">
            {routineState(agent, routine)}
          </p>
        </div>
        <div className="flex items-center gap-2 text-fg-2 text-small">
          <Switch
            label={t("routines.active", { name: routine.name })}
            on={!routine.paused}
            disabled={!canChange}
            onChange={(on) => void pause(!on)}
          />
          {t(routine.paused ? "routines.off" : "routines.on")}
        </div>
        <div className="flex items-center gap-2">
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
          {agent.features?.routines !== false && (
            <button
              type="button"
              aria-disabled={!ready}
              onClick={() => ready && actions.onEdit(agent, routine)}
              className={secondaryButton}
            >
              <PencilIcon />
              {t("routines.edit")}
            </button>
          )}
          <DropdownOn
            trigger={
              <IconButton
                ref={deleteButton}
                label={t("routines.actions", { name: routine.name })}
                className="rounded-lg border border-line-strong [&>svg]:rotate-90"
              >
                <MoreIcon />
              </IconButton>
            }
            items={
              <>
                <MenuItem
                  waits={!canChange}
                  onSelect={() => void pause(!routine.paused)}
                >
                  <RoutineIcon />
                  {t(routine.paused ? "routines.resume" : "routines.pause")}
                </MenuItem>
                <MenuItem
                  danger
                  waits={!ready}
                  onSelect={() => setDeleting(true)}
                >
                  <TrashIcon />
                  {t("routines.deleteAction")}
                </MenuItem>
              </>
            }
          />
        </div>
      </div>
      <p className="text-end text-fg-3 text-ui max-[760px]:text-start">
        {t("routines.testNote")}
      </p>
      {held !== null && (
        <p id={heldId} className="text-fg-2 text-small">
          {t(held)}
        </p>
      )}
      {problem && <Problem title={problem.title} reason={problem.reason} />}
      <RoutineSchedule routine={routine} />
      <dl>
        <RoutineModel
          agent={agent}
          ready={ready}
          routine={routine}
          catalogue={catalogue}
          menu={menu}
        />
      </dl>
      <section
        ref={history}
        className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-2"
        aria-label={t("routines.history")}
      >
        <h3 className="border-line border-b pb-2 font-semibold">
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
            more={showMore}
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
        afterConfirm={afterDelete}
      />
    </div>
  );
}

function RoutineSchedule({ routine }: { routine: Routine }) {
  return (
    <dl className="my-1 divide-y divide-line border-line border-y">
      <div className="grid gap-1 py-3">
        <dt className="font-medium">{t("routines.instruction")}</dt>
        <dd className="select-text whitespace-pre-wrap text-prose">
          {routine.instruction}
        </dd>
      </div>
      <div className="flex justify-between gap-2 py-3 max-[760px]:flex-col max-[760px]:gap-1">
        <dt className="flex-none font-medium">{t("routines.whenToRun")}</dt>
        <dd className="text-end tabular-nums max-[760px]:text-start">
          {t("routines.whenZone", {
            when: routine.when,
            zone: routine.timeZone,
          })}
        </dd>
      </div>
      <div className="flex justify-between gap-2 py-3 max-[760px]:flex-col max-[760px]:gap-1">
        <dt className="flex-none font-medium">{t("routines.reports")}</dt>
        <dd className="text-end max-[760px]:text-start">
          {t(
            routine.report === "every"
              ? "routines.reportsEvery"
              : "routines.reportsAttention",
          )}
        </dd>
      </div>
    </dl>
  );
}

// The runs read, newest first, a page of 20 at a time with Show more under them while older ones
// follow (as Claude's scheduled tasks), or when there are none yet, when the first is.
function RunHistory({
  routine,
  runs,
  ready,
  onOpen,
  onRunNow,
  more,
}: {
  routine: Routine;
  runs: RoutineRun[];
  ready: boolean;
  onOpen: (run: RoutineRun) => void;
  onRunNow: (run: RoutineRun) => void;
  /** Show more, while older runs follow: resolves why not, or null. */
  more: (() => Promise<MessageKey | null>) | undefined;
}) {
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<MessageKey | null>(null);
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
  async function showMore(load: () => Promise<MessageKey | null>) {
    setLoading(true);
    setFailed(await load());
    setLoading(false);
  }
  return (
    <>
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-1">
        {runs.map((run) => (
          <RunLine
            key={run.id}
            run={run}
            timeZone={routine.timeZone}
            ready={ready}
            onOpen={() => onOpen(run)}
            onRunNow={() => onRunNow(run)}
          />
        ))}
      </ul>
      {failed && <Problem title="routines.moreFailed" reason={failed} />}
      {more && (
        <button
          type="button"
          aria-disabled={loading}
          onClick={() => !loading && void showMore(more)}
          className={`${workLine} justify-self-start`}
        >
          {loading && <Spinner />}
          {t("routines.showMore")}
        </button>
      )}
    </>
  );
}

// One run in the history, on two lines that fit the dialog: its mark, how it stands, when and how
// the member started it; then the first line of its result, or how it ended or why it did not run
// (`runLine`). A run that ran opens its thread from its line, and a time that did not run
// has Run now until it has been run.
function RunLine({
  run,
  timeZone,
  ready,
  onOpen,
  onRunNow,
}: {
  run: RoutineRun;
  timeZone: string;
  ready: boolean;
  onOpen: () => void;
  onRunNow: () => void;
}) {
  const mark = {
    running: <Spinner />,
    completed: <CheckIcon />,
    failed: <ErrorIcon />,
    missed: <RoutineIcon />,
  }[run.status];
  const detail =
    run.status === "missed" ? t(MISSED[run.missed ?? "off"]) : runLine(run);
  const label = [runState(run), whenOf(run.at, timeZone), detail]
    .filter(Boolean)
    .join(", ");
  const lines = (
    <span className="grid min-w-0 flex-1 gap-1">
      <span className={`${quietLine} flex-wrap gap-x-2 tabular-nums`}>
        {mark}
        <span className="text-fg">{runState(run)}</span>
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
  );
  return (
    <li
      data-run={run.id}
      tabIndex={-1}
      aria-label={label}
      className="flex min-w-0 items-start gap-2 rounded-row py-1 outline-none focus-visible:focus-ring"
    >
      {run.threadId ? (
        <button
          type="button"
          onClick={onOpen}
          aria-label={t("routines.openRunLine", { line: label })}
          className="control -mx-1 -my-0.5 grid min-w-0 flex-1 rounded-row px-1 py-0.5 text-start hover:bg-hover"
        >
          {lines}
        </button>
      ) : (
        lines
      )}
      {run.status === "missed" && run.rerun === undefined && (
        <button
          type="button"
          aria-disabled={!ready}
          onClick={() => ready && onRunNow()}
          className={secondaryButton}
        >
          {t("routines.runNow")}
        </button>
      )}
    </li>
  );
}
