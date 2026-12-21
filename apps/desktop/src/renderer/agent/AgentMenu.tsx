import * as Dialog from "@radix-ui/react-dialog";
import {
  type Agent,
  MAX_FILE_BYTES,
  MAX_MEMORY_LENGTH,
  type McpServer,
  type Model,
} from "@yourterms/protocol";
import {
  type KeyboardEvent,
  type RefObject,
  useId,
  useRef,
  useState,
} from "react";
import { Avatar } from "../Avatar.tsx";
import { toBase64 } from "../chat/Files.tsx";
import { IconButton } from "../IconButton.tsx";
import {
  ChevronDownIcon,
  CloseIcon,
  MoreIcon,
  PlusIcon,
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
import type { AgentChange } from "../sidebar/AgentRow.tsx";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { AddServerDialog } from "./AddServerDialog.tsx";
import { type RoutineActions, RoutinesTab } from "./RoutinesTab.tsx";
import {
  afterSave,
  changeOf,
  type SettingsDraft,
  SettingsTab,
} from "./SettingsTab.tsx";
import { type Failure, LoadState, Switch, useLoad } from "./tabParts.tsx";

export type AgentMenuTab =
  | "settings"
  | "routines"
  | "memory"
  | "skills"
  | "connections";

const tabs: { id: AgentMenuTab; label: MessageKey }[] = [
  { id: "settings", label: "settings.tab" },
  { id: "routines", label: "routines.tab" },
  { id: "memory", label: "memory.tab" },
  { id: "skills", label: "skills.tab" },
  { id: "connections", label: "connections.tab" },
];

// The agent's details, as Slack opens a channel's details from its name and Grok Bot a Bot's: one
// dialog per agent, opened from the name in its chat's header and its row's Agent details… on
// Settings, and from `/memory`, `/skills`, `/connections` and a Connect card on their tab. Its head
// shows the avatar, the name, the model and, for the primary agent, its star; under it the tabs, as
// the chat's: Settings, its name, colour and model; Routines, the work it does on a schedule;
// Memory, the agent's MEMORY.md to read and edit; Skills, to add and remove; and Connections, its
// MCP servers, as Slack keeps a channel's apps in its details. Escape or Close with unsaved
// settings or memory asks before it drops them, as Profile does; both edits outlive a switch of
// tabs. Each tab reads its list from the host when it shows, because the host announces no changes
// to them. While the host is away, nothing can be changed, and the tab says why.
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
  const tabList = useRef<HTMLDivElement>(null);
  const settingsTab = useRef<HTMLButtonElement>(null);
  const { editing, setDraft, memoryEdit, setMemoryDraft, unsaved, clear } =
    useDrafts(agent, state);
  const [discarding, setDiscarding] = useState(false);
  // What the member was on when Discard changes? opened, such as the memory field, for Keep editing.
  const editingFrom = useRef<HTMLElement | null>(null);
  function discard() {
    clear();
    onClose();
  }
  function close() {
    if (!unsaved) return discard();
    editingFrom.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : settingsTab.current;
    setDiscarding(true);
  }
  // The arrow keys move between the tabs, as a tab list does; Home and End go to the ends.
  function onTabKey(event: KeyboardEvent) {
    const index = tabs.findIndex((other) => other.id === tab);
    const to = {
      ArrowRight: index + 1,
      ArrowLeft: index - 1,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    if (!next) return;
    onTab(next.id);
    tabList.current
      ?.querySelector<HTMLElement>(`[data-tab="${next.id}"]`)
      ?.focus();
  }
  const model = models.find(({ id: modelId }) => modelId === agent?.modelId);
  const needsSignIn =
    agent !== null &&
    (state.servers[agent.id] ?? []).some(
      (server) => server.state === "needs_sign_in",
    );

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
          className="dialog-panel flex h-[560px] max-w-[640px] flex-col"
        >
          {agent && (
            <>
              <div className="px-5 pt-5">
                <div className="flex items-center gap-3 pe-8 max-[300px]:[&>:first-child]:hidden">
                  <Avatar
                    name={agent.name}
                    color={agent.color}
                    kind="agent"
                    size="lg"
                  />
                  <div className="grid min-w-0">
                    <Dialog.Title className="title truncate">
                      {agent.name}
                    </Dialog.Title>
                    <p className="flex min-w-0 items-center gap-1.5 text-fg-2 text-small">
                      <span className="truncate">
                        {model?.displayName ?? agent.modelId}
                      </span>
                      {agent.primary && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex flex-none items-center gap-1 [&>svg]:size-3">
                            <StarIcon />
                            <span className="max-[300px]:sr-only">
                              {t("agent.primary")}
                            </span>
                          </span>
                        </>
                      )}
                    </p>
                  </div>
                </div>
                <Dialog.Description className="sr-only">
                  {t("agentMenu.open")}
                </Dialog.Description>
                <div
                  ref={tabList}
                  role="tablist"
                  aria-label={t("agentMenu.tabs")}
                  tabIndex={-1}
                  onKeyDown={onTabKey}
                  className="mt-2 flex gap-4 overflow-x-auto overflow-y-hidden border-line border-b"
                >
                  {tabs.map((each) => (
                    <button
                      key={each.id}
                      type="button"
                      role="tab"
                      data-tab={each.id}
                      ref={each.id === "settings" ? settingsTab : undefined}
                      id={`${id}-${each.id}`}
                      aria-selected={each.id === tab}
                      aria-controls={`${id}-panel`}
                      tabIndex={each.id === tab ? 0 : -1}
                      onClick={() => onTab(each.id)}
                      className="group/tab relative flex h-8 flex-none items-center gap-2 font-medium text-fg-2 text-ui hover:text-fg aria-selected:font-semibold aria-selected:text-fg focus-visible:-outline-offset-2"
                    >
                      {t(each.label)}
                      {each.id === "connections" && needsSignIn && (
                        <span className="size-1.5 rounded-full bg-fg">
                          <span className="sr-only">
                            {t("connections.needsSignIn")}
                          </span>
                        </span>
                      )}
                      <span className="absolute inset-x-0 bottom-0 hidden h-0.5 bg-cue group-aria-selected/tab:block forced-colors:bg-[Highlight] forced-colors:forced-color-adjust-none" />
                    </button>
                  ))}
                </div>
              </div>
              <div
                id={`${id}-panel`}
                role="tabpanel"
                aria-labelledby={`${id}-${tab}`}
                // Tabbing to a setting scrolls it clear of the sticky Save changes bar.
                className={`min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-5 short:flex-none ${tab === "settings" ? "scroll-pb-24" : ""}`}
              >
                {!ready && (
                  <p className="mb-3 text-fg-2 text-small">
                    {t("agentMenu.unavailable")}
                  </p>
                )}
                {tab === "settings" && (
                  <SettingsTab
                    key={agent.id}
                    agent={agent}
                    ready={ready}
                    draft={editing}
                    onDraft={(next) => setDraft({ ...next, agentId: agent.id })}
                    onSaved={(saved) =>
                      setDraft((current) => {
                        if (current?.agentId !== agent.id) return current;
                        const left = afterSave(current, saved);
                        return left && { ...left, agentId: agent.id };
                      })
                    }
                    onSave={(change) => onUpdateAgent(agent.id, change)}
                    models={models}
                    modelsVerified={modelsVerified}
                    onManageModels={onManageModels}
                  />
                )}
                {tab === "routines" && (
                  <RoutinesTab
                    key={`${agent.id} ${routineId}`}
                    agent={agent}
                    opened={routineId}
                    ready={ready}
                    menu={menu}
                    routines={state.routines[agent.id]}
                    error={state.routineErrors[agent.id] ?? null}
                    runs={state.runs}
                    moreRuns={state.moreRuns}
                    actions={routineActions}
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
                    skills={state.skills[agent.id]}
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
              <Dialog.Close asChild>
                <IconButton
                  label={t("agentMenu.close")}
                  className="absolute end-3 top-3"
                >
                  <CloseIcon />
                </IconButton>
              </Dialog.Close>
              <ConfirmDialog
                open={discarding}
                onOpenChange={setDiscarding}
                title={t("discard.title")}
                description={t("discard.description")}
                cancel="discard.keepEditing"
                confirm="discard.confirm"
                danger
                onConfirm={async () => {
                  discard();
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
    ((editing !== null && changeOf(agent, editing) !== null) ||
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
  onDraft: (text: string) => void;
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
      <p className="text-fg-2">
        {t("memory.description", { name: agent.name })}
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
          onDraft(event.target.value);
          setResult(null);
        }}
        className="min-h-48 flex-1 resize-none rounded-lg border border-line-strong bg-window px-3 py-2 font-mono text-ui leading-relaxed placeholder:text-fg-3"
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
  skills,
}: {
  agent: Agent;
  ready: boolean;
  menu: Menu;
  skills: AgentMenuState["skills"][string] | undefined;
}) {
  const load = useLoad(() => menu.loadSkills(agent.id), agent.id);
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
      <p ref={list} tabIndex={-1} className="text-fg-2 outline-none">
        {t("skills.description", { name: agent.name })}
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
      ) : skills.length === 0 ? (
        <p className="text-fg-2">{t("skills.empty")}</p>
      ) : (
        <ul className="grid divide-y divide-line rounded-xl border border-line-strong">
          {skills.map((skill) => (
            <li key={skill.name} className="grid gap-1 px-3 py-2.5">
              <div className="flex items-start gap-2">
                <div className="grid min-w-0 flex-1 gap-0.5">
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
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-fg-2">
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
      return t("connections.connectedTools", {
        count: String(server.tools.length),
      });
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
          <div className="grid min-w-0 flex-1 gap-0.5">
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
              className="control inline-flex h-8 flex-none items-center gap-1 rounded-md px-2 font-medium hover:bg-hover [&>svg]:size-3"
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
            className="grid gap-px border-line border-t pt-1.5"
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
