// A thread's first request on each catalogue route, as the provider receives it: below half the
// limit it repeats the chat's request at the message byte for byte, the thread's notice and
// message after it, also when the client's language changed and on Google's endpoint, which
// gathers system messages at the start. Bodies are compared as routed, without the cache
// breakpoints, which mark where a provider caches and are not content.
import { beforeEach, expect, test } from "vitest";
import { config, configuredModels } from "./config.ts";
import { replyOf, setModel, useHost } from "./fixtures/host.ts";
import { type ModelServer, startModelServer } from "./fixtures/model-server.ts";

import { loadPrompts } from "./prompt.ts";

let server: ModelServer;
beforeEach(async () => {
  server = await startModelServer();
});
const host = useHost("threads-routes-test", () => server.close());

type Body = Record<string, unknown> & { messages: unknown[] };

/**
 * A body without its cache breakpoints, a message's text as one text part: a breakpoint goes on a
 * part, so it turns the newest message's text into a part (`withBreakpoints`), the same content.
 */
function content(text: string): Body {
  return JSON.parse(text, (key, value) => {
    if (key === "cache_control") return undefined;
    if (key === "content" && typeof value === "string")
      return [{ type: "text", text: value }];
    return value;
  });
}

test.each([
  ["the proxy", "gpt-6.2-sol"],
  ["Anthropic's API", "claude-haiku-5-5"],
  ["Google's endpoint", "gemini-3.8-flash"],
  ["OpenRouter, Claude", "anthropic/claude-haiku-5.5"],
])(
  "on %s, a thread's first request repeats the chat's at its message",
  async (_, modelId) => {
    const models = configuredModels({
      CLIPROXY_API_KEY: "k",
      ANTHROPIC_API_KEY: "k",
      GOOGLE_API_KEY: "k",
      OPENROUTER_API_KEY: "k",
      YOURTERMS_MODEL_BASE_URL: server.url,
    });
    const { client, agentId } = await host.startHost(models);
    await setModel(client, agentId, modelId);
    const [agent] = (await client.request("agent/list", {})).agents;
    if (agent === undefined) throw new Error("no agent");
    await client.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });
    server.replies.push(
      { reasoning: "Thought one.", text: "Here is the draft." },
      { reasoning: "Thought two.", text: "Shorter now." },
    );
    const sent = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId: agent.chatId,
      text: "Draft a note.",
    });
    const parent = replyOf(await client.endedTurn(sent.turnId));

    // The member's language changed since: the fork keeps the prefix it inherits.
    await client.request("runner/setLanguage", { language: "fr" });
    const started = await client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId: agent.id,
      text: "Make it shorter.",
      parent: { threadId: agent.chatId, itemId: parent.id },
    });
    await client.request("thread/subscribe", {
      threadId: started.threadId,
      afterSeq: null,
    });
    await client.endedTurn(started.turnId);

    const [chat, fork] = server.bodies.map(content);
    if (chat === undefined || fork === undefined) throw new Error("no bodies");
    const { messages: chatMessages, ...chatRest } = chat;
    const { messages: forkMessages, ...forkRest } = fork;
    expect(forkRest).toEqual(chatRest);
    expect(forkMessages.slice(0, chatMessages.length)).toEqual(chatMessages);
    expect(JSON.stringify(forkMessages.slice(chatMessages.length))).toContain(
      loadPrompts(config.promptSlots).fork,
    );
    // The fork's inherited thinking stays bound to what it came after, so nothing is dropped.
    expect(server.dropped).toEqual([]);
  },
);
