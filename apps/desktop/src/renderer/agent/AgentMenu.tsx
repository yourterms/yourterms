import * as Dialog from "@radix-ui/react-dialog";
import {
  type Agent,
  MAX_FILE_BYTES,
  MAX_MEMORY_LENGTH,
  type McpServer,
  type Model,
  type ModelAlias,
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
import { toBase64 } from "../chat/Files.tsx";
import { IconButton } from "../IconButton.tsx";
import {
  ChevronDownIcon,
  CloseIcon,
  ConnectionIcon,
  GearIcon,
  MemoryIcon,
  MoreIcon,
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
import { AddServerDialog } from "./AddServerDialog.tsx";
import { LearningHistory } from "./LearningHistory.tsx";
import { type RoutineActions, RoutinesTab } from "./RoutinesTab.tsx";
import {
  afterSave,
  changeOf,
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

// The agent's name and tabs stay in view. Below the drawer breakpoint the tabs
// run across the top and the active one scrolls into view as it takes focus.
function AgentNavigation({
  agent,
  model,
  id,
  tab,
  onTab,
}: {
  agent: Agent;
  model: string;
  id: string;
  tab: AgentMenuTab;
  onTab: (tab: AgentMenuTab) => void;
}) {
  const current = useCurrentRow(tab);
  const narrow = useSyncExternalStore(
    (onChange) => {
      narrowWidth.addEventListener("change", onChange);
      return () => narrowWidth.removeEventListener("change", onChange);
    },
    () => narrowWidth.matches,
  );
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
    if (!next) return;
    onTab(next.id);
    event.currentTarget
      .querySelector<HTMLElement>(`[data-tab="${next.id}"]`)
      ?.focus();
  }

  return (
    <div className="flex min-h-0 flex-col overflow-y-auto border-line border-e bg-sidebar px-3 pt-5 pb-3 max-[760px]:flex-row max-[760px]:items-center max-[760px]:gap-2 max-[760px]:border-e-0 max-[760px]:border-b max-[760px]:p-2 max-[320px]:flex-wrap">
      <div className="mb-3 grid min-w-0 gap-1 border-line border-b px-3 pb-3 max-[760px]:mb-0 max-[760px]:max-w-1/3 max-[760px]:flex-none max-[760px]:border-0 max-[760px]:p-0 max-[760px]:ps-2 max-[320px]:max-w-full">
        <Dialog.Title className="title truncate">{agent.name}</Dialog.Title>
        <Dialog.Description className="sr-only">
          {t("agentMenu.open")}
        </Dialog.Description>
        <span className="truncate text-fg-3 text-small max-[760px]:sr-only">
          {model}
        </span>
        {agent.primary && (
          <span className="flex items-center gap-1 text-fg-3 text-small max-[760px]:sr-only [&>svg]:size-3">
            <StarIcon /> {t("agent.primary")}
          </span>
        )}
      </div>
      <div
        role="tablist"
        aria-label={t("agentMenu.tabs")}
        aria-orientation={narrow ? "horizontal" : "vertical"}
        onKeyDown={onTabKey}
        className="flex flex-col max-[760px]:min-w-0 max-[760px]:flex-row max-[760px]:overflow-x-auto max-[760px]:[scrollbar-width:none] max-[320px]:w-full"
      >
        {sections.map((each) => (
          <button
            key={each.id}
            type="button"
            role="tab"
            data-tab={each.id}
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

// Escape, Close and following a routine into chat all ask before dropping
// unsaved edits, even when they belong to a different tab.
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
  routineActions,
}: {
  /** The agent whose menu is open; null when it is closed. */
  agent: Agent | null;
  tab: AgentMenuTab;
  /** On the Routines tab, the routine to show opened. */
  routineId?: string;
  onTab: (tab: AgentMenuTab) => void;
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
  /** Edit and a run's thread, which close the details and go to the agent's chat. */
  routineActions: RoutineActions;
}) {
  const id = useId();
  const { editing, setDraft, memoryEdit, setMemoryDraft, unsaved, clear } =
    useDrafts(agent, state);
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
                        { name: agent.name },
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
                      draft={editing}
                      onDraft={(next) =>
                        setDraft({ ...next, agentId: agent.id })
                      }
                      onSaved={(saved) =>
                        setDraft((current) => {
                          if (current?.agentId !== agent.id) return current;
                          const left = afterSave(current, saved);
                          return left && { ...left, agentId: agent.id };
                        })
                      }
                      onSave={(change) => onUpdateAgent(agent.id, change)}
                      models={models}
                      aliases={aliases}
                      modelsVerified={modelsVerified}
                      onManageModels={onManageModels}
                    />
                  )}
                  {tab === "routines" && (
                    <RoutinesTab
                      catalogue={{ models, aliases, modelsVerified }}
                      key={`${agent.id} ${routineId}`}
                      agent={agent}
                      opened={routineId}
                      ready={ready}
                      menu={menu}
                      routines={state.routines[agent.id]}
                      error={state.routineErrors[agent.id]}
                      runs={state.runs}
                      moreRuns={state.moreRuns}
                      actions={{
                        onEdit: (to, routine) =>
                          close(() => routineActions.onEdit(to, routine)),
                        onOpenRun: (to, run) =>
                          close(() => routineActions.onOpenRun(to, run)),
                      }}
                    />
                  )}
                  {tab === "memory" && (
                    <MemoryTab
                      key={agent.id}
                      agent={agent}
                      ready={ready}
                      saved={state.memory[agent.id]}
                      draft={memoryEdit}
                      onDraft={(text) =>
                        setMemoryDraft(
                          text === null ? null : { agentId: agent.id, text },
                        )
                      }
                      // Only the text that was saved goes: an edit typed meanwhile stays.
                      onSaved={(text) =>
                        setMemoryDraft((current) =>
                          current?.agentId === agent.id && current.text === text
                            ? null
                            : current,
                        )
                      }
                      menu={menu}
                    />
                  )}
                  {tab === "skills" && (
                    <SkillsTab
                      key={agent.id}
                      agent={agent}
                      ready={ready}
                      menu={menu}
                      page={state.skills[agent.id]}
                    />
                  )}
                  {tab === "history" && (
                    <LearningHistory
                      key={agent.id}
                      menu={menu}
                      agentId={agent.id}
                      ready={ready}
                      dirty={
                        memoryEdit !== null &&
                        memoryEdit !== state.memory[agent.id]
                      }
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

// The Settings and Memory tabs' unsaved edits of the agent shown, kept by the details so they
// outlive a switch of tabs, and whether either changes anything.
function useDrafts(agent: Agent | null, state: AgentMenuState) {
  const [draft, setDraft] = useState<
    (SettingsDraft & { agentId: string }) | null
  >(null);
  const [memoryDraft, setMemoryDraft] = useState<{
    agentId: string;
    text: string;
  } | null>(null);
  const editing = draft?.agentId === agent?.id ? draft : null;
  const memoryEdit =
    memoryDraft?.agentId === agent?.id ? (memoryDraft?.text ?? null) : null;
  const unsaved =
    agent !== null &&
    ((editing !== null &&
      changeOf(agent, editing, state.instructions[agent.id]) !== null) ||
      (memoryEdit !== null && memoryEdit !== state.memory[agent.id]));
  return {
    editing,
    setDraft,
    memoryEdit,
    setMemoryDraft,
    unsaved,
    clear: () => {
      setDraft(null);
      setMemoryDraft(null);
    },
  };
}

// Memory: the whole MEMORY.md in one field, up to the protocol's 4,000 characters, with Save.
// Saving replaces the file, so the last write wins, which the tab says.
function MemoryTab({
  agent,
  ready,
  saved,
  draft,
  onDraft,
  onSaved,
  menu,
}: {
  agent: Agent;
  ready: boolean;
  /** The memory as last read or saved; undefined until read. */
  saved: string | undefined;
  /** The member's edit, which the details keep; null while it is the saved text. */
  draft: string | null;
  onDraft: (text: string | null) => void;
  /** `text` was saved, which clears the edit unless it changed since. */
  onSaved: (text: string) => void;
  menu: Menu;
}) {
  const load = useLoad(() => menu.loadMemory(agent.id), agent.id);
  const field = useId();
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<MessageKey | "saved" | null>(null);
  const text = draft ?? saved ?? "";
  const changed = draft !== null && draft !== saved;
  const canSave = ready && changed && !saving;

  if (saved === undefined)
    return <LoadState load={load} label="memory.loading" />;
  return (
    <form
      className="flex h-full flex-col gap-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!canSave) return;
        setSaving(true);
        const failed = await menu.saveMemory(agent.id, text);
        setSaving(false);
        setResult(failed ?? "saved");
        if (failed === null) onSaved(text);
      }}
    >
      <p className="text-fg-3 text-ui">
        {t(agent.features.memory ? "memory.description" : "memory.disabled", {
          name: agent.name,
        })}
      </p>
      <label htmlFor={field} className="sr-only">
        {t("memory.field")}
      </label>
      <textarea
        id={field}
        value={text}
        maxLength={MAX_MEMORY_LENGTH}
        placeholder={t("memory.empty")}
        onChange={(event) => {
          const value = event.target.value;
          onDraft(!saving && value === saved ? null : value);
          setResult(null);
        }}
        className="min-h-24 flex-1 resize-none rounded-lg border border-line-strong bg-window px-3 py-2 font-mono text-ui leading-relaxed placeholder:text-fg-3"
      />
      {result !== null && result !== "saved" && (
        <Problem title="memory.saveFailed" reason={result} />
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-fg-2 text-small">
          {t("memory.count", { count: text.length.toLocaleString("en") })}
        </span>
        <span role="status" className="ms-auto text-fg-2 text-small">
          {result === "saved" && !changed && t("memory.saved")}
          {changed && t("memory.overwrite", { name: agent.name })}
        </span>
        <button
          type="submit"
          aria-disabled={!canSave}
          className={primaryButton}
        >
          {saving && <Spinner />}
          {t(saving ? "memory.saving" : "memory.save")}
        </button>
      </div>
    </form>
  );
}

// Skills: each skill's name and description, sorted by name, with Remove, which asks first; Add
// skill takes a SKILL.md or a zip from the system's file picker.
function SkillsTab({
  agent,
  ready,
  menu,
  page,
}: {
  agent: Agent;
  ready: boolean;
  menu: Menu;
  page: AgentMenuState["skills"][string] | undefined;
}) {
  const load = useLoad(() => menu.loadSkills(agent.id), agent.id);
  const [loadingMore, setLoadingMore] = useState(false);
  const { skills, next } = page ?? {};
  const picker = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLParagraphElement>(null);

  async function add(file: File) {
    // Checked before the file is read: the host would refuse it after all its bytes came.
    if (file.size > MAX_FILE_BYTES) {
      setError({ title: "skills.addFailed", reason: "skills.tooLarge" });
      return;
    }
    setAdding(true);
    setError(null);
    const failed = await menu.addSkill(agent.id, toBase64(file));
    setAdding(false);
    if (failed) setError({ title: "skills.addFailed", reason: failed });
  }

  return (
    <div className="grid gap-3">
      <p ref={list} tabIndex={-1} className="text-fg-3 text-ui outline-none">
        {t(agent.features.skills ? "skills.description" : "skills.disabled", {
          name: agent.name,
        })}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          aria-disabled={!ready || adding}
          onClick={() => ready && !adding && picker.current?.click()}
          className={secondaryButton}
        >
          {adding ? <Spinner /> : <PlusIcon />}
          {t(adding ? "skills.adding" : "skills.add")}
        </button>
        <span className="text-fg-2 text-small">{t("skills.addHint")}</span>
        <input
          ref={picker}
          type="file"
          accept=".md,.zip"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void add(file);
          }}
        />
      </div>
      {error && <Problem title={error.title} reason={error.reason} />}
      {skills === undefined ? (
        <LoadState load={load} label="skills.loading" />
      ) : skills.length === 0 && !next ? (
        <p className="text-fg-2">{t("skills.empty")}</p>
      ) : (
        <ul className="grid divide-y divide-line border-line border-y">
          {skills.map((skill) => (
            <li key={skill.name} className="grid gap-1 py-3 wrap-anywhere">
              <div className="flex items-start gap-2">
                <div className="grid min-w-0 flex-1 gap-1">
                  <span className="font-medium">{skill.name}</span>
                  <span className="text-fg-2 text-ui">{skill.description}</span>
                </div>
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
              </div>
            </li>
          ))}
        </ul>
      )}
      {next && (
        <button
          type="button"
          className={`${secondaryButton} justify-self-start`}
          aria-disabled={!ready || loadingMore}
          onClick={async () => {
            if (!ready || loadingMore) return;
            setLoadingMore(true);
            setError(null);
            const failed = await menu.loadSkills(agent.id, next);
            setLoadingMore(false);
            if (failed)
              setError({ title: "agentMenu.loadFailed", reason: failed });
          }}
        >
          {loadingMore && <Spinner />}
          {t("skills.more")}
        </button>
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
