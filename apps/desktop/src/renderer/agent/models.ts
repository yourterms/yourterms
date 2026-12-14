// What the model picker and the Models page show of the host's models: a section per provider,
// each with its first models and the rest folded, a search across every provider, only the models
// switched on, and one model change for several agents at once.
import type { Agent, Model } from "@yourterms/protocol";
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

/** The selected agents that `modelId` changes: those on another model, in the list's order. */
export function bulkTargets(
  agents: Agent[],
  selected: ReadonlySet<string>,
  modelId: string,
): Agent[] {
  return agents.filter(
    (agent) => selected.has(agent.id) && agent.modelId !== modelId,
  );
}

/**
 * Each model the host marks retiring that one of `agents` runs on, soonest first, with those
 * agents' IDs, for the notice that selects them.
 */
export function retiring(
  models: Model[],
  agents: Agent[],
): { model: Model; retiresOn: string; agentIds: string[] }[] {
  return models
    .flatMap((model) => {
      const agentIds = agents
        .filter((agent) => agent.modelId === model.id)
        .map(({ id }) => id);
      return model.retiresOn !== null && agentIds.length > 0
        ? [{ model, retiresOn: model.retiresOn, agentIds }]
        : [];
    })
    .sort((a, b) => a.retiresOn.localeCompare(b.retiresOn));
}
