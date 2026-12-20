import * as Menu from "@radix-ui/react-dropdown-menu";
import type {
  Agent,
  AgentFeatures,
  Model,
  ModelAlias,
  ModelSelection,
} from "@yourterms/protocol";
import { useId, useRef, useState } from "react";
import { ColorChoice, NameHint, nameCheck } from "../Avatar.tsx";
import { shortTokens } from "../chat/context.ts";
import { CheckIcon, ChevronDownIcon, ErrorIcon, Spinner } from "../icons.tsx";
import { primaryButton, selectTrigger, textField } from "../look.ts";
import { menuItem, selectContent } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import type { AgentMenu } from "../runner/agentMenu.ts";
import type { AgentChange } from "../sidebar/AgentRow.tsx";
import { ModelField, ModelPicker } from "./ModelPicker.tsx";
import { sameSelection, selectionIssue } from "./models.ts";
import { Instructions, LoadState, Switch, useLoad } from "./tabParts.tsx";

/**
 * The settings the member edited, before Save changes: only those, so a field changed elsewhere
 * meanwhile, such as the model in another window, is not sent back as it was.
 */
export type SettingsDraft = Partial<
  Pick<Agent, "name" | "color" | "compactAt">
> &
  Pick<AgentChange, "instructions" | "features"> & {
    selection?: ModelSelection;
  };

const advanced = [
  "memory",
  "skills",
  "learning",
  "routines",
  "conversationSearch",
] as const;

/** A switch is independent of every other switch, including edits in another window. */
function changedFeatures(
  draft: AgentChange["features"],
  saved: AgentChange["features"],
): Pick<AgentChange, "features"> {
  const features: Partial<AgentFeatures> = {};
  for (const key of advanced) {
    const value = draft?.[key];
    if (value !== undefined && value !== saved?.[key]) features[key] = value;
  }
  return Object.keys(features).length ? { features } : {};
}

/**
 * The amounts Compact automatically at offers below When full: tokens, as Claude Code's
 * `/autocompact` takes them, each only where the agent's model has a larger window.
 */
const COMPACT_AMOUNTS = [100_000, 200_000, 400_000, 600_000, 800_000];

/** What the edited fields change of the agent, or null when they change nothing. */
export function changeOf(
  agent: Agent,
  draft: SettingsDraft,
  instructions?: string,
): AgentChange | null {
  const name = draft.name?.trim();
  const change: AgentChange = {
    ...changedFeatures(draft.features, agent.features),
    ...(draft.instructions !== undefined &&
      draft.instructions !== instructions && {
        instructions: draft.instructions,
      }),
    ...(name !== undefined && name !== agent.name && { name }),
    ...(draft.color !== undefined &&
      draft.color !== agent.color && { color: draft.color }),
    ...(draft.selection &&
      !sameSelection(draft.selection, agent) && { selection: draft.selection }),
    ...(draft.compactAt !== undefined &&
      draft.compactAt !== agent.compactAt && { compactAt: draft.compactAt }),
  };
  return Object.keys(change).length === 0 ? null : change;
}

/**
 * The draft once `saved` was saved: the fields that still hold what it sent go, and any edited
 * again while it was on its way stay; null when none is left.
 */
export function afterSave(
  draft: SettingsDraft | null,
  saved: AgentChange,
): SettingsDraft | null {
  if (draft === null) return null;
  const left: SettingsDraft = {
    ...changedFeatures(draft.features, saved.features),
    ...(draft.instructions !== undefined &&
      draft.instructions !== saved.instructions && {
        instructions: draft.instructions,
      }),
    ...(draft.name !== undefined &&
      draft.name.trim() !== saved.name && { name: draft.name }),
    ...(draft.color !== undefined &&
      draft.color !== saved.color && { color: draft.color }),
    ...(draft.selection &&
      (!saved.selection ||
        !sameSelection(draft.selection, saved.selection)) && {
        selection: draft.selection,
      }),
    ...(draft.compactAt !== undefined &&
      draft.compactAt !== saved.compactAt && { compactAt: draft.compactAt }),
  };
  return Object.keys(left).length === 0 ? null : left;
}

