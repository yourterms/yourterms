import { type Agent, DEFAULT_AGENT_FEATURES } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { afterSave, changeOf, draftOf } from "./SettingsTab.tsx";

const agent = {
  name: "Researcher",
  color: "iris",
  modelId: "large",
  compactAt: null,
  features: DEFAULT_AGENT_FEATURES,
} as Agent;

// Save changes sends what the member edited and changed, the name without its outer spaces.
test("the settings' change is what the edited fields change of the agent as saved", () => {
  expect(changeOf(agent, { name: " Researcher " })).toBeNull();
  expect(changeOf(agent, { name: "Analyst" })).toEqual({ name: "Analyst" });
  expect(changeOf(agent, { color: "sea" })).toEqual({ color: "sea" });
  expect(changeOf(agent, { selection: { modelId: "small" } })).toEqual({
    selection: { modelId: "small" },
  });
});

test("switching alias or effort alone is an edit and survives an earlier save", () => {
  const saved = { selection: { modelId: "large", effort: "high" as const } };
  const edited = { selection: { ...saved.selection, aliasId: "writing" } };
  expect(changeOf(agent, saved)).toEqual(saved);
  expect(changeOf({ ...agent, ...saved.selection }, edited)).toEqual(edited);
  expect(afterSave(edited, saved)).toEqual(edited);
  expect(afterSave(edited, { selection: { ...edited.selection } })).toBeNull();
});

// When full is null, an amount a number of tokens; choosing When full again changes nothing.
test("the compaction threshold is sent when set or cleared, and not when it is as saved", () => {
  expect(changeOf(agent, { compactAt: 400_000 })).toEqual({
    compactAt: 400_000,
  });
  expect(changeOf(agent, { compactAt: null })).toBeNull();
  const lower = { ...agent, compactAt: 400_000 };
  expect(changeOf(lower, { compactAt: null })).toEqual({ compactAt: null });
  // A newer 400K draft survives the response of a save that cleared the threshold.
  expect(afterSave({ compactAt: 400_000 }, { compactAt: null })).toEqual({
    compactAt: 400_000,
  });
  expect(afterSave({ compactAt: null }, { compactAt: null })).toBeNull();
});

// Code review of 4 Dec 2026: a name saved with the model the tab first showed sent back that
// model over another window's change.
test("a field the member did not edit is not sent, even when the agent changed elsewhere", () => {
  const changedElsewhere = { ...agent, modelId: "small" } as Agent;
  expect(changeOf(changedElsewhere, { name: "Analyst" })).toEqual({
    name: "Analyst",
  });
});

test("clearing instructions and disabling one feature leave the other switches alone", () => {
  const updated = {
    ...agent,
    features: { ...DEFAULT_AGENT_FEATURES, skills: false },
  };
  const draft = {
    instructions: "",
    features: { learning: false, memory: true },
  };
  expect(changeOf(updated, draft, "Check open tickets")).toEqual({
    instructions: "",
    features: { learning: false },
  });
  expect(
    changeOf(updated, { instructions: "", features: { skills: false } }, ""),
  ).toBeNull();
});

test("reverted edits follow changes elsewhere when another field is saved", () => {
  const draft = draftOf(
    agent,
    {
      name: agent.name,
      color: agent.color,
      compactAt: null,
      selection: { modelId: agent.modelId },
      instructions: "Original",
      features: { skills: true, memory: false },
    },
    "Original",
  );
  expect(draft).toEqual({ features: { memory: false } });
  expect(draftOf(agent, { name: "Researcher " })).toEqual({
    name: "Researcher ",
  });
});

test("returning a pending setting to its old value is still an edit", () => {
  const saving = { instructions: "New", features: { skills: false } };
  const draft = draftOf(
    agent,
    {
      instructions: "Original",
      features: { skills: true, memory: true },
    },
    "Original",
    saving,
  );
  expect(afterSave(draft, saving)).toEqual({
    instructions: "Original",
    features: { skills: true },
  });
});

test("a late save keeps newer instructions and only the switches still changed", () => {
  const saved = {
    instructions: "Review tickets",
    features: { memory: false, skills: false },
  };
  expect(afterSave(saved, saved)).toBeNull();
  expect(
    afterSave(
      {
        instructions: "",
        features: { memory: true, skills: false, routines: false },
      },
      saved,
    ),
  ).toEqual({
    instructions: "",
    features: { memory: true, routines: false },
  });
});

// Code review of 4 Dec 2026: a save that landed after the tab came back cleared a newer edit.
test("a save clears from the draft only what it sent, and keeps what was edited again meanwhile", () => {
  expect(afterSave({ name: "Analyst " }, { name: "Analyst" })).toBeNull();
  expect(
    afterSave(
      { name: "Analyst", color: "rose" },
      { name: "Analyst", color: "sea" },
    ),
  ).toEqual({ color: "rose" });
  expect(afterSave(null, { name: "Analyst" })).toBeNull();
});
