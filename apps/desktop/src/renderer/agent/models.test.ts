import type { Agent, Model } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  bulkTargets,
  effortIssue,
  folded,
  pickable,
  providerSections,
  retiring,
  searchModels,
  selectionIssue,
  selectionOf,
  switchWarnings,
} from "./models.ts";

const proxy = { id: "proxy", name: "ChatGPT subscription" };
const openRouter = { id: "openrouter", name: "OpenRouter" };

function model(
  id: string,
  displayName: string,
  provider: Model["provider"],
  extra: Partial<Model> = {},
): Model {
  return {
    id,
    displayName,
    provider,
    contextWindow: 1_050_000,
    contextLimit: 900_000,
    readsImages: true,
    retiresOn: null,
    shown: true,
    forAgents: true,
    ...extra,
  };
}

const sol = model("gpt-6.2-sol", "GPT-6.2 Sol", proxy);
const terra = model("gpt-6.1-terra", "GPT-6.1 Terra", proxy);
const luna = model("gpt-6-luna", "GPT-6 Luna", proxy);
const oldLuna = model("gpt-5.6-luna", "GPT-5.6 Luna", proxy);
const routedSol = model("openai/gpt-6.2-sol", "GPT-6.2 Sol", openRouter, {
  shown: false,
});
const kimi = model("moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro", openRouter, {
  retiresOn: "2027-01-12",
});
const models = [sol, routedSol, terra, kimi, luna, oldLuna];

const agent = (id: string, modelId: string) => ({ id, modelId }) as Agent;

// One section per provider, in the order the host lists them, each keeping the host's order.
test("models are sectioned by provider in the host's order", () => {
  expect(
    providerSections(models).map(({ provider, models }) => [
      provider.name,
      models.map(({ id }) => id),
    ]),
  ).toEqual([
    ["ChatGPT subscription", [sol.id, terra.id, luna.id, oldLuna.id]],
    ["OpenRouter", [routedSol.id, kimi.id]],
  ]);
});

// Only switched-on models reach the picker, but an agent's own model stays until another is chosen.
test("the picker offers the switched-on models and the chosen one", () => {
  expect(pickable(models, sol.id)).not.toContain(routedSol);
  expect(pickable(models, routedSol.id)).toContain(routedSol);
  expect(pickable(models, null)).toHaveLength(5);
});

// The search spans every provider and matches word starts of the name and the provider's name.
test("the search matches name and provider across providers", () => {
  expect(searchModels(models, "sol").map(({ id }) => id)).toEqual([
    sol.id,
    routedSol.id,
  ]);
  expect(searchModels(models, "sol openrouter")).toEqual([routedSol]);
  expect(searchModels(models, "LUNA 5")).toEqual([oldLuna]);
  expect(searchModels(models, "  ")).toBe(models);
  expect(searchModels(models, "olu")).toEqual([]);
  // Part of a provider's name finds its models, not part of a model's name.
  expect(searchModels(models, "router")).toEqual([routedSol, kimi]);
  expect(searchModels(models, "erra")).toEqual([]);
});

// Each section shows its first three models and folds the rest; the chosen one is never folded.
test("a section folds all but its first models and the chosen one", () => {
  const section = [sol, terra, luna, oldLuna];
  expect(folded(section, sol.id)).toEqual({
    rows: [sol, terra, luna],
    more: 1,
  });
  expect(folded(section, oldLuna.id)).toEqual({ rows: section, more: 0 });
  expect(folded([sol, terra], null)).toEqual({ rows: [sol, terra], more: 0 });
  // Shown further, a longer list folds at the new limit.
  expect(folded(section, null, 2)).toEqual({ rows: [sol, terra], more: 2 });
});

// Change model… changes only the selected agents not already on the model.
test("a bulk change reaches the selected agents on another model", () => {
  const agents = [
    agent("a", sol.id),
    agent("b", terra.id),
    agent("c", terra.id),
  ];
  expect(
    bulkTargets(agents, new Set(["a", "b"]), { modelId: sol.id }).map(
      ({ id }) => id,
    ),
  ).toEqual(["b"]);
  expect(bulkTargets(agents, new Set(), { modelId: sol.id })).toEqual([]);
  expect(
    bulkTargets(agents, new Set(["a", "b", "c"]), { modelId: luna.id }).map(
      ({ id }) => id,
    ),
  ).toEqual(["a", "b", "c"]);
});

test("a bulk change distinguishes aliases, direct choices and effort on one model", () => {
  const direct = { ...agent("a", sol.id), effort: "high" as const };
  const named = { ...direct, id: "b", aliasId: "research" };
  const auto = agent("c", sol.id);
  const selected = new Set(["a", "b", "c"]);
  expect(bulkTargets([direct, named, auto], selected, direct)).toEqual([
    named,
    auto,
  ]);
});

