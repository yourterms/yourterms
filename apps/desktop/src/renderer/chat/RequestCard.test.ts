import type { McpServer, RequestItem } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { type RequestHandlers, settledWords } from "./RequestCard.tsx";

const handlers = (servers: McpServer[]): RequestHandlers => ({
  answers: {},
  ready: true,
  onAnswer: () => {},
  onConnect: () => {},
  servers,
  onLoadServers: () => {},
});

// An accepted Connect card returned how its connection stands before naming who accepted it, so
// its line left out the member its thread line named.
test("an accepted connection's line names who accepted it beside how the connection stands", () => {
  const item = {
    type: "request",
    id: "c1",
    request: { kind: "connect", server: { name: "Calendar" } },
    status: "answered",
    answer: { type: "server", serverId: "s1" },
    by: "Sarah",
  } as unknown as RequestItem;
  const server = { id: "s1", state: "connected" } as McpServer;
  expect(settledWords(item, handlers([server])).words).toBe(
    "Answered by Sarah · Connected",
  );
  const { by: _, ...unnamed } = item;
  expect(settledWords(unnamed as RequestItem, handlers([server])).words).toBe(
    "Connected",
  );
});
