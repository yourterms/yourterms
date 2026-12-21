import * as Dialog from "@radix-ui/react-dialog";
import type {
  Agent,
  McpServer,
  Model,
  ModelAlias,
  Routine,
  Skill,
} from "@yourterms/protocol";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Avatar } from "../Avatar.tsx";
import { keepFocusedInView, useShowMoreFocus } from "../focus.ts";
import { IconButton } from "../IconButton.tsx";
import {
  ChevronDownIcon,
  ChevronIcon,
  CloseIcon,
  ConnectionIcon,
  GearIcon,
  MemoryIcon,
  MoreIcon,
  MsgIcon,
  PlusIcon,
  RestoreIcon,
  RoutineIcon,
  SkillIcon,
  Spinner,
  StarIcon,
  TrashIcon,
} from "../icons.tsx";
import { dialogOverlay, primaryButton, secondaryButton } from "../look.ts";
import {
  ContextMenuOn,
  DropdownOn,
  MenuItem,
  MenuReason,
} from "../MenuParts.tsx";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";
import type { AgentMenuState, AgentMenu as Menu } from "../runner/agentMenu.ts";
import { narrowWidth } from "../Shell.tsx";
import type { AgentChange } from "../sidebar/AgentRow.tsx";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { useDialogEscape } from "../useDialogEscape.ts";
import { viewer } from "../viewer/store.ts";
import { AddServerDialog } from "./AddServerDialog.tsx";
import { LearningHistory } from "./LearningHistory.tsx";
import { type ChatActions, RoutinesTab } from "./RoutinesTab.tsx";
import {
  afterSave,
  changeOf,
  draftOf,
  type SettingsDraft,
  SettingsTab,
} from "./SettingsTab.tsx";
import {
  type Failure,
  LoadState,
  Switch,
  useCurrentRow,
  useLoad,
} from "./tabParts.tsx";

export type AgentMenuTab =
  | "settings"
  | "routines"
  | "memory"
  | "skills"
  | "history"
  | "connections";

const sections: { id: AgentMenuTab; label: MessageKey; icon: ReactNode }[] = [
  { id: "settings", label: "settings.tab", icon: <GearIcon /> },
  { id: "routines", label: "routines.tab", icon: <RoutineIcon /> },
  { id: "memory", label: "memory.tab", icon: <MemoryIcon /> },
  { id: "skills", label: "skills.tab", icon: <SkillIcon /> },
  { id: "history", label: "learning.tab", icon: <RestoreIcon /> },
  { id: "connections", label: "connections.tab", icon: <ConnectionIcon /> },
];

function routineSummary(routines: Routine[]) {
  const on = routines.filter((routine) => !routine.paused).length;
  const off = routines.length - on;
  if (!off)
    return t(on === 1 ? "agentMenu.oneOn" : "agentMenu.on", {
      count: String(on),
    });
  if (!on)
    return t(off === 1 ? "agentMenu.oneOff" : "agentMenu.off", {
      count: String(off),
    });
  return t("agentMenu.onAndOff", { on: String(on), off: String(off) });
}

