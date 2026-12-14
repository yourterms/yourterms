import type { Agent } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { afterSave, changeOf } from "./SettingsTab.tsx";

const agent = {
  name: "Researcher",
  color: "iris",
  modelId: "large",
  compactAt: null,
} as Agent;

// Save changes sends what the member edited and changed, the name without its outer spaces.
test("the settings' change is what the edited fields change of the agent as saved", () => {
  expect(changeOf(agent, { name: " Researcher " })).toBeNull();
  expect(changeOf(agent, { name: "Analyst" })).toEqual({ name: "Analyst" });
  expect(changeOf(agent, { color: "sea" })).toEqual({ color: "sea" });
  expect(changeOf(agent, { modelId: "small" })).toEqual({ modelId: "small" });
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
