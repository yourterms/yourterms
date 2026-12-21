import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import {
  type Agent,
  type ClientResult,
  type Language,
  language as languageSchema,
  MAX_API_KEY_LENGTH,
  type Model,
  type ModelAlias,
  type ModelProvider,
  type ModelSelection,
} from "@yourterms/protocol";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import type { Connection, Updates } from "../../preload/bridge.ts";
import { Avatar, ColorChoice, NameHint, nameCheck } from "../Avatar.tsx";
import {
  Badge,
  effortLabel,
  ModelPicker,
  retirementDay,
  selectionLabel,
} from "../agent/ModelPicker.tsx";
import {
  bulkTargets,
  MAX_ROWS,
  PAGE,
  providerSections,
  retiring,
  sameSelection,
  searchModels,
  selectionIssue,
} from "../agent/models.ts";
import { Switch } from "../agent/tabParts.tsx";
import type { ListedAgent } from "../agents.ts";
import { windowLabel } from "../chat/context.ts";
import { unavailableReason } from "../connection.ts";
import { useHandOnFocus, useShowMoreFocus } from "../focus.ts";
import { AddressForm } from "../HostAddress.tsx";
import { IconButton } from "../IconButton.tsx";
import {
  AgentsIcon,
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  DownloadIcon,
  ErrorIcon,
  GearIcon,
  PersonIcon,
  SearchIcon,
  ServerIcon,
  SkillIcon,
  Spinner,
} from "../icons.tsx";
import { dialogOverlay, primaryButton, secondaryButton } from "../look.ts";
import { menuItem, menuPadding, selectContent } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import { type Profile, saveProfile, useProfile } from "../profile.ts";
import type { RunnerStore } from "../runner/store.ts";
import { narrowWidth } from "../Shell.tsx";
import type { AgentChange } from "../sidebar/AgentRow.tsx";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { useUpdates } from "../UpdateIcon.tsx";
import { useDialogEscape } from "../useDialogEscape.ts";
import { Aliases } from "./Aliases.tsx";

export type SettingsSection =
  | "profile"
  | "general"
  | "agents"
  | "models"
  | "host"
  | "updates";

const sections: { id: SettingsSection; label: MessageKey; icon: ReactNode }[] =
  [
    { id: "profile", label: "appSettings.profile", icon: <PersonIcon /> },
    { id: "general", label: "appSettings.general", icon: <GearIcon /> },
    { id: "agents", label: "appSettings.agents", icon: <AgentsIcon /> },
    { id: "models", label: "appSettings.models", icon: <SkillIcon /> },
    { id: "host", label: "appSettings.host", icon: <ServerIcon /> },
    { id: "updates", label: "appSettings.updates", icon: <DownloadIcon /> },
  ];

export type SettingsProps = {
  /** The section shown; null while Settings is closed. */
  section: SettingsSection | null;
  onSection: (section: SettingsSection | null) => void;
  language: Language | null;
  onLanguage: (language: Language | null) => void;
  /** The agents not archived, in the list's order; null until the host has listed them. */
  agents: ListedAgent[] | null;
  /** The host's models: the last known ones until it confirms them (`modelsVerified`). */
  models: Model[];
  aliases: ModelAlias[];
  onAlias: RunnerStore["alias"];
  onRetirements: RunnerStore["retirements"];
  modelsVerified: boolean;
  onUpdateAgent: (
    agentId: string,
    change: AgentChange,
  ) => Promise<Agent | MessageKey>;
  /** Switches models on or off for the pickers; resolves null, or the catalogue key of why not. */
  onSetModelsShown: (
    modelIds: string[],
    shown: boolean,
  ) => Promise<MessageKey | null>;
  /** The providers whose key is set here, with where each key is from. */
  providers: ModelProvider[];
  /** Saves a provider's key on the host, or removes it with null; resolves as `onSetModelsShown`. */
  onSetModelKey: (
    providerId: string,
    key: string | null,
  ) => Promise<MessageKey | null>;
  connection: Connection;
  address: string | null;
  /** Resolves false, changing nothing, when the text is not an address. */
  onSaveAddress: (text: string) => Promise<boolean>;
  onReconnect: () => void;
  /** Where focus goes back when Settings closes: the control that opened it. */
  returnFocus: RefObject<HTMLElement | null>;
};

