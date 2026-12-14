// The rules for which model a thread, an agent or a member's text may use, which the protocol's
// methods and the turns share.

import type { Model } from "@yourterms/protocol";
import {
  type ConfiguredModel,
  contextLimit,
  stepAllowance,
} from "./counting.ts";
import { RequestError } from "./request-error.ts";
import type { Core } from "./runner.ts";

export type ModelRules = ReturnType<typeof modelRules>;

export function modelRules({ store, models }: Pick<Core, "store" | "models">) {
  /**
   * A model the runner has, which can read whole each answer of the member's still to reach the
   * agent's conversations: an answer accepted for the model before stays readable, and the
   * member can change the model once the agent has read it.
   */
  function requireAnswersFit(agentId: string, modelId: string): void {
    const model = requireListed(modelId);
    const longest = store.longestUnsentAnswer(store.agentThreads(agentId));
    if (longest > stepAllowance(model))
      throw new RequestError(
        "text_too_long",
        "An answer waiting for the agent is longer than that model reads at once. Change the model once the agent has read it.",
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
  function requireAssignable(modelId: string): void {
    const model = requireListed(modelId);
    if (!(store.shownModel(modelId) ?? !model.startsHidden))
      throw new RequestError(
        "model_unavailable",
        "That model is turned off on the Models page.",
      );
    if (model.forAgents === false)
      throw new RequestError(
        "model_unavailable",
        "That model cannot run an agent on its route.",
      );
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
        "That model is not on this runner.",
      );
    return model;
  }

  function requireModel(id: string): ConfiguredModel {
    const model = modelOf(id);
    if (!models.ready || model === undefined) {
      throw new RequestError(
        "model_unavailable",
        "That model cannot take a message now.",
      );
    }
    return model;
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
    requireAnswersFit,
    listedModels,
    requireAssignable,
    newAgentModel,
    modelOf,
    requireListed,
    requireModel,
    requireFits,
  };
}
