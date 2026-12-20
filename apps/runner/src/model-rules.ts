// The rules for which model a thread, an agent or a member's text may use, which the protocol's
// methods and the turns share.

import type { Model, ModelSelection } from "@yourterms/protocol";
import {
  type ConfiguredModel,
  contextLimit,
  stepAllowance,
  supportsEffort,
} from "./counting.ts";
import { charactersOf, waitingFollowUps } from "./follow-ups.ts";
import { RequestError } from "./request-error.ts";
import type { Core } from "./runner.ts";
import type { Store } from "./store.ts";

export function sameSelection(a: ModelSelection, b: ModelSelection): boolean {
  return (
    a.modelId === b.modelId && a.effort === b.effort && a.aliasId === b.aliasId
  );
}

/** A new thread can inherit from an assignment awaiting its upgrade. Keep that model directly. */
export function inheritedSelection(
  store: Store,
  { aliasId, modelId, effort }: ModelSelection,
): ModelSelection {
  if (aliasId !== undefined) {
    const alias = store.modelAlias(aliasId);
    if (alias?.modelId !== modelId || alias.effort !== effort)
      return { modelId, effort };
  }
  return { modelId, effort, aliasId };
}

/** Never send work to a target that changed since the member saw the picker. */
export function checkAliasTarget(
  store: Store,
  selection: ModelSelection,
): void {
  if (selection.aliasId !== inheritedSelection(store, selection).aliasId)
    throw new RequestError(
      "model_unavailable",
      "This alias changed or was removed. Choose a model again.",
    );
}

export type ModelRules = ReturnType<typeof modelRules>;

export function modelRules({ store, models }: Pick<Core, "store" | "models">) {
  /** Queued messages start their own turn. An answer can instead name its original card. */
  function queueFits(threadId: string, allowance: number): boolean {
    return waitingFollowUps(store, threadId).every(
      ({ item }) => charactersOf(store, item) <= allowance,
    );
  }

  function requireQueueFits(threadId: string, model: ConfiguredModel): void {
    if (!queueFits(threadId, stepAllowance(model)))
      throw new RequestError(
        "text_too_long",
        "A queued message is too long for this model. Wait for the agent to read it or withdraw the message, then try again.",
      );
  }

  /** The models as `model/list` sends them, each switched on or off as the member left it. */
  function listedModels(list: ConfiguredModel[]): Model[] {
    const switched = store.shownModels();
    return list.map((model) => ({
      id: model.id,
      displayName: model.displayName,
      contextWindow: model.publishedWindow ?? model.contextWindow,
      contextLimit: contextLimit(model),
      provider: model.provider,
      efforts: model.efforts,
      readsImages: model.readsImages,
      retiresOn: model.retiresOn ?? null,
      shown: switched.get(model.id) ?? !model.startsHidden,
      forAgents: model.forAgents ?? true,
    }));
  }

  /**
   * A model an agent can be given now: listed, switched on for the pickers (the member's choice on
   * the Models page, also for a request held through a reconnect) and able to run an agent's
   * requests. Only a new model is checked: an agent keeps its own model when it is switched off.
   */
  function requireAssignable(modelId: string): ConfiguredModel {
    const model = requireListed(modelId);
    if (!(store.shownModel(modelId) ?? !model.startsHidden))
      throw new RequestError(
        "model_unavailable",
        "That model is turned off on the Models page.",
      );
    if (model.forAgents === false)
      throw new RequestError(
        "model_unavailable",
        "This model can’t use the tools your agent needs on this provider.",
      );
    return model;
  }

  function requireSelection(selection: ModelSelection): ConfiguredModel {
    checkAliasTarget(store, selection);
    return requireEffort(requireAssignable(selection.modelId), selection);
  }

  function requireEffort(
    model: ConfiguredModel,
    { effort }: ModelSelection,
  ): ConfiguredModel {
    if (!supportsEffort(model, effort))
      throw new RequestError(
        "model_unavailable",
        "This model no longer offers the selected reasoning effort. Select the model name and choose a different effort or model.",
      );
    return model;
  }

  /**
   * The model a new agent gets when it names none: the default when an agent can be given it now
   * (`requireAssignable`'s rule: listed, switched on and able to run an agent), else the first
   * model that can be, so whichever keys are set their models serve; undefined when none can.
   */
  function newAgentModel(): string | undefined {
    const usable = listedModels(models.list).filter(
      ({ shown, forAgents }) => shown && forAgents,
    );
    return (usable.find(({ id }) => id === models.defaultModelId) ?? usable[0])
      ?.id;
  }

  /** The model `id` names, if the runner has it. */
  function modelOf(id: string | undefined): ConfiguredModel | undefined {
    return models.list.find((model) => model.id === id);
  }

  /** A model the runner has, whether or not it can take a turn now. */
  function requireListed(modelId: string): ConfiguredModel {
    const model = modelOf(modelId);
    if (model === undefined)
      throw new RequestError(
        "model_unavailable",
        "This model isn’t available on the agent host. Choose another model.",
      );
    return model;
  }

  /** Existing choices can stay hidden from pickers, but must still be usable before accepting work. */
  function requireModel(selection: ModelSelection): ConfiguredModel {
    const model = modelOf(selection.modelId);
    if (!models.ready || model === undefined) {
      throw new RequestError(
        "model_unavailable",
        "That model cannot take a message now.",
      );
    }
    return requireEffort(model, selection);
  }

  /**
   * Refuses a member's text longer than the model's step allowance: the model reads a
   * message or answer whole, so a longer one is to be attached as a file instead.
   */
  function requireFits(
    characters: number,
    model: ConfiguredModel,
    what: string,
  ): void {
    const allowance = Math.floor(stepAllowance(model));
    if (characters > allowance)
      throw new RequestError(
        "text_too_long",
        `${what} has ${characters} characters, more than the ${allowance} this model reads at once.`,
      );
  }
  return {
    queueFits,
    requireQueueFits,
    listedModels,
    requireSelection,
    newAgentModel,
    modelOf,
    requireListed,
    requireModel,
    requireFits,
  };
}