// The agent's name and tabs stay in view. Below the drawer breakpoint the tabs
// run across the top and the active one scrolls into view as it takes focus.
function AgentNavigation({
  agent,
  model,
  routines,
  id,
  tab,
  onTab,
}: {
  agent: Agent;
  model: string;
  routines: Routine[] | undefined;
  id: string;
  tab: AgentMenuTab;
  onTab: (tab: AgentMenuTab, routineId?: string) => void;
}) {
  const current = useCurrentRow(tab);
  const waiting = routines?.filter((routine) => routine.waiting) ?? [];
  const narrow = useSyncExternalStore(
    (onChange) => {
      narrowWidth.addEventListener("change", onChange);
      return () => narrowWidth.removeEventListener("change", onChange);
    },
    () => narrowWidth.matches,
  );
  function show(next: AgentMenuTab, routineId?: string) {
    onTab(next, routineId);
    document.getElementById(`${id}-${next}`)?.focus();
  }

  function fact(next: AgentMenuTab, label: string, routineId?: string) {
    return (
      <button
        type="button"
        className="control link min-h-8 rounded-row px-3 text-start tabular-nums hover:bg-hover focus-visible:-outline-offset-2 max-[760px]:px-2 max-[760px]:text-balance max-[760px]:text-center"
        onClick={() => show(next, routineId)}
      >
        {label}
      </button>
    );
  }

  function onTabKey(event: KeyboardEvent<HTMLDivElement>) {
    const index = sections.findIndex((other) => other.id === tab);
    const to = {
      ArrowRight: index + 1,
      ArrowLeft: index - 1,
      ArrowDown: index + 1,
      ArrowUp: index - 1,
      Home: 0,
      End: sections.length - 1,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = sections[(to + sections.length) % sections.length];
    if (next) show(next.id);
  }

  return (
    <div className="flex min-h-0 flex-col overflow-y-auto border-line border-e bg-sidebar px-3 pt-5 pb-3 max-[760px]:grid max-[760px]:grid-cols-[auto_minmax(0,1fr)] max-[760px]:items-center max-[760px]:gap-x-2 max-[760px]:border-e-0 max-[760px]:border-b max-[760px]:p-2">
      <div className="grid min-w-0 flex-none gap-1 px-3 max-[760px]:max-w-[30vw] max-[760px]:p-0 max-[760px]:ps-2 max-[320px]:col-span-2 max-[320px]:max-w-full">
        <div className="flex min-w-0 items-center gap-2">
          {!narrow && (
            <Avatar name={agent.name} color={agent.color} kind="agent" />
          )}
          <Dialog.Title
            className="title line-clamp-2 wrap-anywhere max-[760px]:truncate"
            title={agent.name}
          >
            {agent.name}
          </Dialog.Title>
        </div>
        <Dialog.Description className="sr-only">
          {t("agentMenu.open")}
        </Dialog.Description>
        <span
          className="truncate text-fg-3 text-small max-[760px]:sr-only"
          title={model}
        >
          {model}
        </span>
        {agent.primary && (
          <span className="flex items-center gap-1 text-fg-3 text-small max-[760px]:sr-only [&>svg]:size-3">
            <StarIcon /> {t("agent.primary")}
          </span>
        )}
      </div>
      <div className="mt-2 flex flex-none flex-col empty:hidden max-[760px]:col-span-2 max-[760px]:row-start-2 max-[760px]:mt-0 max-[760px]:flex-row max-[760px]:overflow-x-auto">
        {agent.signIns > 0 && fact("connections", t("connections.needsSignIn"))}
        {routines &&
          routines.length > 0 &&
          fact("routines", routineSummary(routines))}
        {waiting.length > 0 &&
          fact(
            "routines",
            t(
              waiting.length === 1
                ? "agentMenu.oneWaiting"
                : "agentMenu.waiting",
              { count: String(waiting.length) },
            ),
            waiting[0]?.id,
          )}
      </div>
      <div
        role="tablist"
        aria-label={t("agentMenu.tabs")}
        aria-orientation={narrow ? "horizontal" : "vertical"}
        onKeyDown={onTabKey}
        className="mt-3 flex flex-none flex-col border-line border-t pt-3 max-[760px]:mt-0 max-[760px]:min-w-0 max-[760px]:flex-row max-[760px]:overflow-x-auto max-[760px]:border-0 max-[760px]:pt-0 max-[760px]:[scrollbar-width:none] max-[320px]:col-span-2"
      >
        {sections.map((each) => (
          <button
            key={each.id}
            type="button"
            role="tab"
            ref={each.id === tab ? current : undefined}
            id={`${id}-${each.id}`}
            aria-selected={each.id === tab}
            aria-controls={`${id}-panel`}
            tabIndex={each.id === tab ? 0 : -1}
            onClick={() => onTab(each.id)}
            className="control flex min-h-8 flex-none scroll-mx-2 items-center gap-2 rounded-row px-3 py-1 text-body hover:bg-hover focus-visible:-outline-offset-2 aria-selected:bg-selected aria-selected:font-medium max-[760px]:px-2"
          >
            {each.icon}
            {t(each.label)}
            {each.id === "connections" && agent.signIns > 0 && (
              <span className="ms-auto size-2 rounded-full bg-waiting">
                <span className="sr-only">{t("connections.needsSignIn")}</span>
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

// Leaving for chat asks before dropping unsaved edits, just as Escape and Close do.
export function AgentMenu({
  agent,
  tab,
  routineId,
  onTab,
  onClose,
  returnFocus,
  ready,
  state,
  menu,
  onUpdateAgent,
  models,
  aliases = [],
  modelsVerified,
  onManageModels,
  actions,
}: {
  /** The agent whose menu is open; null when it is closed. */
  agent: Agent | null;
  tab: AgentMenuTab;
  /** On the Routines tab, the routine to show opened. */
  routineId?: string;
  onTab: (tab: AgentMenuTab, routineId?: string) => void;
  onClose: () => void;
  /** Where focus goes once it closes, when its opener has no other way back, such as More. */
  returnFocus: RefObject<HTMLElement | null>;
  ready: boolean;
  state: AgentMenuState;
  menu: Menu;
  /** The host's models for the Settings tab; the last known ones until `modelsVerified`. */
  models: Model[];
  aliases?: ModelAlias[];
  modelsVerified: boolean;
  /** Resolves the changed agent, or the catalogue key of why not. */
  onUpdateAgent: (
    agentId: string,
    change: AgentChange,
  ) => Promise<Agent | MessageKey>;
  /** Opens Settings › Models over the details, focus going back to `from` when it closes. */
  onManageModels: (from: HTMLElement | null) => void;
  actions: ChatActions;
}) {
  const id = useId();
  const { fields, edit, clear, unsaved, pending, error, save } =
    useSettingsDraft(agent, state, menu, onUpdateAgent);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const editingFrom = useRef<HTMLElement | null>(null);
  function close(leave = onClose) {
    if (!unsaved) {
      clear();
      return leave();
    }
    editingFrom.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setLeaving(() => leave);
  }
  const content = useDialogEscape(() => close());
  const { onDraft } = actions;
  const ask = onDraft && ((text: string) => close(() => onDraft(text)));
  const model = models.find(({ id: modelId }) => modelId === agent?.modelId);
  const section = sections.find(({ id }) => id === tab);
  return (
    <Dialog.Root
      open={agent !== null}
      onOpenChange={(open) => !open && close()}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-40`} />
        <Dialog.Content
          ref={content}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById(`${id}-${tab}`)?.focus();
          }}
          onCloseAutoFocus={(event) => {
            const opener = returnFocus.current;
            if (!opener?.isConnected) return;
            event.preventDefault();
            opener.focus();
          }}
          className="fixed inset-x-3 top-12 bottom-3 z-50 m-auto grid max-h-[740px] max-w-[1240px] grid-cols-[220px_minmax(0,1fr)] overflow-hidden rounded-xl border border-line-strong bg-window text-fg shadow-xl max-[760px]:inset-x-2 max-[760px]:bottom-2 max-[760px]:grid-cols-[minmax(0,1fr)] short:overflow-y-auto max-[760px]:grid-rows-[auto_minmax(0,1fr)] short:max-[760px]:grid-rows-[max-content_minmax(320px,1fr)]"
        >
          {agent && (
            <>
              <AgentNavigation
                agent={agent}
                model={model?.displayName ?? agent.modelId}
                routines={state.routines[agent.id]}
                id={id}
                tab={tab}
                onTab={onTab}
              />
              <div
                id={`${id}-panel`}
                role="tabpanel"
                aria-labelledby={`${id}-${tab}`}
                className="flex min-h-0 min-w-0 flex-col"
              >
                <div className="relative grid shrink-0 gap-1 ps-6 pe-16 pt-5 pb-3 max-[760px]:ps-4 max-[760px]:pe-14 max-[760px]:pt-4 max-[320px]:px-2">
                  <h2 className="title max-[320px]:wrap-anywhere max-[320px]:pe-10">
                    {section && t(section.label)}
                  </h2>
                  {tab === "routines" && (
                    <p className="text-fg-3 text-ui">
                      {t(
                        agent.features.routines
                          ? "routines.description"
                          : "routines.disabled",
                      )}
                    </p>
                  )}
                  {!ready && (
                    <p className="text-fg-3 text-ui">
                      {t("agentMenu.unavailable")}
                    </p>
                  )}
                  <Dialog.Close asChild>
                    <IconButton
                      label={t("agentMenu.close")}
                      className="absolute end-4 top-4 max-[760px]:end-3 max-[760px]:top-3"
                    >
                      <CloseIcon />
                    </IconButton>
                  </Dialog.Close>
                </div>
                <div
                  key={tab}
                  className={
                    tab === "routines" || tab === "settings"
                      ? "min-h-0 flex-1"
                      : "min-h-0 flex-1 overflow-y-auto px-6 pb-6 max-[760px]:px-4"
                  }
                >
                  {tab === "settings" && (
                    <SettingsTab
                      key={agent.id}
                      agent={agent}
                      ready={ready}
                      menu={menu}
                      instructions={state.instructions[agent.id]}
                      draft={fields}
                      pending={pending}
                      error={error}
                      onEdit={(change) => edit(agent, change)}
                      onSave={(change) => save(agent, change)}
                      models={models}
                      aliases={aliases}
                      modelsVerified={modelsVerified}
                      onManageModels={onManageModels}
                    />
                  )}
                  {tab === "routines" && (
                    <RoutinesTab
                      catalogue={{ models, aliases, modelsVerified }}
                      key={agent.id}
                      agent={agent}
                      opened={routineId}
                      onOpen={(id) => onTab("routines", id)}
                      ready={ready}
                      menu={menu}
                      routines={state.routines[agent.id]}
                      error={state.routineErrors[agent.id]}
                      runs={state.runs}
                      moreRuns={state.moreRuns}
                      actions={{
                        onDraft: ask,
                        onOpenRun: (to, run) =>
                          close(() => actions.onOpenRun(to, run)),
                      }}
                    />
                  )}
                  {tab === "memory" && (
                    <MemoryTab
                      agent={agent}
                      ready={ready}
                      menu={menu}
                      onDraft={ask}
                    />
                  )}
                  {tab === "skills" && (
                    <SkillsTab
                      key={agent.id}
                      agent={agent}
                      ready={ready}
                      menu={menu}
                      page={state.skills[agent.id]}
                      onDraft={ask}
                    />
                  )}
                  {tab === "history" && (
                    <LearningHistory
                      key={agent.id}
                      menu={menu}
                      agentId={agent.id}
                      ready={ready}
                    />
                  )}
                  {tab === "connections" && (
                    <ConnectionsTab
                      key={agent.id}
                      agent={agent}
                      ready={ready}
                      menu={menu}
                      servers={state.servers[agent.id]}
                    />
                  )}
                </div>
              </div>
              <ConfirmDialog
                open={leaving !== null}
                onOpenChange={(open) => !open && setLeaving(null)}
                title={t("discard.title")}
                description={t("discard.description")}
                cancel="discard.keepEditing"
                confirm="discard.confirm"
                danger
                onConfirm={async () => {
                  clear();
                  leaving?.();
                  return null;
                }}
                returnFocus={editingFrom}
              />
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// A return to Settings can edit again while an earlier save is still on its way.
// Wait for its result before comparing the edits with the saved values, especially
// when the member has changed a field back to what it was before that save.
function useSettingsDraft(
  agent: Agent | null,
  state: AgentMenuState,
  menu: Menu,
  update: (agentId: string, change: AgentChange) => Promise<Agent | MessageKey>,
) {
  const [draft, setDraft] = useState<{
    agentId: string;
    fields: SettingsDraft;
    pending?: AgentChange;
    error?: MessageKey;
  } | null>(null);
  const editing = draft?.agentId === agent?.id ? draft : null;
  const unsaved =
    agent !== null &&
    editing !== null &&
    (changeOf(agent, editing.fields, state.instructions[agent.id]) !== null ||
      (editing.pending && afterSave(editing.fields, editing.pending) !== null));

  function edit(current: Agent, change: SettingsDraft) {
    // A reply can settle between the render and this keystroke. Apply only the
    // edited field to the latest draft so a completed save never becomes pending again.
    setDraft((previous) => {
      const latest = previous?.agentId === current.id ? previous : null;
      const next = { ...latest?.fields, ...change };
      if (change.features)
        next.features = { ...latest?.fields.features, ...change.features };
      const pending = latest?.pending;
      const fields = draftOf(
        current,
        next,
        state.instructions[current.id],
        pending,
      );
      return fields && { agentId: current.id, fields, pending };
    });
  }

  async function save(before: Agent, change: AgentChange) {
    const agentId = before.id;
    setDraft(
      (current) =>
        current && { agentId, fields: current.fields, pending: change },
    );
    const apply = menu.beginInstructions(agentId);
    const result = await update(agentId, change);
    if (typeof result !== "string" && change.instructions !== undefined)
      apply(change.instructions);
    setDraft((current) => {
      if (current?.pending !== change) return current;
      if (typeof result === "string") {
        // The host refused the whole change. A field put back while waiting
        // follows the host again, even if a different tab is open.
        const fields = draftOf(
          before,
          current.fields,
          state.instructions[agentId],
        );
        return fields && { agentId, fields, error: result };
      }
      const fields = afterSave(current.fields, change);
      return fields && { agentId, fields };
    });
    return result;
  }
  return {
    fields: editing?.fields ?? null,
    pending: !!editing?.pending,
    error: editing?.error,
    edit,
    clear: () => setDraft(null),
    unsaved,
    save,
  };
}

type KnowledgeProps = {
  agent: Agent;
  ready: boolean;
  menu: Menu;
  onDraft: ChatActions["onDraft"];
};

function MemoryTab({ agent, ready, menu, onDraft }: KnowledgeProps) {
  const disabled = !agent.features.memory;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3 wrap-anywhere">
      <p className="text-fg-3 text-ui">
        {t(disabled ? "memory.disabled" : "memory.description", {
          name: agent.name,
        })}
      </p>
      <div className="border-line border-y">
        <KnowledgeRow
          agent={agent}
          ready={ready}
          menu={menu}
          onDraft={disabled ? null : onDraft}
        />
      </div>
    </div>
  );
}

// Opening a row reads just that file. A request names the subject without copying the
// agent's notes or instructions into the message.
function KnowledgeRow({
  agent,
  ready,
  menu,
  skill,
  onDraft,
  children,
}: KnowledgeProps & {
  skill?: Skill;
  children?: ReactNode;
}) {
  const title = skill?.name ?? t("memory.open", { name: agent.name });
  return (
    <div className="flex items-center gap-2 py-2 max-[375px]:flex-wrap">
      <button
        type="button"
        aria-disabled={!ready}
        aria-label={skill ? t("file.open", { name: skill.name }) : undefined}
        onClick={(event) =>
          ready &&
          viewer.openKnowledge(agent, skill?.name, event.currentTarget, () =>
            menu.readKnowledge(agent.id, skill?.name),
          )
        }
        className="control flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-row px-2 py-1 text-start max-[375px]:basis-full hover:bg-hover focus-visible:-outline-offset-2 aria-disabled:text-fg-3"
      >
        <span className="grid min-w-0 flex-1 gap-1 wrap-anywhere">
          <span className="font-medium">{title}</span>
          {skill && (
            <span className="text-fg-2 text-ui">{skill.description}</span>
          )}
        </span>
        <ChevronIcon />
      </button>
      {onDraft && (
        <button
          type="button"
          className="control inline-flex h-8 max-w-[40%] shrink-0 items-center gap-2 rounded-lg max-[375px]:max-w-[calc(100%-40px)] px-2 font-medium text-cue text-ui hover:bg-hover aria-disabled:text-fg-3"
          aria-disabled={!ready}
          title={t("agentMenu.ask", { name: agent.name })}
          aria-label={
            skill
              ? t("skills.ask", { name: agent.name, skill: skill.name })
              : undefined
          }
          onClick={() =>
            ready &&
            onDraft(
              skill
                ? t("skills.editMessage", { name: skill.name })
                : t("memory.editMessage"),
            )
          }
        >
          <MsgIcon />
          <span className="truncate">
            {t("agentMenu.ask", { name: agent.name })}
          </span>
        </button>
      )}
      {children}
    </div>
  );
}

function SkillsTab({
  agent,
  ready,
  menu,
  page,
  onDraft: ask,
}: KnowledgeProps & {
  page: AgentMenuState["skills"][string] | undefined;
}) {
  const disabled = !agent.features.skills;
  const onDraft = disabled ? null : ask;
  const load = useLoad(() => menu.loadSkills(agent.id), agent.id);
  const [loadingMore, setLoadingMore] = useState(false);
  const { skills, next } = page ?? {};
  const [error, setError] = useState<MessageKey | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLParagraphElement>(null);
  const rows = useRef<HTMLUListElement>(null);
  const empty = useRef<HTMLParagraphElement>(null);
  const moreFocus = useShowMoreFocus(rows, empty);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3 wrap-anywhere">
      <p ref={list} tabIndex={-1} className="text-fg-3 text-ui outline-none">
        {t(disabled ? "skills.disabled" : "skills.description", {
          name: agent.name,
        })}
      </p>
      {onDraft && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            aria-disabled={!ready}
            onClick={() => ready && onDraft(t("skills.newMessage"))}
            className={secondaryButton}
          >
            <PlusIcon />
            {t("skills.new")}
          </button>
          <span className="text-fg-2 text-small">{t("skills.newHint")}</span>
        </div>
      )}
      {skills === undefined ? (
        <LoadState load={load} label="skills.loading" />
      ) : skills.length === 0 && !next ? (
        <p ref={empty} tabIndex={-1} className="text-fg-2">
          {t("skills.empty")}
        </p>
      ) : (
        <ul
          ref={rows}
          tabIndex={-1}
          className="grid grid-cols-[minmax(0,1fr)] divide-y divide-line border-line border-y"
        >
          {skills.map((skill) => (
            <li key={skill.name}>
              <KnowledgeRow
                agent={agent}
                ready={ready}
                menu={menu}
                skill={skill}
                onDraft={onDraft}
              >
                <IconButton
                  label={t("skills.remove", { name: skill.name })}
                  aria-disabled={!ready}
                  onClick={(event) => {
                    if (!ready) return;
                    // Kept for Keep skill, which gives focus back to it.
                    removeButton.current = event.currentTarget;
                    setRemoving(skill.name);
                  }}
                >
                  <TrashIcon />
                </IconButton>
              </KnowledgeRow>
            </li>
          ))}
        </ul>
      )}
      {next && (
        <div
          ref={error ? keepFocusedInView : undefined}
          className="grid justify-items-start gap-3"
        >
          {error && <Problem title="agentMenu.loadFailed" reason={error} />}
          <button
            key={next}
            {...moreFocus}
            type="button"
            className={secondaryButton}
            aria-disabled={!ready || loadingMore}
            onClick={async () => {
              if (!ready || loadingMore) return;
              setLoadingMore(true);
              setError(null);
              setError(await menu.loadSkills(agent.id, next));
              setLoadingMore(false);
            }}
          >
            {loadingMore && <Spinner />}
            {t("skills.more")}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("skills.removeTitle", { name: removing ?? "" })}
        description={t("skills.removeDescription", { agent: agent.name })}
        cancel="skills.keep"
        confirm="skills.removeAction"
        working="dialog.removing"
        danger
        onConfirm={() => menu.removeSkill(agent.id, removing ?? "")}
        returnFocus={removeButton}
        afterConfirm={() => list.current}
      />
    </div>
  );
}

// Connections: a line on what they are and Add connection… at the head, then each MCP server,
// oldest first, with its address or command, its state, Sign in when it needs it, Tools, which
// opens its tools' switches under the row, and More actions with Remove, which asks first.
function ConnectionsTab({
  agent,
  ready,
  menu,
  servers,
}: {
  agent: Agent;
  ready: boolean;
  menu: Menu;
  servers: McpServer[] | undefined;
}) {
  const load = useLoad(() => menu.loadServers(agent.id), agent.id);
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 basis-64 text-fg-3 text-ui">
          {t("connections.description")}
        </p>
        <button
          ref={addButton}
          type="button"
          aria-disabled={!ready}
          onClick={() => ready && setAdding(true)}
          className={secondaryButton}
        >
          {t("connections.add")}
        </button>
      </div>
      <AddServerDialog
        open={adding}
        onOpenChange={setAdding}
        agent={agent}
        proposal={null}
        menu={menu}
        onAdded={() => {}}
        returnFocus={addButton}
      />
      {servers === undefined ? (
        <LoadState load={load} label="connections.loading" />
      ) : servers.length === 0 ? (
        <p className="text-fg-2">{t("connections.empty")}</p>
      ) : (
        <ul className="grid gap-2">
          {servers.map((server) => (
            <ServerRow
              key={server.id}
              server={server}
              ready={ready}
              menu={menu}
              afterRemove={addButton}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** How a server stands: Connected with its tools, Sign-in required, or Couldn't connect with why. */
function serverState(server: McpServer): string {
  switch (server.state) {
    case "connected":
      return t(
        server.tools.length === 1
          ? "connections.connectedOneTool"
          : "connections.connectedTools",
        {
          count: String(server.tools.length),
        },
      );
    case "needs_sign_in":
      return t("connections.needsSignIn");
    case "failed":
      return server.error
        ? `${t("connections.failed")} · ${server.error}`
        : t("connections.failed");
  }
}

function ServerRow({
  server,
  ready,
  menu,
  afterRemove,
}: {
  server: McpServer;
  ready: boolean;
  menu: Menu;
  /** Where focus goes once the server is removed and its row with it. */
  afterRemove: RefObject<HTMLElement | null>;
}) {
  const [signingIn, setSigningIn] = useState(false);
  const [removing, setRemoving] = useState(false);
  const actions = useRef<HTMLButtonElement>(null);
  const reason = useId();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const { transport } = server;

  async function act(
    title: MessageKey,
    action: () => Promise<MessageKey | null>,
  ) {
    setError(null);
    const failed = await action();
    if (failed) setError({ title, reason: failed });
  }

  const items = (
    <>
      {!ready && (
        <MenuReason id={reason}>{t("agentMenu.unavailable")}</MenuReason>
      )}
      <MenuItem
        danger
        waits={!ready}
        reason={reason}
        onSelect={() => setRemoving(true)}
      >
        <TrashIcon />
        {t("connections.removeItem")}
      </MenuItem>
    </>
  );
  // Its menu from its ⋮, and from right-click or Shift+F10 on the connection, as VS Code opens an
  // object's menu on right-click; a right-click on its selected address keeps Copy.
  return (
    <ContextMenuOn items={items}>
      <li className="grid gap-2 rounded-xl border border-line-strong px-3 py-3">
        <div className="flex items-center gap-2">
          <div className="grid min-w-0 flex-1 gap-1">
            <span className="truncate font-semibold">{server.name}</span>
            <span className="select-text truncate font-mono text-fg-2 text-small">
              {transport.type === "http"
                ? transport.url
                : [transport.command, ...transport.args].join(" ")}
            </span>
            <span className="select-text text-fg-2 text-small">
              {serverState(server)}
            </span>
          </div>
          {server.state === "needs_sign_in" && (
            <button
              type="button"
              aria-disabled={!ready || signingIn}
              onClick={async () => {
                if (!ready || signingIn) return;
                setSigningIn(true);
                await act("connections.changeFailed", () =>
                  menu.signIn(server.agentId, server.id, "connections"),
                );
                setSigningIn(false);
              }}
              className={primaryButton}
            >
              {signingIn && <Spinner />}
              {t("connections.signIn")}
            </button>
          )}
          {server.tools.length > 0 && (
            <button
              type="button"
              aria-expanded={toolsOpen}
              onClick={() => setToolsOpen(!toolsOpen)}
              className="control inline-flex h-8 flex-none items-center gap-2 rounded-lg px-3 font-semibold text-ui hover:bg-hover aria-expanded:[&>svg]:rotate-180 [&>svg]:transition-transform [&>svg]:duration-150"
            >
              {t("connections.tools")}
              <ChevronDownIcon />
            </button>
          )}
          <DropdownOn
            trigger={
              <IconButton
                ref={actions}
                label={t("connections.actions", { name: server.name })}
                className="[&>svg]:rotate-90"
              >
                <MoreIcon />
              </IconButton>
            }
            items={items}
          />
        </div>
        {signingIn && (
          <p className="text-fg-2 text-small">{t("connections.signingIn")}</p>
        )}
        <ConfirmDialog
          open={removing}
          onOpenChange={setRemoving}
          title={t("connections.removeTitle", { name: server.name })}
          description={t("connections.removeDescription")}
          cancel="connections.keep"
          confirm="connections.removeAction"
          working="dialog.removing"
          danger
          onConfirm={() => menu.removeServer(server.agentId, server.id)}
          returnFocus={actions}
          afterConfirm={() => afterRemove.current}
        />
        {error && <Problem title={error.title} reason={error.reason} />}
        {toolsOpen && (
          <ul
            aria-label={t("connections.tools")}
            className="grid gap-1 border-line border-t pt-2"
          >
            {server.tools.map((tool) => (
              <li key={tool.name} className="flex items-center gap-3 py-1">
                <div className="grid min-w-0 flex-1">
                  <span className="truncate font-mono text-ui">
                    {tool.name}
                  </span>
                  {tool.description && (
                    <span className="line-clamp-2 text-fg-2 text-small">
                      {tool.description}
                    </span>
                  )}
                </div>
                <Switch
                  label={tool.name}
                  on={tool.enabled}
                  disabled={!ready}
                  onChange={(enabled) =>
                    act("connections.changeFailed", () =>
                      menu.setTool(server.id, tool.name, enabled),
                    )
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </li>
    </ContextMenuOn>
  );
}
