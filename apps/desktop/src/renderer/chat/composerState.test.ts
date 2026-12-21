import { expect, test } from "vitest";
import type { ChatPaneProps } from "./ChatPane.tsx";
import { composerState } from "./composerState.ts";

// A chat ready to send in every other way: connected, its model ready, nothing loading or waiting.
const readyChat = {
  connection: "ready",
  modelReady: true,
  models: [],
  syncing: false,
  thread: null,
  turns: [],
  pending: null,
  stopping: false,
  agent: { sendingFiles: false, attachments: [] },
} as unknown as ChatPaneProps;

const assistant = { id: "a1", name: "Assistant", color: "teal" } as const;

// Found by the old end-to-end flow: with "Assis" still typed in To: after removing Bea's chip,
// Send was enabled and the draft went to the agent shown before.
test("New message holds Send while a recipient is still being typed, though an agent's chip shows", () => {
  const newMessage = {
    opened: 1,
    agents: [assistant],
    selected: assistant,
    onChoosing: () => {},
    onChoose: () => {},
    onRemove: () => {},
    onClose: () => {},
  };

  expect(
    composerState({
      ...readyChat,
      newMessage: { ...newMessage, choosing: true },
    }).blockedReason,
  ).toBe("newMessage.choosing");
  expect(
    composerState({
      ...readyChat,
      newMessage: { ...newMessage, choosing: false },
    }).blockedReason,
  ).toBeNull();
});
