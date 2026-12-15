import type { McpServer, RequestItem, Thread } from "@yourterms/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import {
  cardOutcome,
  type RequestHandlers,
  RequestLine,
} from "./RequestCard.tsx";

/** The settled line's text, as the transcript shows it, with the connections the app holds. */
function lineOf(item: RequestItem, servers: McpServer[]): string {
  const handlers: RequestHandlers = {
    answers: {},
    ready: true,
    onAnswer: () => {},
    onConnect: () => {},
    servers,
    onLoadServers: () => {},
  };
  return renderToStaticMarkup(
    <RequestLine
      item={item}
      handlers={handlers}
      onAnswer={null}
      onOpenConnections={() => {}}
    />,
  ).replace(/<[^>]*>/g, " ");
}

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
  expect(lineOf(item, [server])).toContain("Answered by Sarah · Connected");
  const { by: _, ...unnamed } = item;
  const line = lineOf(unnamed as RequestItem, [server]);
  expect(line).toContain("Connected");
  expect(line).not.toContain("Answered by");
});

// The line said only an answered card's outcome, so a skipped question or a declined connection
// left it with the usual reply details while Activity and the transcript said who settled it.
test("a thread's line says how its newest card was settled and by whom, skipped and declined included", () => {
  const card = (change: Partial<NonNullable<Thread["card"]>>) =>
    cardOutcome({
      kind: "question",
      status: "answered",
      answer: null,
      ...change,
    });
  expect(card({ answer: "Friday", by: "Sarah" })).toBe(
    "✓ Friday · Answered by Sarah",
  );
  expect(card({ by: "Sarah" })).toBe("✓ Answered by Sarah");
  expect(card({ status: "closed", by: "Sarah" })).toBe("Skipped by Sarah");
  expect(card({ kind: "connect", status: "closed" })).toBe("Declined");
  expect(card({ status: "open" })).toBeNull();
  expect(card({ status: "withdrawn" })).toBeNull();
  expect(cardOutcome(undefined)).toBeNull();
});
