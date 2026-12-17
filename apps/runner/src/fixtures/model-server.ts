// The model provider for the flows and for the runner's tests of continuation data: an endpoint on
// a random local port that answers the calls the runner's providers make. By default it streams one
// fixed reply a word per chunk; a flow that needs reasoning or tool calls queues replies in
// `replies`, and each call takes the next one. It keeps each call's body in `requests`, for a flow
// that checks what the runner sent, and its bytes as received in `bodies`. It sends the whole reply
// at once unless a flow sets a delay per word, which only a flow that acts while the reply is still
// streaming needs (Stop, a killed runner).
//
// For continuation data it streams just enough of each provider's format for the real
// adapters (config.ts) to read a reply with signed data: Chat Completions for the proxy and others,
// Gemini's signature on a reply's first tool call or on the message of a reply without one, and
// OpenRouter's `reasoning_details` pieces, every one at index 0 as OpenRouter streams them; and
// Anthropic's Messages API with signed thinking blocks. It imitates one provider behaviour, the one
// a recording cannot test: Anthropic's check that a thinking block sent back is bound to the
// `system`, `tools` and earlier messages it came after, as sent (thinking blocks themselves and
// cache breakpoints not compared, as Anthropic's prefix checks say). A block that fails is a 400,
// or under `block_binding`'s `drop_block` is dropped and reported in `input_transformations`. Where
// each provider really puts its data and what else it checks is the live test's to show
// (apps/runner/scripts/continuation-live.ts).
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { TITLE_PROMPT } from "./scripted-model.ts";

/** The fixed reply, in full; the flows look for its first words and its last sentence. */
const fixedReply =
  "Here is a reply from the test model. It comes as one chunk per word, all at once, or a word at a time when a test must stop it or end the runner before it is done. That is the whole reply.";

/** One reply a flow scripts: reasoning, then text, then tool calls, each optional. */
export type ScriptedReply = {
  /**
   * The model's reasoning, one block or several in a row. A Claude block may be empty, as Claude
   * 5.5 shows no thinking unless asked. Gemini's endpoint shows none and only signs.
   */
  reasoning?: string | string[];
  /** On Anthropic's API, the reasoning after the text and tool calls, ending the reply. */
  reasoningLast?: true;
  /** OpenRouter's `reasoning_details` pieces as given, one chunk each, in place of the reasoning's. */
  details?: object[];
  text?: string;
  /** Calls the runner's tools, such as `{ name: "shell", arguments: { command: "ls", description: "List the files" } }`. */
  toolCalls?: { name: string; arguments: Record<string, unknown> }[];
  /** An HTTP error the provider answers with instead, before any of the reply. */
  error?: { status: number; body: string; headers?: Record<string, string> };
};

export type ModelServer = {
  /** The base URL the runner takes in YOURTERMS_MODEL_BASE_URL. */
  url: string;
  /** Milliseconds between words, for the calls that start from now on; 0 sends the reply at once. */
  msPerWord: number;
  /**
   * With `msPerWord`, the words come in bursts of 1 to 9 at uneven gaps, `msPerWord` a word on
   * average, as a real model's stream reaches the runner.
   */
  bursts: boolean;
  /** While true, a reply streaming with `msPerWord` holds its next words. */
  paused: boolean;
  /** The replies the next calls take, in order; a call with none left gets the fixed reply. */
  replies: ScriptedReply[];
  /** The body of each call so far, as the runner sent it, oldest first. */
  requests: unknown[];
  /** The same bodies as text, before anything parsed them. */
  bodies: string[];
  /**
   * Whether the model list (`GET /v1/models`, OpenRouter's `/v1/models/user` too), which the
   * runner asks before it saves a key, refuses every key with 401; it accepts any key when false.
   */
  refuseKeys: boolean;
  /** The API key each of those model-list requests carried, oldest first. */
  listKeys: (string | undefined)[];
  /** The API key each of those calls carried, as `Authorization: Bearer` or Anthropic's `x-api-key`. */
  keys: (string | undefined)[];
  /** Every signature the replies carried, in the order given. */
  signatures: string[];
  /** Each thinking block Anthropic's check dropped, as `input_transformations` reported it. */
  dropped: { type: string; path: string; reason: string }[];
  /**
   * The replies the next thread title calls take, in order; a title call with none left gets
   * an empty reply, so the thread keeps its placeholder. A title call takes nothing of `replies`
   * and is not kept in `requests` or `bodies`, so the flows count turns alone.
   */
  titles: ScriptedReply[];
  close: () => Promise<void>;
};