// One Save changes for the agent's identity, instructions, model and advanced controls.
// The details keep the draft across tabs so Close can ask before dropping it.
export function SettingsTab({
  agent,
  menu,
  instructions,
  ready,
  draft,
  onDraft,
  onSave,
  onSaved,
  models,
  aliases,
  modelsVerified,
  onManageModels,
}: {
  agent: Agent;
  menu: AgentMenu;
  instructions: string | undefined;
  ready: boolean;
  /** The host's models: the last known ones until it confirms them (`modelsVerified`). */
  models: Model[];
  aliases: ModelAlias[];
  modelsVerified: boolean;
  /** The fields the member edited, or null while it is the agent as saved. */
  draft: SettingsDraft | null;
  onDraft: (draft: SettingsDraft) => void;
  /** Resolves the changed agent, or the catalogue key of why not. */
  onSave: (change: AgentChange) => Promise<Agent | MessageKey>;
  /** `change` was saved: the details clear from the draft what it sent (`afterSave`). */
  onSaved: (change: AgentChange) => void;
  onManageModels: (from: HTMLElement | null) => void;
}) {
  const shown = {
    name: agent.name,
    color: agent.color,
    selection: agent,
    compactAt: agent.compactAt,
    ...draft,
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [saved, setSaved] = useState(false);
  const field = useId();
  const hint = useId();
  const change = changeOf(agent, shown, instructions);
  const { valid, problem } = nameCheck(shown.name, draft?.name !== undefined);
  const issue = selectionIssue(change?.selection, models, aliases);
  const warning = issue ?? error;
  const disabled = change === null || !valid || !ready || saving || !!issue;
  const load = useLoad(
    () =>
      ready && agent.features
        ? menu.loadInstructions(agent.id)
        : Promise.resolve(null),
    `${agent.id} ${ready} ${!!agent.features}`,
  );
  const features = agent.features;
  const advancedId = useId();

  return (
    <form
      className="flex h-full flex-col"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled) return;
        setSaving(true);
        const saved = await onSave(change);
        setSaving(false);
        const failed = typeof saved === "string" ? saved : null;
        setError(failed);
        setSaved(failed === null);
        if (failed === null) {
          if (change.instructions !== undefined)
            menu.setInstructions(agent.id, change.instructions);
          onSaved(change);
        }
      }}
    >
      {/* The fields wait while Save changes is on its way, so no edit is lost when it lands. */}
      <div
        inert={saving}
        className="min-h-0 flex-1 overflow-y-auto scroll-py-1 px-6 pb-6 max-[760px]:px-4"
      >
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 py-3 min-[960px]:grid-cols-[minmax(0,1fr)_auto]">
          <div className="grid gap-1">
            <label htmlFor={field} className="font-medium">
              {t("agent.name")}
            </label>
            <input
              id={field}
              value={shown.name}
              aria-describedby={hint}
              aria-invalid={problem !== null}
              onChange={(event) =>
                onDraft({ ...draft, name: event.target.value })
              }
              className={textField}
            />
            <NameHint id={hint} problem={problem}>
              {t("agent.nameDescription")}
            </NameHint>
          </div>
          <ColorChoice
            value={shown.color}
            onChange={(color) => onDraft({ ...draft, color })}
            kind="agent"
          />
        </div>
        {features && (
          <div className="border-line border-b py-3">
            {instructions === undefined && draft?.instructions === undefined ? (
              <LoadState load={load} label="settings.loadingInstructions" />
            ) : (
              <Instructions
                text={draft?.instructions ?? instructions ?? ""}
                onChange={(instructions) => onDraft({ ...draft, instructions })}
              />
            )}
          </div>
        )}
        <ModelChoice
          value={shown.selection}
          saved={agent}
          models={models}
          aliases={aliases}
          verified={modelsVerified}
          onChange={(selection) => onDraft({ ...draft, selection })}
          onManage={onManageModels}
        />
        <CompactChoice
          value={shown.compactAt}
          limit={
            models.find(({ id }) => id === shown.selection.modelId)
              ?.contextLimit
          }
          onChange={(compactAt) => onDraft({ ...draft, compactAt })}
        />
        {features && (
          <details className="group/advanced border-line border-t py-3">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-2 rounded-lg font-semibold [&>svg]:-rotate-90 [&>svg]:transition-transform [&>svg]:duration-150 group-open/advanced:[&>svg]:rotate-0">
              <ChevronDownIcon />
              {t("settings.advanced")}
            </summary>
            <p className="mt-1 mb-2 text-fg-3 text-ui">
              {t("settings.advancedHint")}
            </p>
            {advanced.map((key) => (
              <div
                key={key}
                className="flex items-center justify-between gap-4 border-line border-t py-3"
              >
                <div className="grid gap-1">
                  <span className="font-medium">{t(`settings.${key}`)}</span>
                  <p className="text-fg-3 text-ui" id={`${advancedId}-${key}`}>
                    {t(`settings.${key}Hint`)}
                  </p>
                </div>
                <Switch
                  label={t(`settings.${key}`)}
                  describedBy={`${advancedId}-${key}`}
                  on={draft?.features?.[key] ?? features[key]}
                  disabled={!ready || saving}
                  onChange={(on) =>
                    onDraft({
                      ...draft,
                      features: { ...draft?.features, [key]: on },
                    })
                  }
                />
              </div>
            ))}
          </details>
        )}
      </div>
      {/* Save changes and the host's refusal stay in view below the scrolling fields, as Add
          connection's actions do. */}
      <div className="grid gap-3 border-line border-t bg-window px-6 py-4 max-[760px]:px-4">
        {warning && (
          <p role="alert" className="flex items-start gap-2 text-ui">
            <ErrorIcon />
            {t(warning)}
          </p>
        )}
        <div className="flex flex-row-reverse items-center gap-3">
          <button
            type="submit"
            aria-disabled={disabled}
            className={primaryButton}
          >
            {saving && <Spinner />}
            {t("settings.save")}
          </button>
          <span role="status" className="text-fg-2 text-small">
            {saved && change === null && t("dialog.saved")}
          </span>
        </div>
      </div>
    </form>
  );
}