// Settings opens on the section a caller names or the one shown last. The arrow keys move
// between sections. Only the fields scroll, keeping the heading and Close in view.
// Memoized, so a streamed reply's renders of the window pass it by.
export const Settings = memo(function Settings(props: SettingsProps) {
  const { section, onSection } = props;
  const narrow = useSyncExternalStore(
    (onChange) => {
      narrowWidth.addEventListener("change", onChange);
      return () => narrowWidth.removeEventListener("change", onChange);
    },
    () => narrowWidth.matches,
  );
  // In a narrow window, the list of sections once Back to settings is chosen; each opening shows
  // its section.
  const [listing, setListing] = useState(false);
  // Profile's unsaved edit, kept while Settings is open, as the agent's details keep theirs.
  const profile = useProfile();
  const [draft, setDraft] = useState<Profile | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  // The dialog, which the model picker of Agents stays inside.
  const [dialog, setDialog] = useState<HTMLDivElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Manage models… in the picker of Agents: Models, with focus on its heading.
  function manageModels() {
    flushSync(() => onSection("models"));
    heading.current?.focus();
  }
  const editingFrom = useRef<HTMLElement | null>(null);
  const [wasOpen, setWasOpen] = useState(section !== null);
  if ((section !== null) !== wasOpen) {
    setWasOpen(section !== null);
    setListing(false);
    setDraft(null);
  }
  // Escape, Close or a click outside with an unsaved edit asks first, as the agent's details do.
  function close() {
    if (draft === null || profileChange(profile, draft) === null)
      return onSection(null);
    // Keep editing goes back to what the member was on, such as the name field.
    editingFrom.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : closeButton.current;
    setDiscarding(true);
  }
  const panel = useDialogEscape(close, setDialog);
  // Model changes on their way and the host's refusals, kept while Settings shows other sections.
  const [changes, setChanges] = useState<Record<string, Change>>({});
  // Resolves whether the host took it.
  async function changeModel(agentId: string, selection: ModelSelection) {
    const error = selectionIssue(selection, props.models, props.aliases);
    if (error) {
      setChanges((all) => ({
        ...all,
        [agentId]: { selection, state: "failed", error },
      }));
      return false;
    }
    setChanges((all) => ({
      ...all,
      [agentId]: { selection, state: "saving" },
    }));
    const result = await props.onUpdateAgent(agentId, { selection });
    setChanges(({ [agentId]: _done, ...rest }) =>
      typeof result === "string"
        ? { ...rest, [agentId]: { selection, state: "failed", error: result } }
        : rest,
    );
    return typeof result !== "string";
  }
  const id = useId();
  const tabList = useRef<HTMLDivElement>(null);
  const shown = section ?? "profile";
  const pages: Record<SettingsSection, ReactNode> = {
    profile: <ProfileSection draft={draft} onDraft={setDraft} />,
    general: <GeneralSection {...props} />,
    agents: (
      <AgentsSection
        {...props}
        changes={changes}
        onChangeModel={changeModel}
        onManage={manageModels}
        boundary={dialog}
      />
    ),
    models: <ModelsSection {...props} />,
    host: <HostSection {...props} />,
    updates: <UpdatesSection />,
  };
  const showList = !narrow || listing;
  const showPanel = !narrow || !listing;

  function onKeyDown(event: KeyboardEvent) {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const index = sections.findIndex((each) => each.id === shown);
    const next = sections[(index + step + sections.length) % sections.length];
    if (!next) return;
    onSection(next.id);
    tabList.current
      ?.querySelector<HTMLElement>(`[data-section="${next.id}"]`)
      ?.focus();
  }

  return (
    <Dialog.Root
      open={section !== null}
      onOpenChange={(open) => !open && close()}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-40`} />
        <Dialog.Content
          ref={panel}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            if (shown !== "models") return;
            event.preventDefault();
            heading.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            const opener = props.returnFocus.current;
            if (!opener?.isConnected) return;
            event.preventDefault();
            opener.focus();
          }}
          className="fixed inset-x-3 top-12 bottom-3 z-50 m-auto flex max-h-[692px] max-w-[964px] overflow-hidden rounded-xl bg-window text-fg shadow-xl max-[760px]:inset-x-2 max-[760px]:bottom-2"
        >
          {showList && (
            <div
              className={`flex flex-col gap-3 bg-sidebar pb-3 ${narrow ? "flex-1 px-2 pt-4" : "w-[220px] flex-none border-line border-e px-3 pt-5"}`}
            >
              <Dialog.Title className="title px-3 max-[760px]:px-2">
                {t("appSettings.title")}
              </Dialog.Title>
              <div
                ref={tabList}
                role="tablist"
                aria-orientation="vertical"
                aria-label={t("appSettings.title")}
                onKeyDown={onKeyDown}
                className="grid overflow-y-auto"
              >
                {sections.map((each) => (
                  <button
                    key={each.id}
                    type="button"
                    role="tab"
                    data-section={each.id}
                    id={`${id}-${each.id}`}
                    aria-selected={!narrow && each.id === shown}
                    aria-controls={`${id}-panel`}
                    tabIndex={each.id === shown ? 0 : -1}
                    onClick={() => {
                      onSection(each.id);
                      setListing(false);
                    }}
                    className="flex min-h-8 items-center gap-2 rounded-row px-3 py-1 text-start hover:bg-hover focus-visible:-outline-offset-2 aria-selected:bg-selected aria-selected:font-medium max-[760px]:px-2 [&>svg]:text-fg-2"
                  >
                    {each.icon}
                    {t(each.label)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {showPanel && (
            <div
              id={`${id}-panel`}
              role="tabpanel"
              aria-labelledby={narrow ? undefined : `${id}-${shown}`}
              aria-label={narrow ? t(labelOf(shown)) : undefined}
              className="flex min-w-0 flex-1 flex-col"
            >
              {narrow && (
                <>
                  <Dialog.Title className="sr-only">
                    {t("appSettings.title")}
                  </Dialog.Title>
                  <button
                    type="button"
                    onClick={() => {
                      // The list comes back with focus on the section just left.
                      flushSync(() => setListing(true));
                      tabList.current
                        ?.querySelector<HTMLElement>(
                          `[data-section="${shown}"]`,
                        )
                        ?.focus();
                    }}
                    className="control ms-2 mt-3 inline-flex h-8 flex-none items-center gap-2 self-start rounded-lg px-2 font-semibold text-fg-2 text-ui hover:bg-hover hover:text-fg"
                  >
                    <ArrowLeftIcon />
                    <span className="max-[224px]:sr-only">
                      {t("appSettings.back")}
                    </span>
                  </button>
                </>
              )}
              <div className="px-6 pt-5 pb-3 max-[760px]:px-4 max-[760px]:pt-3">
                <h2 className="title pe-10" ref={heading} tabIndex={-1}>
                  {t(labelOf(shown))}
                </h2>
              </div>
              <div
                key={shown}
                className="flex-1 overflow-y-auto px-6 pt-1 pb-6 max-[760px]:px-4 max-[760px]:pb-4"
              >
                {pages[shown]}
              </div>
            </div>
          )}
          <Dialog.Close asChild>
            <IconButton
              ref={closeButton}
              label={t("appSettings.close")}
              className="absolute end-4 top-4 max-[760px]:end-3 max-[760px]:top-3"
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
              onSection(null);
              return null;
            }}
            returnFocus={editingFrom}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
});

function labelOf(section: SettingsSection): MessageKey {
  return (
    sections.find(({ id }) => id === section)?.label ?? "appSettings.title"
  );
}

/** What the edit changes of the profile, or null when nothing. */
function profileChange(profile: Profile, draft: Profile): Profile | null {
  const name = draft.name.trim();
  return name !== profile.name || draft.color !== profile.color
    ? { name, color: draft.color }
    : null;
}

// Profile: the member's name and colour, with their picture as it will look, kept on this computer
// until accounts exist (`profile.ts`). It draws their picture in the rail and names and draws them
// as the sender of their messages. Its edit is Settings', so it outlives a switch of sections; Save
// says Saved, as Memory does.
function ProfileSection({
  draft,
  onDraft,
}: {
  draft: Profile | null;
  onDraft: (draft: Profile | null) => void;
}) {
  const profile = useProfile();
  const { name, color } = draft ?? profile;
  const [saved, setSaved] = useState(false);
  const field = useId();
  const hint = useId();
  const trimmed = name.trim();
  const { valid, problem } = nameCheck(name, draft !== null);
  const change = profileChange(profile, { name, color });
  function edit(next: Partial<Profile>) {
    onDraft({ name, color, ...next });
    setSaved(false);
  }
  return (
    <form
      className="grid gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || change === null) return;
        saveProfile(change);
        onDraft(null);
        setSaved(true);
      }}
    >
      <Avatar name={trimmed} color={color} kind="person" size="lg" />
      <div className={fieldRow}>
        <div className="grid gap-1">
          <label htmlFor={field} className="font-medium">
            {t("appSettings.name")}
          </label>
          <NameHint id={hint} problem={problem}>
            {t("appSettings.nameDescription")}
          </NameHint>
        </div>
        <input
          id={field}
          value={name}
          aria-describedby={hint}
          aria-invalid={problem !== null}
          onChange={(event) => edit({ name: event.target.value })}
          className="h-8 w-64 max-w-full rounded-lg border border-line-strong bg-window px-3 text-body aria-invalid:border-error-edge"
        />
      </div>
      <ColorChoice
        value={color}
        onChange={(next) => edit({ color: next })}
        kind="person"
      />
      <div className="flex items-center gap-2">
        <button
          type="submit"
          aria-disabled={!valid || change === null}
          className={primaryButton}
        >
          {t("dialog.save")}
        </button>
        <span role="status" className="text-fg-2 text-ui">
          {saved && t("dialog.saved")}
        </span>
      </div>
    </form>
  );
}

// On smaller screens the field moves under its label, keeping room for both to be read.
const fieldRow =
  "grid grid-cols-[1fr_auto] items-center gap-6 border-line border-y py-3 max-[901px]:grid-cols-1 max-[901px]:gap-2";

/** The language menu's choices; the empty value lets the assistant choose. */
const languages = [
  { value: "", label: "language.auto" },
  { value: "nl", label: "language.nl" },
  { value: "fr", label: "language.fr" },
  { value: "en", label: "language.en" },
] as const;

// General: the assistant's language, Automatic, Dutch, French or English, as it was at the
// sidebar's foot.
function GeneralSection({
  language,
  onLanguage,
}: Pick<SettingsProps, "language" | "onLanguage">) {
  return (
    <SelectMenu
      label="language.title"
      value={language ?? ""}
      options={languages}
      onChange={(value) =>
        onLanguage(languageSchema.safeParse(value).data ?? null)
      }
    />
  );
}

/** A setting's choice of a few, with the chosen one ticked. */
function SelectMenu<Value extends string>({
  label,
  value,
  options,
  onChange,
  children,
}: {
  label: MessageKey;
  value: Value;
  options: readonly { value: Value; label: MessageKey }[];
  onChange: (value: Value) => void;
  /** Under the label, such as what the chosen option means. */
  children?: ReactNode;
}) {
  const labelId = useId();
  const chosen = options.find((option) => option.value === value);
  return (
    <div className={fieldRow}>
      <div className="grid gap-1">
        <span id={labelId} className="font-medium">
          {t(label)}
        </span>
        {children}
      </div>
      <Menu.Root modal={false}>
        <Menu.Trigger
          aria-labelledby={labelId}
          className="control flex h-8 w-64 max-w-full items-center gap-2 rounded-lg border border-line-strong bg-window px-3 text-body hover:bg-hover data-[state=open]:bg-hover [&>svg]:text-fg-2"
        >
          <span className="min-w-0 flex-1 truncate text-start">
            {chosen && t(chosen.label)}
          </span>
          <ChevronDownIcon />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            align="start"
            sideOffset={4}
            collisionPadding={menuPadding}
            className={selectContent}
          >
            <Menu.RadioGroup
              value={value}
              onValueChange={(next) => {
                const option = options.find((each) => each.value === next);
                if (option) onChange(option.value);
              }}
            >
              {options.map((option) => (
                <Menu.RadioItem
                  key={option.value}
                  value={option.value}
                  className={menuItem}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {t(option.label)}
                  </span>
                  <span className="grid size-4 flex-none place-items-center">
                    <Menu.ItemIndicator>
                      <CheckIcon />
                    </Menu.ItemIndicator>
                  </span>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}

/** A model change on its way to the host, or why the host refused it. */
type Change =
  | { selection: ModelSelection; state: "saving" }
  | { selection: ModelSelection; state: "failed"; error: MessageKey };

/** Why Change model… waits, if it does: no host, no agents listed yet, or no models confirmed. */
function agentsWaiting(
  ready: boolean,
  agents: ListedAgent[] | null,
  modelsVerified: boolean,
): MessageKey | null {
  if (!ready) return "appSettings.agentsUnavailable";
  if (agents === null) return "agent.loading";
  return modelsVerified ? null : "model.loading";
}

// Agents, as Pickaxe's bulk change: every agent not archived with its model as text, a checkbox on
// each, Select all, and one Change model… that opens the model picker for the agents selected,
// headed by how many and that a pick saves for them. A pick for one agent applies at once; for
// several it asks first, naming the model, its provider and how many agents, and holds with
// Changing models… until the host answered for each (`bulkTargets`). While a change is on its way
// its row waits with a spinner, and one the host refuses says why under its row with Try again. The
// agents it changed leave the selection; any selected meanwhile stay. Retirement notices cover
// saved choices too, but Select them selects only agents using the model by default. While the host
// is not connected, or has not confirmed its models since it connected, Change model… waits, saying
// why.
function AgentsSection({
  agents,
  models,
  aliases,
  onRetirements,
  modelsVerified,
  connection,
  changes,
  onChangeModel: change,
  onManage,
  boundary,
}: SettingsProps & {
  changes: Record<string, Change>;
  onChangeModel: (
    agentId: string,
    selection: ModelSelection,
  ) => Promise<boolean>;
  onManage: () => void;
  boundary: HTMLDivElement | null;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  // A pick for several agents waiting on Change models: the model and the agents it changes.
  const [asking, setAsking] = useState<{
    model: Model;
    selection: ModelSelection;
    agentIds: string[];
  } | null>(null);
  const changeButton = useRef<HTMLButtonElement>(null);
  const listed = (agents ?? []).map(({ agent }) => agent);
  // An agent archived or deleted meanwhile drops out of the selection.
  const selected = new Set(
    listed.flatMap(({ id }) => (picked.has(id) ? [id] : [])),
  );
  const saving = Object.values(changes).some(({ state }) => state === "saving");
  const hint = useId();
  const ready = connection.state === "ready";
  const waiting = agentsWaiting(ready, agents, modelsVerified);
  const [snapshot, setSnapshot] = useState<{
    models: Model[];
    result: ClientResult<"model/retirements"> | MessageKey;
  }>();
  const saved = snapshot?.models === models ? snapshot.result : undefined;
  useEffect(() => {
    if (!ready || !modelsVerified || !models.some((model) => model.retiresOn))
      return;
    let active = true;
    void onRetirements().then((result) => {
      if (active) setSnapshot({ models, result });
    });
    return () => {
      active = false;
    };
  }, [ready, modelsVerified, models, onRetirements]);
  const ofSelected = listed.filter(({ id }) => selected.has(id));
  // The picker marks the selected agents' model when they share one.
  const first = ofSelected[0];
  const shared =
    first && ofSelected.every((agent) => sameSelection(agent, first))
      ? first
      : null;
  const all = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (all.current)
      all.current.indeterminate =
        selected.size > 0 && selected.size < listed.length;
  });

  // Resolves whether the host took every change; the agents it changed leave the selection.
  async function changeAgents(agentIds: string[], selection: ModelSelection) {
    const taken = await Promise.all(
      agentIds.map(
        async (agentId) => [agentId, await change(agentId, selection)] as const,
      ),
    );
    const done = new Set(
      taken.flatMap(([agentId, ok]) => (ok ? [agentId] : [])),
    );
    setPicked(
      (now) => new Set([...now].filter((agentId) => !done.has(agentId))),
    );
    return done.size === agentIds.length;
  }

  function pick(selection: ModelSelection) {
    const model = models.find(({ id }) => id === selection.modelId);
    const agentIds = bulkTargets(listed, selected, selection).map(
      ({ id }) => id,
    );
    if (model === undefined || agentIds.length === 0) return;
    if (agentIds.length === 1) void changeAgents(agentIds, selection);
    else setAsking({ model, selection, agentIds });
  }

  const head = (
    <>
      <p id={hint} className="mb-6 text-fg-3 text-ui">
        {t("appSettings.modelHint")}
      </p>
      {waiting && (
        <p role="status" className="mb-4 text-fg-2 text-ui">
          {t(waiting)}
        </p>
      )}
    </>
  );
  // No rows until the host has listed the agents: none yet is not none at all.
  if (agents === null) return head;
  return (
    <>
      {head}
      {typeof saved === "string" && <p role="alert">{t(saved)}</p>}
      {retiring(
        models,
        listed,
        typeof saved === "string" ? undefined : saved,
      ).map(({ model, retiresOn, agentIds, threads, routines }) => (
        <div
          key={model.id}
          className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-line-strong bg-window p-4"
        >
          <div className="min-w-0 flex-1">
            <p>
              {t("appSettings.retiring", {
                model: model.displayName,
                provider: model.provider.name,
                day: retirementDay(retiresOn),
              })}
              {agentIds.length > 0 &&
                ` ${t(
                  agentIds.length === 1
                    ? "appSettings.retiringOne"
                    : "appSettings.retiringAgents",
                  { count: String(agentIds.length) },
                )}`}
            </p>
            {threads && <p>{t("appSettings.retiringThreads")}</p>}
            {routines && <p>{t("appSettings.retiringRoutines")}</p>}
          </div>
          {agentIds.length > 0 && (
            <button
              type="button"
              onClick={() => setPicked(new Set(agentIds))}
              className={secondaryButton}
            >
              {t("appSettings.selectThem")}
            </button>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2 border-line border-b pb-3">
        <label className="flex min-h-8 flex-wrap items-center gap-2 font-semibold">
          <input
            ref={all}
            type="checkbox"
            checked={listed.length > 0 && selected.size === listed.length}
            onChange={(event) =>
              setPicked(
                new Set(event.target.checked ? listed.map(({ id }) => id) : []),
              )
            }
            className="size-4 flex-none accent-[var(--color-accent)]"
          />
          {t("appSettings.selectAll")}
          {selected.size > 0 && (
            <span className="font-normal text-fg-2 text-small tabular-nums">
              {t("appSettings.selected", { count: String(selected.size) })}
            </span>
          )}
        </label>
        <ModelPicker
          value={shared}
          models={models}
          aliases={aliases}
          from={ofSelected}
          onChange={pick}
          onManage={onManage}
          boundary={boundary}
          note={
            selected.size === 1
              ? t("appSettings.pickerNoteOne")
              : t("appSettings.pickerNote", { count: String(selected.size) })
          }
        >
          <button
            ref={changeButton}
            type="button"
            aria-disabled={selected.size === 0 || waiting !== null || saving}
            aria-describedby={hint}
            onClick={(event) => {
              // Nothing to change yet: the picker stays closed.
              if (event.currentTarget.getAttribute("aria-disabled") === "true")
                event.preventDefault();
            }}
            className={`ms-auto ${secondaryButton}`}
          >
            {t("appSettings.changeModel")}
          </button>
        </ModelPicker>
      </div>
      <ul>
        {listed.map((agent) => {
          const pending = changes[agent.id];
          const selection =
            pending?.state === "saving" ? pending.selection : agent;
          const { modelId, effort, aliasId } = selection;
          const alias = aliases.find(({ id }) => id === aliasId);
          const model = models.find(({ id }) => id === modelId);
          return (
            <li key={agent.id} className="border-line border-b">
              <label className="flex min-h-12 items-center gap-2 py-1 hover:bg-hover">
                <input
                  type="checkbox"
                  checked={selected.has(agent.id)}
                  onChange={(event) => {
                    const next = new Set(selected);
                    if (event.target.checked) next.add(agent.id);
                    else next.delete(agent.id);
                    setPicked(next);
                  }}
                  className="size-4 flex-none accent-[var(--color-accent)]"
                />
                <Avatar
                  name={agent.name}
                  color={agent.color}
                  kind="agent"
                  size="sm"
                />
                <span className="min-w-0 flex-1 truncate">
                  {agent.name}
                  {agent.hidden && (
                    <span className="text-fg-2">
                      {` · ${t("appSettings.hidden")}`}
                    </span>
                  )}
                </span>
                {model?.retiresOn != null && (
                  <Badge>{t("modelPicker.retiring")}</Badge>
                )}
                <span className="grid w-1/2 min-w-0 max-w-64 text-end">
                  <span className="truncate">
                    {model ? (
                      <>
                        {alias && `${alias.name} · `}
                        {model.displayName}
                        <span className="text-fg-2 tabular-nums">
                          {` · ${windowLabel(model.contextWindow)}`}
                        </span>
                      </>
                    ) : (
                      t("settings.modelGone", { id: modelId })
                    )}
                  </span>
                  {model && (
                    <span className="truncate text-fg-3 text-small">
                      {model.provider.name}
                      {effort && ` · ${effortLabel(effort)}`}
                    </span>
                  )}
                </span>
                <span className="grid size-4 flex-none place-items-center">
                  {pending?.state === "saving" && <Spinner />}
                </span>
              </label>
              {pending?.state === "failed" && (
                <p
                  role="alert"
                  className="flex items-start gap-2 pb-2 text-ui [&>svg]:mt-px"
                >
                  <ErrorIcon />
                  <span className="min-w-0 flex-1">{t(pending.error)}</span>
                  <button
                    type="button"
                    onClick={() => void change(agent.id, pending.selection)}
                    className={secondaryButton}
                  >
                    {t("runner.tryAgain")}
                  </button>
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("appSettings.bulkTitle", {
          count: String(asking?.agentIds.length ?? 0),
          model: asking?.model.displayName ?? "",
        })}
        description={t("appSettings.bulkDescription", {
          model: asking
            ? selectionLabel(asking.selection, models, aliases)
            : "",
        })}
        confirm="appSettings.bulkConfirm"
        working="appSettings.bulkChanging"
        // Holds until the host answered for every agent; a refusal stays here and under its row.
        onConfirm={async () => {
          if (asking === null) return null;
          const issue = selectionIssue(asking.selection, models, aliases);
          if (issue) return issue;
          // Agents archived or deleted since it asked drop out; a new count shows before it sends.
          const agentIds = bulkTargets(
            listed,
            new Set(asking.agentIds),
            asking.selection,
          ).map(({ id }) => id);
          if (agentIds.length < asking.agentIds.length) {
            setAsking(agentIds.length > 0 ? { ...asking, agentIds } : null);
            return agentIds.length > 0
              ? "appSettings.bulkTargetsChanged"
              : null;
          }
          return (await changeAgents(agentIds, asking.selection))
            ? null
            : "appSettings.bulkRefused";
        }}
        returnFocus={changeButton}
      />
    </>
  );
}

/** A provider with more models than this gets a search of its own and shows only those on at first. */
const PROVIDER_SEARCH_FROM = 10;

// Models, as VS Code's Language Models editor: provider first, each provider a section with its
// models and a switch per model that decides whether the pickers offer it, and Turn all N on and
// Turn all N off for the whole provider, whatever the search or Reads images show. A long list, such
// as OpenRouter's, has a search of its own and shows only the models turned on until Show all,
// which Show fewer folds again; any list shows 50 rows at a time (Show 50 more) up to 200, past
// which a line says to search. Each provider the host takes a key for has its key under its name
// (`ProviderKey`), and its models once one is set; a provider whose key only the host's
// environment sets, a development checkout's proxy, comes first, with its models alone. The host
// starts an aggregator's models off and every other provider's on, and keeps the switches for
// every member of the host (per host until firms and their settings exist). Reads images filters
// every provider's rows: the one capability the host reports. A switch the host refuses says why
// under its provider.
function ModelsSection(props: SettingsProps) {
  const {
    models,
    modelsVerified,
    providers,
    connection,
    onSetModelsShown,
    onSetModelKey,
  } = props;
  const [readsImages, setReadsImages] = useState(false);
  const ready = connection.state === "ready";
  const waiting = !ready
    ? "appSettings.modelsUnavailable"
    : !modelsVerified
      ? "model.loading"
      : null;
  return (
    <>
      <p className="mb-1 text-fg-3 text-ui">{t("appSettings.modelsHint")}</p>
      <p className="mb-4 text-fg-3 text-ui">{t("appSettings.modelsOrigin")}</p>
      {waiting && (
        <p role="status" className="mb-4 text-fg-2 text-ui">
          {t(waiting)}
        </p>
      )}
      <Aliases {...props} />
      <label className="mt-4 flex min-h-8 w-fit items-center gap-2 font-medium">
        <input
          type="checkbox"
          checked={readsImages}
          onChange={(event) => setReadsImages(event.target.checked)}
          className="size-4 flex-none accent-[var(--color-accent)]"
        />
        {t("appSettings.readsImages")}
      </label>
      {sectionsOf(models, providers).map(({ provider, models: own, keyed }) => (
        <ProviderModels
          key={provider.id}
          name={provider.name}
          models={own}
          readsImages={readsImages}
          disabled={waiting !== null}
          onSetShown={onSetModelsShown}
        >
          {keyed && (
            <ProviderKey
              provider={keyed}
              disabled={!ready}
              onSave={onSetModelKey}
            />
          )}
        </ProviderModels>
      ))}
    </>
  );
}

/** The page's providers: those with models whose key the page does not set first, then every one it does. */
function sectionsOf(
  models: Model[],
  providers: ModelProvider[],
): { provider: Model["provider"]; models: Model[]; keyed?: ModelProvider }[] {
  const sections = providerSections(models);
  const keyed = new Set(providers.map(({ id }) => id));
  return [
    ...sections.filter(({ provider }) => !keyed.has(provider.id)),
    ...providers.map((provider) => ({
      provider,
      models:
        sections.find((section) => section.provider.id === provider.id)
          ?.models ?? [],
      keyed: provider,
    })),
  ];
}

/** An API key as providers make them: printable ASCII without spaces (the protocol's `apiKey`). */
const API_KEY = /^[\x21-\x7e]+$/;

// A provider's API key: while none is set, the field and Save; once saved, that it is kept
// encrypted on the host, with Replace, which opens the field in place with Cancel, and Remove,
// which asks first, saying that the provider's agents stop or, with a key in the host's
// environment, use that one; a key the host's environment sets, as a development checkout's
// `just up` does, says so, with Replace. The host never sends a key back, so the field never
// shows one. The text is trimmed; a key too long or with characters keys never have, or one the
// host refuses, says why under the field, as does one the provider refused or that could not be
// checked with it, since the host saves a key only once its provider accepted it. While the host
// checks it, the field and Cancel are locked, so the answer is about the key sent.
function ProviderKey({
  provider,
  disabled,
  onSave,
}: {
  provider: ModelProvider;
  disabled: boolean;
  onSave: SettingsProps["onSetModelKey"];
}) {
  const [replacing, setReplacing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [removing, setRemoving] = useState(false);
  const removeButton = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  const name = provider.name;
  async function save() {
    const key = text.trim();
    if (disabled || busy || key === "") return;
    if (key.length > MAX_API_KEY_LENGTH)
      return setError("appSettings.keyTooLong");
    if (!API_KEY.test(key)) return setError("appSettings.keyInvalid");
    setBusy(true);
    const failed = await onSave(provider.id, key);
    setBusy(false);
    setError(failed);
    if (failed === null) {
      setText("");
      setReplacing(false);
    }
  }
  if (provider.key === null || replacing)
    return (
      <form
        className="mt-3 grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="password"
            // biome-ignore lint/a11y/noAutofocus: Replace opens the field on purpose
            autoFocus={replacing}
            autoComplete="off"
            spellCheck={false}
            aria-label={t("appSettings.keyField", { provider: name })}
            aria-invalid={error !== null}
            aria-describedby={error ? errorId : undefined}
            placeholder={t("appSettings.keyField", { provider: name })}
            // Locked while the provider checks it, so the answer is about the key sent.
            readOnly={busy}
            aria-busy={busy}
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="h-8 min-w-0 grow basis-48 rounded-lg border border-line-strong bg-window px-3 text-body aria-invalid:border-error-edge"
          />
          {replacing && (
            <button
              type="button"
              aria-disabled={busy}
              onClick={() => {
                if (busy) return;
                setReplacing(false);
                setText("");
                setError(null);
              }}
              className={secondaryButton}
            >
              {t("dialog.cancel")}
            </button>
          )}
          <button
            type="submit"
            aria-disabled={disabled || busy || text.trim() === ""}
            className={primaryButton}
          >
            {busy && <Spinner />}
            {t("appSettings.keySave")}
          </button>
        </div>
        {error && (
          <p
            id={errorId}
            role="alert"
            className="flex items-start gap-2 text-ui"
          >
            <ErrorIcon />
            {t(error, { provider: name })}
          </p>
        )}
      </form>
    );
  return (
    <div className="mt-3 grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="me-auto flex items-center gap-2 text-fg-2 text-ui">
          <CheckIcon />
          {t(
            provider.key === "saved"
              ? "appSettings.keySaved"
              : "appSettings.keyEnvironment",
          )}
        </span>
        <button
          type="button"
          aria-disabled={disabled}
          aria-label={t("appSettings.keyReplaceOf", { provider: name })}
          onClick={() => !disabled && setReplacing(true)}
          className={secondaryButton}
        >
          {t("appSettings.keyReplace")}
        </button>
        {provider.key === "saved" && (
          <button
            ref={removeButton}
            type="button"
            aria-disabled={disabled}
            aria-label={t("appSettings.keyRemoveOf", { provider: name })}
            onClick={() => !disabled && setRemoving(true)}
            className={secondaryButton}
          >
            {t("appSettings.keyRemove")}
          </button>
        )}
      </div>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t("appSettings.keyRemoveTitle", { provider: name })}
        description={t(
          provider.environmentKey
            ? "appSettings.keyRemoveFallback"
            : "appSettings.keyRemoveDescription",
          { provider: name },
        )}
        confirm="appSettings.keyRemoveConfirm"
        danger
        onConfirm={() => onSave(provider.id, null)}
        returnFocus={removeButton}
      />
    </div>
  );
}

function ProviderModels({
  name,
  models,
  readsImages,
  disabled,
  onSetShown,
  children,
}: {
  name: string;
  /** Every model of the provider, which Turn all and the count act on; none until its key is set. */
  models: Model[];
  /** Whether the rows show only the models that read images. */
  readsImages: boolean;
  disabled: boolean;
  onSetShown: SettingsProps["onSetModelsShown"];
  /** The provider's key (`ProviderKey`), under its name. */
  children?: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const heading = useId();
  const showAllButton = useRef<HTMLButtonElement>(null);
  const long = models.length > PROVIDER_SEARCH_FROM;
  const searching = query.trim() !== "";
  // A long list at first shows only the models turned on.
  const onlyOn = long && !showAll && !searching;
  const listed = (searching ? searchModels(models, query) : models).filter(
    (model) => (!readsImages || model.readsImages) && (!onlyOn || model.shown),
  );
  const rows = listed.slice(0, limit);
  const list = useRef<HTMLTableSectionElement>(null);
  const moreFocus = useShowMoreFocus(list);
  const on = models.filter((model) => model.shown).length;
  const total = String(models.length);
  // One switch at a time per provider, so the host's answers land in the order they were asked.
  async function setShown(modelIds: string[], shown: boolean) {
    setBusy(true);
    setError(await onSetShown(modelIds, shown));
    setBusy(false);
  }

  const ids = models.map(({ id }) => id);
  const action =
    "control h-8 rounded-lg px-3 font-semibold text-ui hover:bg-hover aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent";
  return (
    <section aria-labelledby={heading} className="mt-6">
      <div className="flex flex-wrap items-center gap-2 border-line border-b pb-2">
        <h3 id={heading} className="font-semibold text-body">
          {name}
        </h3>
        {models.length > 0 && (
          <>
            <span className="text-fg-3 text-small tabular-nums">
              {t("appSettings.modelsOn", { on: String(on), total })}
            </span>
            <div className="ms-auto flex gap-2">
              <button
                type="button"
                aria-disabled={disabled || busy || on === models.length}
                onClick={() =>
                  !disabled &&
                  !busy &&
                  on < models.length &&
                  void setShown(ids, true)
                }
                aria-label={t("appSettings.allOnOf", {
                  count: total,
                  provider: name,
                })}
                className={action}
              >
                {t("appSettings.allOn", { count: total })}
              </button>
              <button
                type="button"
                aria-disabled={disabled || busy || on === 0}
                onClick={() =>
                  !disabled && !busy && on > 0 && void setShown(ids, false)
                }
                aria-label={t("appSettings.allOffOf", {
                  count: total,
                  provider: name,
                })}
                className={action}
              >
                {t("appSettings.allOff", { count: total })}
              </button>
            </div>
          </>
        )}
      </div>
      {children}
      {long && (
        <div className="relative mt-2">
          <span className="pointer-events-none absolute inset-y-0 start-3 grid place-items-center text-fg-2">
            <SearchIcon />
          </span>
          <input
            type="search"
            aria-label={t("appSettings.searchProvider", { provider: name })}
            placeholder={t("appSettings.searchProvider", { provider: name })}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setLimit(PAGE);
            }}
            className="h-8 w-full rounded-lg border border-line-strong bg-window ps-9 pe-3 text-body"
          />
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-ui">
          <ErrorIcon />
          {t(error)}
        </p>
      )}
      {rows.length > 0 && (
        <table className="mt-2 w-full text-body">
          <thead className="text-fg-3 text-small">
            <tr>
              <th className="py-2 text-start font-semibold">
                {t("appSettings.modelName")}
              </th>
              <th className="w-20 py-2 text-start font-semibold max-[440px]:w-14">
                {t("modelPicker.context")}
              </th>
              <th className="w-28 py-2 text-start font-semibold max-[440px]:w-20">
                {t("modelPicker.reads")}
              </th>
              <th className="w-12 py-2 text-end font-semibold">
                {t("appSettings.modelOn")}
              </th>
            </tr>
          </thead>
          <tbody ref={list} tabIndex={-1}>
            {rows.map((model) => (
              <ModelRow
                key={model.id}
                model={model}
                disabled={disabled || busy}
                onChange={(shown) => void setShown([model.id], shown)}
                showAll={showAllButton}
              />
            ))}
          </tbody>
        </table>
      )}
      {(searching || readsImages) && listed.length === 0 && (
        <p role="status" className="py-2 text-fg-2">
          {t("modelPicker.none")}
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {listed.length > rows.length && limit < MAX_ROWS && (
          <button
            key={limit}
            {...moreFocus}
            type="button"
            onClick={() => setLimit(Math.min(limit + PAGE, MAX_ROWS))}
            className={action}
          >
            {t("appSettings.showMore", {
              count: String(
                Math.min(PAGE, MAX_ROWS - limit, listed.length - rows.length),
              ),
            })}
          </button>
        )}
        {listed.length > rows.length && limit >= MAX_ROWS && (
          <p className="px-2 text-fg-2 text-small">
            {t("appSettings.searchNarrows", {
              shown: String(rows.length),
              total: String(listed.length),
            })}
          </p>
        )}
        {long && !searching && (
          <button
            ref={showAllButton}
            type="button"
            onClick={() => {
              setShowAll(!showAll);
              setLimit(PAGE);
            }}
            className={action}
          >
            {showAll
              ? t("appSettings.showFewer")
              : t("appSettings.showAllModels", { count: total })}
          </button>
        )}
      </div>
    </section>
  );
}

// Agent host: the address in use with Change address, which opens the address form in
// place, and the connection: Connected, Connecting…, or why the host can't be reached with Try
// again.
function HostSection({
  connection,
  address,
  onSaveAddress,
  onReconnect,
}: SettingsProps) {
  const [changing, setChanging] = useState(false);
  const reason = unavailableReason(connection);
  return (
    <div className="border-line border-b">
      <div className={fieldRow}>
        <span className="font-medium">{t("hostAddress.field")}</span>
        {changing ? (
          <div className="w-64 max-w-full">
            <AddressForm
              address={address}
              onSave={async (text) => {
                const saved = await onSaveAddress(text);
                if (saved) setChanging(false);
                return saved;
              }}
              onCancel={() => setChanging(false)}
            />
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="select-text font-mono wrap-anywhere">
              {address}
            </span>
            <button
              type="button"
              onClick={() => setChanging(true)}
              className={secondaryButton}
            >
              {t("hostAddress.change")}
            </button>
          </div>
        )}
      </div>
      <div className="flex min-h-14 flex-wrap items-center justify-between gap-2 py-3">
        <span className="font-medium">{t("appSettings.status")}</span>
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="flex items-center gap-2">
            {connection.state === "ready" ? (
              <CheckIcon />
            ) : reason ? (
              <ErrorIcon />
            ) : (
              <Spinner />
            )}
            {t(
              connection.state === "ready"
                ? "runner.ready"
                : (reason ?? "runner.connecting"),
            )}
          </p>
          {reason && (
            <button
              type="button"
              onClick={onReconnect}
              className={secondaryButton}
            >
              {t("runner.tryAgain")}
            </button>
          )}
        </div>
        {/* While another address is typed, the status says which address it is of. */}
        {changing && (
          <span className="w-full text-fg-3 text-ui">
            {t("appSettings.addressInUse")}{" "}
            <span className="select-text font-mono wrap-anywhere">
              {address}
            </span>
          </span>
        )}
      </div>
    </div>
  );
}

const channels = [
  { value: "stable", label: "update.stable" },
  { value: "latest", label: "update.latest" },
] as const;

// Updates, as Grok Bot's and OpenClaw's Settings › Updates: the version, where its update stands, in
// the words the rail's icon uses on hover and with the same action; Claude's release channel,
// Stable or Latest; and Automatic updates, off until the member turns it on. A copy that does not
// update itself, such as a checkout, shows its version and says so. Its version and status lines
// can be selected and copied, as every line in Settings that says what happened.
function UpdatesSection() {
  const updates = useUpdates();
  if (!updates) return null;
  return (
    <>
      <div className="mb-6 grid justify-items-start gap-1">
        <span className="select-text font-semibold tabular-nums">
          {t("update.version", { version: updates.version })}
        </span>
        {updates.supported ? (
          <UpdateState updates={updates} />
        ) : (
          <p role="status" className="text-fg-3 text-ui">
            {t("update.unsupported")}
          </p>
        )}
      </div>
      {updates.supported && (
        <>
          <SelectMenu
            label="update.channel"
            value={updates.channel}
            options={channels}
            onChange={(channel) => window.updates.setChannel(channel)}
          >
            <span className="text-fg-3 text-ui">
              {t(
                updates.channel === "stable"
                  ? "update.stableHint"
                  : "update.latestHint",
              )}
            </span>
          </SelectMenu>
          <div className="flex items-center justify-between gap-6 border-line border-b py-3">
            <div className="grid gap-1">
              <span className="font-medium">{t("update.automatic")}</span>
              <span className="text-fg-3 text-ui">
                {t("update.automaticHint")}
              </span>
            </div>
            <Switch
              label={t("update.automatic")}
              on={updates.automatic}
              disabled={false}
              onChange={(on) => window.updates.setAutomatic(on)}
            />
          </div>
        </>
      )}
    </>
  );
}

/** What the update section says of where the update stands, and the action that moves it on. */
type UpdateLine = {
  icon: "check" | "spinner" | "error" | null;
  words: string;
  action: { label: MessageKey; run: () => void } | null;
};

const failedWords = {
  download: "update.downloadFailed",
  verify: "update.verifyFailed",
  install: "update.installFailed",
  unrecorded: "update.unrecorded",
  unfinished: "update.unfinished",
} as const;

/**
 * A ready update and its Restart to update; the updater decides whether to ask first, and while it
 * asks, its dialog answers. The button stays while it asks, so focus can come back to it.
 */
function readyLine(
  status: Extract<Updates["status"], { state: "ready" | "asking" }>,
): UpdateLine {
  const away = status.state === "ready" && status.installsWhenAway;
  return {
    icon: null,
    words: t(away ? "update.readyAway" : "update.ready", {
      version: status.version,
    }),
    action: {
      label: "update.restart",
      run: () => {
        if (status.state === "ready")
          window.updates.install(status.version, status.action);
      },
    },
  };
}

function updateLine({ checking, status }: Updates): UpdateLine {
  const { check } = window.updates;
  // A ready update keeps its Restart to update while a check runs, as the rail's icon does.
  if (status.state === "ready" || status.state === "asking")
    return readyLine(status);
  if (checking)
    return { icon: "spinner", words: t("update.checking"), action: null };
  switch (status.state) {
    case "current":
      return {
        icon: "check",
        words: t("update.current"),
        action: { label: "update.check", run: check },
      };
    case "downloading":
      return {
        icon: "spinner",
        words:
          status.percent === null
            ? t("update.downloading", { version: status.version })
            : t("update.downloadingPercent", {
                version: status.version,
                percent: status.percent,
              }),
        action: null,
      };
    case "installing":
      return {
        icon: "spinner",
        words: t("update.installing", { version: status.version }),
        action: null,
      };
    case "failed":
      if (status.version === null)
        return {
          icon: "error",
          words: t(
            status.reason === "check" ? "update.checkFailed" : "update.unread",
          ),
          action: { label: "runner.tryAgain", run: check },
        };
      return {
        icon: "error",
        words: t(failedWords[status.reason], { version: status.version }),
        // The member's click is for the version and action they see here, and for no other.
        action: {
          label: "runner.tryAgain",
          run: () => window.updates.install(status.version, status.action),
        },
      };
  }
}

function UpdateState({ updates }: { updates: Updates }) {
  const { icon, words, action } = updateLine(updates);
  return (
    <>
      <p
        role="status"
        className="flex items-start gap-2 text-fg-2 text-ui [&>svg]:mt-px"
      >
        {icon === "check" && <CheckIcon />}
        {icon === "spinner" && <Spinner />}
        {icon === "error" && <ErrorIcon />}
        {words}
      </p>
      {action && (
        <button
          type="button"
          onClick={() => action.run()}
          className={`mt-1 ${action.label === "update.restart" ? primaryButton : secondaryButton}`}
        >
          {t(action.label)}
        </button>
      )}
    </>
  );
}

/**
 * A model's row of its provider's list. Turned off where only the models on show, it goes, here
 * or in another window: focus on its switch stays near, on Show all, as it goes (`focus.ts`).
 */
function ModelRow({
  model,
  disabled,
  onChange,
  showAll,
}: {
  model: Model;
  disabled: boolean;
  onChange: (shown: boolean) => void;
  showAll: RefObject<HTMLButtonElement | null>;
}) {
  const handOn = useHandOnFocus(() => showAll.current);
  return (
    <tr {...handOn} className="h-8 border-line border-t">
      <td className="max-w-0 truncate pe-3" title={model.displayName}>
        {model.displayName}
      </td>
      <td className="text-fg-2 tabular-nums">
        {windowLabel(model.contextWindow)}
      </td>
      <td className="text-fg-2">
        {t(model.readsImages ? "modelPicker.textImages" : "modelPicker.text")}
      </td>
      <td>
        <span className="flex justify-end">
          <Switch
            label={model.displayName}
            on={model.shown}
            disabled={disabled}
            onChange={onChange}
          />
        </span>
      </td>
    </tr>
  );
}