type Body = Record<string, unknown> & { model: string; messages: Message[] };

/**
 * Answers a request that is no model call: the model list, as the runner asks with a key before it
 * saves one, keeping its key in `listKeys`, with an empty list or 401 under `refuseKeys`, and
 * anything else with 404. False for a model call, a POST to Chat Completions or Anthropic's
 * Messages.
 */
function answeredOtherThanCall(
  request: IncomingMessage,
  response: ServerResponse,
  model: Pick<ModelServer, "refuseKeys" | "listKeys">,
): boolean {
  const { method, url } = request;
  if (method === "GET" && url?.startsWith("/v1/models")) {
    model.listKeys.push(keyOf(request));
    response
      .writeHead(model.refuseKeys ? 401 : 200, {
        "content-type": "application/json",
      })
      .end(JSON.stringify({ object: "list", data: [] }));
    return true;
  }
  if (
    method === "POST" &&
    (url === "/v1/messages" || url === "/v1/chat/completions")
  )
    return false;
  response.writeHead(404).end();
  return true;
}

/** The API key a call carries: Anthropic's in `x-api-key`, the others' as a bearer token. */
function keyOf(request: IncomingMessage): string | undefined {
  const key = request.headers["x-api-key"];
  return typeof key === "string"
    ? key
    : request.headers.authorization?.replace(/^Bearer /, "");
}
type Message = { role: string; content: unknown; [field: string]: unknown };
type Block = Record<string, unknown> & { type: string };

/** A reply's reasoning as its blocks. */
const blocksOf = (reply: ScriptedReply) =>
  reply.reasoning === undefined
    ? []
    : typeof reply.reasoning === "string"
      ? [reply.reasoning]
      : reply.reasoning;

const words = (text: string | undefined) =>
  text === undefined || text === ""
    ? []
    : text.split(" ").map((word, index) => (index === 0 ? word : ` ${word}`));

const sse = (data: object) => `data: ${JSON.stringify(data)}\n\n`;

/** `value` as JSON with its keys in order, so equal JSON compares equal. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, field]) => [key, canonical(field)]),
  );
}

/** A system block, a tool or a content block without its cache breakpoint, where it sits. */
const unmarked = (part: unknown) => {
  if (typeof part !== "object" || part === null) return part;
  const { cache_control: _, ...rest } = part as Record<string, unknown>;
  return rest;
};

/** Content blocks as Anthropic's prefix check compares them: thinking blocks left out. */
const compared = (blocks: unknown[]) =>
  blocks
    .filter(
      (block) =>
        !["thinking", "redacted_thinking"].includes((block as Block).type),
    )
    .map(unmarked);

/** Messages as the prefix check compares them: an assistant message's thinking left out. */
const comparedMessages = (messages: Message[]) =>
  messages.map((message) =>
    Array.isArray(message.content)
      ? {
          ...message,
          content:
            message.role === "assistant"
              ? compared(message.content)
              : message.content.map(unmarked),
        }
      : message,
  );

/**
 * A thinking block's signature: a digest of what Anthropic binds it to, the request's `system`,
 * `tools` and the messages and blocks before it, as sent, and of its own text.
 */
function claudeSignature(
  body: Body,
  before: Message[],
  blocks: Block[],
  thinking: string,
): string {
  const list = (value: unknown) =>
    Array.isArray(value) ? value.map(unmarked) : value;
  const bound = [
    list(body.system),
    list(body.tools),
    comparedMessages(before),
    compared(blocks),
    thinking,
  ];
  const digest = createHash("sha256")
    .update(JSON.stringify(canonical(bound)))
    .digest("base64url");
  return `claude-${digest.slice(0, 24)}`;
}