// The agent's model, with its label and hint: the picker's closed control, which opens the
// picker (`ModelPicker`), keeping the saved model in it while that is switched off. The last
// known list shows unchangeable until the host confirms it.
function ModelChoice({
  value,
  saved,
  models,
  aliases,
  verified,
  onChange,
  onManage,
}: {
  value: ModelSelection;
  saved: ModelSelection;
  models: Model[];
  aliases: ModelAlias[];
  verified: boolean;
  onChange: (selection: ModelSelection) => void;
  onManage: (from: HTMLElement | null) => void;
}) {
  const label = useId();
  const control = useRef<HTMLButtonElement>(null);
  return (
    <div className="grid min-w-0 items-center gap-x-6 gap-y-1 border-line border-b py-3 min-[960px]:grid-cols-[minmax(0,1fr)_288px]">
      <span id={label} className="font-medium">
        {t("settings.model")}
      </span>
      <ModelPicker
        value={value}
        kept={saved.modelId}
        models={models}
        aliases={aliases}
        from={[saved]}
        onChange={onChange}
        onManage={() => onManage(control.current)}
      >
        <ModelField
          ref={control}
          model={models.find(({ id }) => id === value.modelId)}
          alias={aliases.find(({ id }) => id === value.aliasId)}
          selection={value}
          valueId={`${label}-value`}
          disabled={!verified}
          aria-labelledby={label}
          aria-describedby={`${label}-value ${label}-hint`}
          className="w-full min-w-0 min-[960px]:row-span-2"
        />
      </ModelPicker>
      <span id={`${label}-hint`} className="text-fg-3 text-ui">
        {t(verified ? "settings.modelHint" : "model.loading")}
      </span>
    </div>
  );
}

// Where the agent's chats compact on their own: When full, the default, or one of the amounts
// below where the chosen model compacts by default (`contextLimit`), as Claude Code's
// `/autocompact` takes a token amount. A saved amount that model's limit comes before stays chosen
// and listed, and the hint says the model's limit takes precedence.
function CompactChoice({
  value,
  limit,
  onChange,
}: {
  value: number | null;
  /** The chosen model's default compaction limit; undefined while the host does not list it. */
  limit: number | undefined;
  onChange: (compactAt: number | null) => void;
}) {
  const label = useId();
  const amounts = COMPACT_AMOUNTS.filter(
    (amount) => amount === value || (limit !== undefined && amount < limit),
  );
  const capped = value !== null && limit !== undefined && value >= limit;
  const text = (amount: number | null) =>
    amount === null
      ? t("settings.compactWhenFull")
      : t("settings.compactAtTokens", { size: shortTokens(amount) });
  return (
    <div className="grid min-w-0 items-center gap-x-6 gap-y-1 py-3 min-[960px]:grid-cols-[minmax(0,1fr)_288px]">
      <span id={label} className="font-medium">
        {t("settings.compactAt")}
      </span>
      <Menu.Root modal={false}>
        <Menu.Trigger
          aria-labelledby={label}
          aria-describedby={`${label}-value ${label}-hint`}
          className={`${selectTrigger} min-w-0 min-[960px]:row-span-2`}
        >
          <span
            id={`${label}-value`}
            className="min-w-0 flex-1 truncate text-start"
          >
            {text(value)}
          </span>
          <ChevronDownIcon />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            align="start"
            sideOffset={4}
            collisionPadding={16}
            className={selectContent}
          >
            <Menu.RadioGroup
              value={String(value)}
              onValueChange={(chosen) =>
                onChange(chosen === "null" ? null : Number(chosen))
              }
            >
              {[null, ...amounts].map((amount) => (
                <Menu.RadioItem
                  key={String(amount)}
                  value={String(amount)}
                  className={menuItem}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {text(amount)}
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
      <span id={`${label}-hint`} className="text-fg-3 text-ui">
        {capped
          ? t("settings.compactAtCapped", {
              limit: shortTokens(limit),
              chosen: shortTokens(value),
            })
          : t("settings.compactAtHint")}
      </span>
    </div>
  );
}
