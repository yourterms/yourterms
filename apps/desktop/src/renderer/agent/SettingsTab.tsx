import * as Menu from "@radix-ui/react-dropdown-menu";
import type { Agent, Model } from "@yourterms/protocol";
import { useId, useRef, useState } from "react";
import { ColorChoice, NameHint, nameCheck } from "../Avatar.tsx";
import { shortTokens } from "../chat/context.ts";
import { CheckIcon, ChevronDownIcon, ErrorIcon, Spinner } from "../icons.tsx";
import { primaryButton } from "../look.ts";
import { menuItem, selectContent } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import type { AgentChange } from "../sidebar/AgentRow.tsx";
import { ModelField, ModelPicker } from "./ModelPicker.tsx";

/**
 * The settings the member edited, before Save changes: only those, so a field changed elsewhere
 * meanwhile, such as the model in another window, is not sent back as it was.
 */
export type SettingsDraft = Partial<
  Pick<Agent, "name" | "color" | "modelId" | "compactAt">
>;

/**
 * The amounts Compact automatically at offers below When full: tokens, as Claude Code's
 * `/autocompact` takes them, each only where the agent's model has a larger window.
 */
const COMPACT_AMOUNTS = [100_000, 200_000, 400_000, 600_000, 800_000];

/** What the edited fields change of the agent, or null when they change nothing. */
export function changeOf(
  agent: Agent,
  draft: SettingsDraft,
): AgentChange | null {
  const name = draft.name?.trim();
  const change: AgentChange = {
    ...(name !== undefined && name !== agent.name && { name }),
    ...(draft.color !== undefined &&
      draft.color !== agent.color && { color: draft.color }),
    ...(draft.modelId !== undefined &&
      draft.modelId !== agent.modelId && { modelId: draft.modelId }),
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
    ...(draft.name !== undefined &&
      draft.name.trim() !== saved.name && { name: draft.name }),
    ...(draft.color !== undefined &&
      draft.color !== saved.color && { color: draft.color }),
    ...(draft.modelId !== undefined &&
      draft.modelId !== saved.modelId && { modelId: draft.modelId }),
    ...(draft.compactAt !== undefined &&
      draft.compactAt !== saved.compactAt && { compactAt: draft.compactAt }),
  };
  return Object.keys(left).length === 0 ? null : left;
}

// The Settings tab of the agent's details, as Slack and Claude keep an item's own settings in its
// details: the name and the colour, the model its chat and threads run on, as Hermes keeps a main
// model in its settings, and where they compact on their own; the details' head shows the avatar
// and, for the primary agent, its star (another agent becomes primary from its own menu). One Save
// changes, enabled once something changed, sends what changed; it waits with a spinner, the fields
// with it, and stays with the host's reason when refused.
// The details hold the draft, so Close asks before it drops unsaved changes.
export function SettingsTab({
  agent,
  ready,
  draft,
  onDraft,
  onSave,
  onSaved,
  models,
  modelsVerified,
  onManageModels,
}: {
  agent: Agent;
  ready: boolean;
  /** The host's models: the last known ones until it confirms them (`modelsVerified`). */
  models: Model[];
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
    modelId: agent.modelId,
    compactAt: agent.compactAt,
    ...draft,
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [saved, setSaved] = useState(false);
  const field = useId();
  const hint = useId();
  const change = changeOf(agent, shown);
  const { valid, problem } = nameCheck(shown.name, draft?.name !== undefined);

  return (
    <form
      className="grid gap-5"
      onSubmit={async (event) => {
        event.preventDefault();
        if (change === null || !valid || !ready || saving) return;
        // A model switched off since it was picked, here or in another window, is not saved.
        const model = models.find(({ id }) => id === change.modelId);
        if (model && (!model.shown || !model.forAgents)) {
          setError("settings.modelOff");
          setSaved(false);
          return;
        }
        setSaving(true);
        const saved = await onSave(change);
        setSaving(false);
        const failed = typeof saved === "string" ? saved : null;
        setError(failed);
        setSaved(failed === null);
        if (failed === null) onSaved(change);
      }}
    >
      {/* The fields wait while Save changes is on its way, so no edit is lost when it lands. */}
      <fieldset disabled={saving} className="grid max-w-md gap-5">
        <div className="grid gap-1.5">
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
            className="h-9 rounded-lg border border-line-contrast bg-window px-3 text-body aria-invalid:border-error-edge"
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
        <ModelChoice
          value={shown.modelId}
          saved={agent.modelId}
          models={models}
          verified={modelsVerified}
          onChange={(modelId) => onDraft({ ...draft, modelId })}
          onManage={onManageModels}
        />
        <CompactChoice
          value={shown.compactAt}
          limit={models.find(({ id }) => id === shown.modelId)?.contextLimit}
          onChange={(compactAt) => onDraft({ ...draft, compactAt })}
        />
      </fieldset>
      {/* Save changes and the host's refusal stay in view below the scrolling fields, as Add
          connection's actions do. */}
      <div className="sticky -bottom-5 -mx-5 -mb-5 grid gap-3 border-line border-t bg-card px-5 py-4">
        {error && (
          <p role="alert" className="flex items-start gap-2 text-ui">
            <ErrorIcon />
            {t(error)}
          </p>
        )}
        <div className="flex items-center gap-3">
          <button
            type="submit"
            aria-disabled={change === null || !valid || !ready || saving}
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
  verified,
  onChange,
  onManage,
}: {
  value: string;
  saved: string;
  models: Model[];
  verified: boolean;
  onChange: (modelId: string) => void;
  onManage: (from: HTMLElement | null) => void;
}) {
  const label = useId();
  const control = useRef<HTMLButtonElement>(null);
  return (
    <div className="grid justify-items-start gap-1.5">
      <span id={label} className="font-medium">
        {t("settings.model")}
      </span>
      <ModelPicker
        value={value}
        kept={saved}
        models={models}
        onChange={onChange}
        onManage={() => onManage(control.current)}
      >
        <ModelField
          ref={control}
          model={models.find(({ id }) => id === value)}
          value={value}
          valueId={`${label}-value`}
          disabled={!verified}
          aria-labelledby={label}
          aria-describedby={`${label}-value ${label}-hint`}
          className="min-w-72 max-w-full"
        />
      </ModelPicker>
      <span id={`${label}-hint`} className="text-fg-2 text-small">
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
    <div className="grid justify-items-start gap-1.5">
      <span id={label} className="font-medium">
        {t("settings.compactAt")}
      </span>
      <Menu.Root modal={false}>
        <Menu.Trigger
          aria-labelledby={label}
          aria-describedby={`${label}-value ${label}-hint`}
          className="control flex h-9 min-w-60 max-w-full items-center gap-2 rounded-lg border border-line-contrast bg-window px-3 text-body hover:bg-hover data-[state=open]:bg-hover"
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
      <span id={`${label}-hint`} className="text-fg-2 text-small">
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
