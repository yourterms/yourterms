import type {
  Model,
  ModelAlias,
  ModelSelection,
  Thread,
  Turn,
} from "@yourterms/protocol";
import { createContext, useContext } from "react";
import {
  effortLabel,
  ModelPicker,
  selectionLabel,
} from "../agent/ModelPicker.tsx";
import { sameSelection } from "../agent/models.ts";
import type { PaneOf } from "../Conversation.tsx";
import { ChevronDownIcon } from "../icons.tsx";
import { type MessageKey, t } from "../messages.ts";

type Choices = {
  agent: ModelSelection;
  models: Model[];
  aliases: ModelAlias[];
};

/** The same agent and catalogue for the composer, message links and the Threads tab. */
export const ThreadModels = createContext<Choices | null>(null);

function compactSelection(value: ModelSelection, { models, aliases }: Choices) {
  const alias = aliases.find(({ id }) => id === value.aliasId);
  const model = models.find(({ id }) => id === value.modelId);
  const ambiguous =
    !alias &&
    model &&
    models.some(
      (other) =>
        other.displayName === model.displayName &&
        other.provider.id !== model.provider.id &&
        other.shown &&
        other.forAgents,
    );
  return [
    alias?.name ?? model?.displayName ?? value.modelId,
    ambiguous && model.provider.name,
    value.effort && effortLabel(value.effort),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Only an override needs a label beside its title. Keep the whole selection available on hover
 * and to screen readers even when the visible name is an alias or has to be cut short. */
export function useThreadModel(value?: ModelSelection) {
  const choices = useContext(ThreadModels);
  if (!choices || !value || sameSelection(value, choices.agent)) return null;
  const detail = selectionLabel(value, choices.models, choices.aliases);
  return {
    detail,
    label: (
      <span
        className="truncate font-normal text-fg-3 text-small"
        title={detail}
      >
        <span aria-hidden>{compactSelection(value, choices)}</span>
        <span className="sr-only">{detail}</span>
      </span>
    ),
  };
}

function scopeOf(pane: PaneOf | undefined, thread: Thread | null) {
  if (!pane) return "main";
  if (thread) return "thread";
  return pane.parentRef ? "branch" : "fresh";
}

/** The next reply's model. A running reply keeps the selection it started with. */
export function ModelChoice({
  pane,
  thread,
  running,
  disabled,
  onDraft,
  onSwitch,
}: {
  pane?: PaneOf;
  thread: Thread | null;
  running?: Turn;
  disabled: boolean;
  onDraft: (selection: ModelSelection) => void;
  onSwitch: (
    threadId: string,
    selection: ModelSelection,
  ) => Promise<MessageKey | null>;
}) {
  const choices = useContext(ThreadModels);
  if (!choices) return null;
  const { agent, models, aliases } = choices;
  const scope = scopeOf(pane, thread);
  const value = pane
    ? (thread ?? pane.selection ?? pane.source ?? agent)
    : agent;
  const pending =
    running &&
    running.id === thread?.activeTurnId &&
    !sameSelection(running, value);
  const override = scope !== "main" && !sameSelection(agent, value);
  const next = selectionLabel(value, models, aliases);
  const selection = pending
    ? t("modelPicker.nextReply", {
        current: selectionLabel(running, models, aliases),
        next,
      })
    : next;
  return (
    <ModelPicker
      models={models}
      aliases={aliases}
      value={value}
      from={[value]}
      fresh={scope === "main" || scope === "fresh"}
      note={
        <>
          {t(`modelPicker.${scope}`)}
          {pending && <p className="font-medium">{selection}</p>}
        </>
      }
      onChange={(choice) => {
        if (disabled || sameSelection(choice, value)) return;
        if (pane && thread) return onSwitch(thread.id, choice);
        onDraft(choice);
      }}
    >
      <button
        type="button"
        disabled={disabled}
        aria-label={t("modelPicker.button", { selection })}
        title={selection}
        className="control flex h-8 min-w-0 items-center gap-1 rounded-lg px-2 text-start text-fg-2 text-small hover:bg-hover hover:text-fg data-[state=open]:bg-hover @max-[441px]:px-1 [&>svg]:flex-none"
      >
        <span className="grid min-w-0 leading-4">
          <span
            className={`truncate ${pending || override ? "font-medium text-fg" : ""}`}
          >
            {compactSelection(value, choices)}
          </span>
          {(pending || override) && (
            <span className="truncate text-fg-3">
              {t(pending ? "modelPicker.pending" : "modelPicker.threadOnly")}
            </span>
          )}
        </span>
        <ChevronDownIcon />
      </button>
    </ModelPicker>
  );
}