test("only the same direct route retains its effort, while an alias supplies its own", () => {
  const route = { ...sol, efforts: ["low" as const, "high" as const] };
  const prior = { modelId: sol.id, effort: "high" as const };
  const alias = {
    id: "writing",
    name: "Drafts",
    description: "",
    modelId: sol.id,
    effort: "low" as const,
  };
  expect(selectionOf(route, prior)).toEqual(prior);
  expect(selectionOf({ ...route, id: routedSol.id }, prior)).toEqual({
    modelId: routedSol.id,
  });
  expect(selectionOf(route, prior, alias)).toEqual({
    modelId: sol.id,
    aliasId: "writing",
    effort: "low",
  });
  expect(selectionOf(route, { ...prior, aliasId: "research" })).toEqual({
    modelId: sol.id,
  });
  expect(selectionOf(sol, prior)).toEqual({ modelId: sol.id });
});

test("unsaved choices tolerate an alias rename but catch a new provider, removal or a model turned off", () => {
  const alias = {
    id: "reports",
    name: "Writing",
    description: "",
    modelId: sol.id,
  };
  const choice = { aliasId: alias.id, modelId: sol.id };
  expect(
    selectionIssue(choice, models, [{ ...alias, name: "Invoices" }]),
  ).toBeNull();
  expect(
    selectionIssue(choice, models, [{ ...alias, modelId: routedSol.id }]),
  ).toBe("alias.reselect");
  expect(selectionIssue(choice, models, [])).toBe("alias.reselect");
  expect(selectionIssue({ modelId: routedSol.id }, models, [])).toBe(
    "settings.modelOff",
  );
  expect(
    selectionIssue({ modelId: sol.id }, [{ ...sol, forAgents: false }], []),
  ).toBe("modelPicker.notForAgentsWhy");
});

test("a withdrawn effort blocks the saved choice, including an alias, until reselected", () => {
  const high = { modelId: sol.id, effort: "high" as const };
  const alias = { ...high, name: "Writing", description: "", id: "draft" };
  const route = { ...sol, efforts: ["low" as const] };
  expect(selectionIssue(high, [route], [])).toBe(
    "modelPicker.unavailableEffort",
  );
  expect(selectionIssue({ ...high, aliasId: alias.id }, [route], [alias])).toBe(
    "modelPicker.unavailableEffort",
  );
  expect(effortIssue(high, sol)).toBe("modelPicker.unavailableEffort");
  expect(effortIssue(high, { ...sol, efforts: ["high"] })).toBeNull();
  expect(selectionIssue(selectionOf(route, high), [route], [])).toBeNull();
});

test("a mixed selection discloses a provider change and lost capabilities even for identical model names", () => {
  const smaller = { ...routedSol, contextLimit: 8000, readsImages: false };
  const saved = [{ modelId: routedSol.id }, { modelId: sol.id }];
  expect(switchWarnings([sol, smaller], saved, smaller)).toEqual({
    provider: openRouter.name,
    smallerContext: true,
    losesImages: true,
  });
  expect(switchWarnings([smaller], saved, smaller).provider).toBe(
    openRouter.name,
  );
  expect(
    switchWarnings([sol, terra], [{ modelId: sol.id }], terra).provider,
  ).toBeUndefined();
});

// A retiring model in use names the agents on it, so the notice can select them.
test("a retiring model in use names its agents, soonest first", () => {
  const sooner = { ...luna, retiresOn: "2026-12-31" };
  const agents = [
    agent("a", kimi.id),
    agent("b", sol.id),
    agent("c", kimi.id),
    agent("d", luna.id),
  ];
  expect(
    retiring([sol, kimi, sooner], agents).map(({ model, agentIds }) => [
      model.id,
      agentIds,
    ]),
  ).toEqual([
    [luna.id, ["d"]],
    [kimi.id, ["a", "c"]],
  ]);
  expect(retiring([kimi], [agent("b", sol.id)])).toEqual([]);
});

test("saved choices keep retirement notices visible without selecting unrelated defaults", () => {
  const sooner = { ...luna, retiresOn: "2026-12-31" };
  const uses = { threads: [luna.id], routines: [kimi.id] };
  const notices = retiring([kimi, sooner], [agent("a", sol.id)], uses);
  expect(notices).toMatchObject([
    { model: sooner, threads: true, routines: false, agentIds: [] },
    { model: kimi, threads: false, routines: true, agentIds: [] },
  ]);
  expect(retiring([kimi], [agent("b", kimi.id)], uses)).toMatchObject([
    { routines: true, agentIds: ["b"] },
  ]);
});
