// What the model picker and the Models page show of the host's models: a section per provider,
// each with its first models and the rest folded, a search across every provider, only the models
// switched on, and one model change for several agents at once.
import type {
  Agent,
  ClientResult,
  Model,
  ModelAlias,
  ModelSelection,
} from "@yourterms/protocol";
import { matchesAll, searchWords } from "../search.ts";

/**
 * The models a provider's section shows before "N more models": the first in the host's list,
 * since it sends no release dates to tell the newest by.
 */
export const SHORTLIST = 3;

/** The most rows a long list adds at a time ("Show 50 more"), so a list of hundreds stays quick. */
export const PAGE = 50;

/** The most rows a list shows however often Show more is chosen; past it, the search narrows. */
export const MAX_ROWS = 200;

type ProviderSection = { provider: Model["provider"]; models: Model[] };

/** The models by provider, each section and its models in the order the host lists them. */
export function providerSections(models: Model[]): ProviderSection[] {
  const sections = new Map<string, ProviderSection>();
  for (const model of models) {
    const section = sections.get(model.provider.id);
    if (section) section.models.push(model);
    else
      sections.set(model.provider.id, {
        provider: model.provider,
        models: [model],
      });
  }
  return [...sections.values()];
}

/**
 * The models a picker offers: those switched on, and the agent's saved model `kept` also while it
 * is switched off, so it stays in view until another is chosen.
 */
export function pickable(models: Model[], kept: string | null): Model[] {
  return models.filter((model) => model.shown || model.id === kept);
}

/**
 * The models where each word of `query` starts a word of the name or the provider's name, as the
 * app's other searches match, or is part of the provider's name ("router" finds OpenRouter),
 * across every provider; every model for a query without words.
 */
export function searchModels(models: Model[], query: string): Model[] {
  const words = searchWords(query);
  if (words.length === 0) return models;
  return models.filter((model) => {
    const provider = model.provider.name.toLowerCase();
    return words.every(
      (word) =>
        provider.includes(word) ||
        matchesAll(`${model.displayName} ${model.provider.name}`, [word]),
    );
  });
}

/**
 * A list's rows while folded: its first `limit` models, and the one `chosen` where it comes later,
 * in its place; `more` counts the rest, which "N more models" shows.
 */
export function folded(
  models: Model[],
  chosen: string | null,
  limit = SHORTLIST,
): { rows: Model[]; more: number } {
  const rows = models.filter(
    (model, index) => index < limit || model.id === chosen,
  );
  return { rows, more: models.length - rows.length };
}

/** A direct choice and an alias for the same model differ when the alias is upgraded. */
export function sameSelection(a: ModelSelection, b: ModelSelection): boolean {
  return (
    a.modelId === b.modelId && a.effort === b.effort && a.aliasId === b.aliasId
  );
}

/** A draft keeps the selection the member saw, even when another window changes an alias. */
export function staleAlias(
  selection: ModelSelection | null,
  aliases: ModelAlias[],
) {
  if (!selection?.aliasId) return false;
  const alias = aliases.find(({ id }) => id === selection.aliasId);
  return (
    alias?.modelId !== selection.modelId || alias.effort !== selection.effort
  );
}

/** A saved or inherited selection may outlive a provider's support for that effort. */
export function effortIssue(
  selection: ModelSelection,
  model: Model | undefined,
) {
  return model && selection.effort && !model.efforts?.includes(selection.effort)
    ? ("modelPicker.unavailableEffort" as const)
    : null;
}

export function selectionIssue(
  selection: ModelSelection | undefined,
  models: Model[],
  aliases: ModelAlias[],
) {
  if (!selection) return null;
  if (staleAlias(selection, aliases)) return "alias.reselect";
  return modelIssue(
    selection,
    models.find(({ id }) => id === selection.modelId),
  );
}

/** A new assignment and a new target for an alias need the same checks. */
export function modelIssue(
  selection: ModelSelection,
  model: Model | undefined,
) {
  if (!model) return "alias.unavailable";
  if (!model.shown) return "settings.modelOff";
  if (!model.forAgents) return "modelPicker.notForAgentsWhy";
  return effortIssue(selection, model);
}

/** Do not carry effort between models, or from an alias to a direct choice. */
export function selectionOf(
  model: Model,
  saved: ModelSelection | null,
  alias?: ModelAlias,
): ModelSelection {
  const effort = alias
    ? alias.effort
    : saved?.modelId === model.id &&
        !saved.aliasId &&
        saved.effort &&
        model.efforts?.includes(saved.effort)
      ? saved.effort
      : undefined;
  return {
    modelId: model.id,
    ...(alias && { aliasId: alias.id }),
    ...(effort && { effort }),
  };
}

/** A missing previous provider (for example after removing its key) still needs disclosure. */
export function switchWarnings(
  models: Model[],
  from: ModelSelection[],
  to: Model,
) {
  const previous = new Set(from.map(({ modelId }) => modelId));
  const known = models.filter(({ id }) => previous.has(id));
  return {
    provider:
      known.length < previous.size ||
      known.some((model) => model.provider.id !== to.provider.id)
        ? to.provider.name
        : undefined,
    smallerContext: known.some((model) => model.contextLimit > to.contextLimit),
    losesImages: !to.readsImages && known.some((model) => model.readsImages),
  };
}

/** The selected agents this choice changes, in the list's order. */
export function bulkTargets(
  agents: Agent[],
  selected: ReadonlySet<string>,
  selection: ModelSelection,
): Agent[] {
  return agents.filter(
    (agent) => selected.has(agent.id) && !sameSelection(agent, selection),
  );
}

/** Saved work keeps its notice after a default changes. Only defaults can be selected here. */
export function retiring(
  models: Model[],
  agents: Agent[],
  saved?: ClientResult<"model/retirements">,
) {
  const defaults = Map.groupBy(agents, ({ modelId }) => modelId);
  const inThreads = new Set(saved?.threads);
  const inRoutines = new Set(saved?.routines);
  return models
    .flatMap((model) => {
      const { id, retiresOn } = model;
      if (!retiresOn) return [];
      const agentIds = defaults.get(id)?.map((agent) => agent.id) ?? [];
      const threads = inThreads.has(id);
      const routines = inRoutines.has(id);
      return agentIds.length || threads || routines
        ? [{ model, retiresOn, agentIds, threads, routines }]
        : [];
    })
    .sort((a, b) => a.retiresOn.localeCompare(b.retiresOn));
}