export async function startModelServer(): Promise<ModelServer> {
  let signed = 0;
  /** A new signature of `kind`, kept in `signatures`. */
  const signature = (kind: string) => {
    const issued = `${kind}-signature-${++signed}`;
    model.signatures.push(issued);
    return issued;
  };

  /** OpenRouter's `reasoning_details` pieces for a reply's reasoning, all at index 0. */
  const detailsOf = (body: Body, reply: ScriptedReply): object[] =>
    blocksOf(reply).flatMap((block) => {
      const format = body.model.startsWith("anthropic/")
        ? "anthropic-claude-v1"
        : "unknown";
      const text = (fields: object) => ({
        type: "reasoning.text",
        index: 0,
        format,
        ...fields,
      });
      return [
        ...words(block).map((word) => text({ text: word, signature: null })),
        ...(body.model.startsWith("anthropic/")
          ? [text({ signature: signature("openrouter") })]
          : []),
        ...(body.model.startsWith("google/")
          ? [
              {
                type: "reasoning.encrypted",
                index: 0,
                data: signature("openrouter"),
                format: "google-gemini-v1",
              },
            ]
          : []),
      ];
    });

  /** A reply in Chat Completions' streaming format, a word per chunk. */
  const chatCompletions = (body: Body, reply: ScriptedReply): string[] => {
    const chunk = (delta: object, finish: string | null = null) => ({
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    const calls = reply.toolCalls ?? [];
    const gemini = body.model.startsWith("gemini");
    const reasoning = body.model.includes("/")
      ? [
          ...words(blocksOf(reply).join("")).map((word) =>
            chunk({ reasoning: word }),
          ),
          ...(reply.details ?? detailsOf(body, reply)).map((piece) =>
            chunk({ reasoning_details: [piece] }),
          ),
        ]
      : gemini
        ? []
        : words(blocksOf(reply).join("")).map((word) =>
            chunk({ reasoning_content: word }),
          );
    // Gemini signs a reply it thought for: its first function call, or a reply without one on a
    // piece without text.
    const signs = gemini && reply.reasoning !== undefined;
    return [
      ...reasoning,
      ...words(reply.text).map((word) => chunk({ content: word })),
      ...calls.map((call, index) =>
        chunk({
          tool_calls: [
            {
              index,
              id: `call_${index}`,
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              },
              ...(signs &&
                index === 0 && {
                  extra_content: {
                    google: { thought_signature: signature("gemini") },
                  },
                }),
            },
          ],
        }),
      ),
      ...(signs && calls.length === 0
        ? [
            chunk({
              content: "",
              extra_content: {
                google: { thought_signature: signature("gemini") },
              },
            }),
          ]
        : []),
      chunk({}, calls.length > 0 ? "tool_calls" : "stop"),
    ]
      .map(sse)
      .concat("data: [DONE]\n\n");
  };

  /**
   * Anthropic's check of each thinking block sent back. Returns what it dropped, or the message of
   * its 400 when the request does not ask for `drop_block`.
   */
  const claudeCheck = (body: Body): ModelServer["dropped"] | string => {
    const dropped: ModelServer["dropped"] = [];
    body.messages.forEach((message, at) => {
      if (message.role !== "assistant" || !Array.isArray(message.content))
        return;
      const blocks = message.content as Block[];
      blocks.forEach((block, index) => {
        if (
          block.type === "thinking" &&
          block.signature !==
            claudeSignature(
              body,
              body.messages.slice(0, at),
              blocks.slice(0, index),
              block.thinking as string,
            )
        )
          dropped.push({
            type: "thinking_dropped",
            path: `messages.${at}.content.${index}`,
            reason: "prefix_binding_mismatch",
          });
      });
    });
    const binding = (
      body.thinking as {
        block_binding?: { prefix_mismatch_behavior?: string };
      }
    )?.block_binding?.prefix_mismatch_behavior;
    if (dropped.length > 0 && binding !== "drop_block")
      return `${dropped[0]?.path}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.`;
    return dropped;
  };

  /** A reply in Anthropic's Messages streaming format, its thinking blocks signed. */
  const messagesStream = (
    body: Body,
    reply: ScriptedReply,
    dropped: ModelServer["dropped"],
  ): string[] => {
    const event = (data: Block) => `event: ${data.type}\n${sse(data)}`;
    const sent: Block[] = [];
    const out = [
      event({
        type: "message_start",
        message: {
          id: "msg_stand_in",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          // About what Claude counts the request as, at its two characters a token, so the
          // runner's estimates go on from a count of the right size (counting.ts).
          usage: {
            input_tokens: Math.ceil(JSON.stringify(body).length / 2),
            output_tokens: 1,
          },
          input_transformations: dropped,
        },
      }),
    ];
    const block = (start: object, deltas: object[], kept: Block) => {
      const index = sent.length;
      out.push(
        event({ type: "content_block_start", index, content_block: start }),
        ...deltas.map((delta) =>
          event({ type: "content_block_delta", index, delta }),
        ),
        event({ type: "content_block_stop", index }),
      );
      sent.push(kept);
    };
    const think = () => {
      for (const thinking of blocksOf(reply)) {
        const issued = claudeSignature(body, body.messages, sent, thinking);
        model.signatures.push(issued);
        block(
          { type: "thinking", thinking: "", signature: "" },
          [
            ...(thinking === "" ? [] : [{ type: "thinking_delta", thinking }]),
            { type: "signature_delta", signature: issued },
          ],
          { type: "thinking", thinking, signature: issued },
        );
      }
    };
    if (reply.reasoningLast !== true) think();
    if (reply.text !== undefined)
      block(
        { type: "text", text: "" },
        [{ type: "text_delta", text: reply.text }],
        { type: "text", text: reply.text },
      );
    (reply.toolCalls ?? []).forEach((call, index) => {
      const id = `toolu_${index}`;
      block(
        { type: "tool_use", id, name: call.name, input: {} },
        [
          {
            type: "input_json_delta",
            partial_json: JSON.stringify(call.arguments),
          },
        ],
        { type: "tool_use", id, name: call.name, input: call.arguments },
      );
    });
    if (reply.reasoningLast === true) think();
    out.push(
      event({
        type: "message_delta",
        delta: {
          stop_reason: reply.toolCalls === undefined ? "end_turn" : "tool_use",
          stop_sequence: null,
        },
        usage: { output_tokens: 5 },
      }),
      event({ type: "message_stop" }),
    );
    return out;
  };

  /** What the provider answers a call with: the reply's events, or an HTTP error. */
  const answerOf = (
    body: Body,
    anthropic: boolean,
    reply: ScriptedReply,
  ): NonNullable<ScriptedReply["error"]> | { events: string[] } => {
    if (reply.error !== undefined) return reply.error;
    if (!anthropic) return { events: chatCompletions(body, reply) };
    const checked = claudeCheck(body);
    if (typeof checked === "string")
      return {
        status: 400,
        body: JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: checked },
        }),
      };
    model.dropped.push(...checked);
    return { events: messagesStream(body, reply, checked) };
  };

  const server = createServer(async (request, response) => {
    if (answeredOtherThanCall(request, response, model)) return;
    const anthropic = request.url === "/v1/messages";
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    await once(request, "end");
    const text = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(text) as Body;
    const title = text.includes(TITLE_PROMPT);
    // A title call stays out of `requests` and `bodies`, so the flows count turns alone.
    if (!title) {
      model.bodies.push(text);
      model.requests.push(body);
      model.keys.push(keyOf(request));
    }
    const answer = answerOf(
      body,
      anthropic,
      title
        ? (model.titles.shift() ?? { text: "" })
        : (model.replies.shift() ?? { text: fixedReply }),
    );
    if ("status" in answer) {
      response
        .writeHead(answer.status, {
          "content-type": "application/json",
          ...answer.headers,
        })
        .end(answer.body);
      return;
    }
    const { events } = answer;
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (model.msPerWord === 0 || title) {
      response.end(events.join(""));
      return;
    }
    // Bursts of these many events, each after a gap of its size times msPerWord times the factor.
    const sizes = [3, 1, 6, 2, 9, 4, 1, 5, 2, 7];
    const factors = [0.6, 1.8, 0.8, 0.3, 1.4, 1, 2.6, 0.5, 1.2, 0.7];
    const pace = model.msPerWord;
    const bursts = model.bursts;
    let next = 0;
    let burst = 0;
    let timer: NodeJS.Timeout;
    const write = () => {
      if (model.paused) {
        timer = setTimeout(write, pace);
        return;
      }
      const size = bursts ? (sizes[burst % sizes.length] ?? 1) : 1;
      response.write(events.slice(next, next + size).join(""));
      next += size;
      if (next >= events.length) {
        response.end();
        return;
      }
      const gap = bursts
        ? size * pace * (factors[burst++ % factors.length] ?? 1)
        : pace;
      timer = setTimeout(write, gap);
    };
    timer = setTimeout(write, pace);
    // The runner hung up: Stop aborted the call, or the runner was killed.
    response.on("close", () => clearTimeout(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const model: ModelServer = {
    url: `http://127.0.0.1:${port}/v1`,
    msPerWord: 0,
    bursts: false,
    paused: false,
    replies: [],
    requests: [],
    refuseKeys: false,
    listKeys: [],
    keys: [],
    bodies: [],
    signatures: [],
    dropped: [],
    titles: [],
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
  return model;
}
