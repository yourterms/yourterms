// What went into a model call. The SDK's prompt is authoritative. Record references
// to the versions the chat already owns, never a copy of the chat or provider payload.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AgentFile,
  ClientParams,
  ClientResult,
  ContextCall,
  ContextPart,
  Item,
} from "@yourterms/protocol";
import type { ConfiguredModel } from "./counting.ts";
import type { Inspect, Part } from "./model-call.ts";
import {
  type ChatRequest,
  leftOutOutput,
  type Position,
  runnerWorded,
  titleInput,
  userText,
} from "./prompt.ts";
import { RequestError } from "./request-error.ts";
import { checkpointSkillRange } from "./state.ts";
import type { Store } from "./store.ts";

export type ReviewTool = { toolName: string; input: unknown; output: unknown };
type Review = {
  instruction: string;
  revision: number;
  staged: Map<string, string>;
  step?: (tools: ReviewTool[]) => void;
};

type Site = {
  threadId: string;
  turnId: string | undefined;
  model: ConfiguredModel;
  kind: ContextCall["kind"];
  step?: number;
  request?: ChatRequest;
  /** A summary substitutes a note. A review also shortens the system prefix. */
  omit?: { indices: Set<number>; note?: string; instructionCount?: number };
  review?: Review;
  title?: { messageId: string; repliedTo?: string };
};

type Origin =
  | NonNullable<Position["notice"]>
  | { item: string }
  | { delivery: number }
  | { title: NonNullable<Site["title"]> }
  | { checkpoint: number; repeated?: boolean; from?: number; to?: number }
  | { prefix: number; index: number; from: number; to: number; label?: string }
  | "saved";

type Source = Omit<ContextPart, "text"> & {
  digest: string;
  origin?: Origin | "review";
  learningRevision?: number;
};
type Params = Parameters<Inspect>[0];
const PAGE = 64;
const PAGE_BYTES = 256 * 1024;
const hash = (text: string) =>
  createHash("sha256").update(text).digest("base64url");
const reported = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= 256
    ? value
    : null;

function usageOf(
  header: Omit<ContextCall, "id">,
  part: Extract<Part, { type: "finish" }>,
) {
  const { inputTokens, outputTokens } = part.usage;
  const count = (value: number | undefined) =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0
      ? value
      : null;
  header.inputTokens = count(inputTokens.total);
  header.outputTokens = count(outputTokens.total);
  header.cacheRead = count(inputTokens.cacheRead);
  header.cacheWrite = count(inputTokens.cacheWrite);
  header.reasoningTokens = count(outputTokens.reasoning);
  const fields = part.providerMetadata?.reported;
  header.confirmed.provider = reported(fields?.provider);
  header.confirmed.effort = reported(fields?.reasoning_effort);
}

function originAt(
  request: ChatRequest,
  index: number,
  checkpoint: number | null,
): Origin | undefined {
  const pos = request.positions[index];
  if (index === 0 && request.checkpoint)
    return checkpoint === null ? undefined : { checkpoint };
  if (index === request.repeated)
    return checkpoint === null ? undefined : { checkpoint, repeated: true };
  if (pos?.notice) return pos.notice;
  if (pos?.delivery !== undefined) return { delivery: pos.delivery };
  if (pos?.itemId !== undefined) return { item: pos.itemId };
  if (pos === null) return "saved";
  return undefined;
}

function itemOrigin(item: string | undefined) {
  return item === undefined ? undefined : { item };
}

/** Match text to its original item even when a summary or review dropped earlier messages. */
function origins({ request, omit }: Site, checkpoint: number | null) {
  const texts = new Map<string, (Origin | undefined)[]>();
  const add = (text: string, origin?: Origin) => {
    const list = texts.get(text) ?? [];
    list.push(origin);
    texts.set(text, list);
  };
  if (request === undefined) return () => undefined;
  for (const [index, message] of request.messages.entries()) {
    if (omit?.indices.has(index) || message.role === "system") continue;
    const position = request.positions[index];
    if (typeof message.content === "string") {
      add(message.content, originAt(request, index, checkpoint));
      continue;
    }
    let next = 0;
    for (const part of message.content) {
      if (part.type !== "text") continue;
      const item = position?.texts?.[next++];
      add(part.text, position?.notice ?? itemOrigin(item));
    }
  }
  for (const list of texts.values()) list.reverse();
  return (text: string) => texts.get(text)?.pop();
}

// The same call ID can occur in more than one exchange, including one the summary
// or review omitted. Remove exactly those result slots before matching by order.
function results({ request, omit }: Site): ChatRequest["results"] {
  if (!request) return [];
  if (!omit) return request.results;
  let next = 0;
  const kept = [];
  for (const [index, message] of request.messages.entries()) {
    if (message.role !== "tool") continue;
    const end = next + message.content.length;
    if (!omit.indices.has(index))
      kept.push(...request.results.slice(next, end));
    next = end;
  }
  return kept;
}

type Add = (
  kind: ContextPart["kind"],
  source: string,
  text: string,
  origin?: Source["origin"],
  learningRevision?: number,
) => void;

// A review appends freshly read memory and skills. Reuse an exact copy in the
// prefix when it exists. A changed block needs its own version.
function blockOrigin(
  prefix: number | undefined,
  index: number,
  from: number,
  text: string,
  review?: ChatRequest,
): Origin {
  if (prefix === undefined) return "saved";
  if (review) {
    if (from === 0) return "saved";
    // A review reads current knowledge. The chat calls its copy a snapshot.
    // Reuse the body only on an exact match and keep the label the review saw.
    const label = text.slice(0, text.indexOf("\n") + 1);
    const body = text.slice(label.length);
    for (const [index, instruction] of review.instructions.entries()) {
      const start = instruction.content.indexOf(body);
      if (start >= 0)
        return { prefix, index, from: start, to: start + body.length, label };
    }
    return "saved";
  }
  return { prefix, index, from, to: from + text.length };
}

function systemParts(
  add: Add,
  content: string,
  index: number,
  prefix: number | undefined,
  learningRevision: number | undefined,
  review?: ChatRequest,
) {
  let from = 0;
  for (const text of content.split(
    /(?<=\n\n)(?=[^\n]+\n<outside_content source="(?:memory|skills|skill files|connectors)">)/,
  )) {
    const origin = blockOrigin(prefix, index, from, text, review);
    if (/^[^\n]+\n<outside_content source="memory">/.test(text))
      add("memory", "MEMORY.md", text, origin, learningRevision);
    else if (/^[^\n]+\n<outside_content source="skills">/.test(text))
      add("skills", "Skill directory", text, origin, learningRevision);
    else if (text.startsWith("Files of your skills"))
      add("skills", "Skill files", text, origin, learningRevision);
    else if (text.startsWith("Current connector tools"))
      add("tools", "Connector directory", text, origin);
    else if (review) add("instructions", "Review instructions", text, origin);
    else
      add("instructions", index === 0 ? "System" : "Environment", text, origin);
    from += text.length;
  }
}

function checkpointParts(
  add: Add,
  text: string,
  checkpoint: number,
  revision: number | undefined,
) {
  const range = checkpointSkillRange(text);
  if (!range) return add("summary", "Checkpoint", text, { checkpoint });
  const { from, to } = range;
  add("summary", "Checkpoint", text.slice(0, from), { checkpoint, to: from });
  add(
    "skills",
    "Checkpoint skills",
    text.slice(from, to),
    { checkpoint, from, to },
    revision,
  );
  if (to < text.length)
    add("summary", "Checkpoint (continued)", text.slice(to), {
      checkpoint,
      from: to,
    });
}

function textPart(
  add: Add,
  site: Site,
  text: string,
  origin: Origin | undefined,
  role: string,
  last: boolean,
  prefix: number | undefined,
) {
  if (site.title !== undefined)
    return add("history", "Title input", text, { title: site.title });
  if (site.kind === "summary" && last)
    return add("instructions", "Summary instructions", text, "saved");
  switch (origin) {
    case "saved":
      return add("instructions", "Notice", text, origin);
    case "image":
      return add("instructions", "Image notice", text, "saved");
    case "omittedImage":
      return add("cut", "Image", text, "saved");
    case "answer":
      return add("cut", "Long answer available in parts", text, "saved");
  }
  if (origin && "checkpoint" in origin)
    return origin.repeated
      ? add("history", "Repeated input", text, origin)
      : checkpointParts(
          add,
          text,
          origin.checkpoint,
          site.request?.checkpointRevision,
        );
  if (origin)
    return add("history", role === "user" ? "User" : "Assistant", text, origin);
  if (text === site.review?.instruction)
    return systemParts(
      add,
      text,
      0,
      prefix,
      site.review.revision,
      site.request,
    );
  if (text === site.omit?.note)
    return add("cut", "Earlier messages", text, "saved");
  add("other", "Notice", text);
}

type Content = Exclude<Params["prompt"][number]["content"], string>[number];
function opaqueBytes(part: Content): number {
  if (part.type === "file" && part.data instanceof Uint8Array)
    return part.data.byteLength;
  return Buffer.byteLength(JSON.stringify(part));
}

type ToolPart = Extract<Content, { type: "tool-call" | "tool-result" }>;

function toolPart(
  add: Add,
  part: ToolPart,
  sent: ChatRequest["results"][number] | undefined,
  site: Site,
) {
  // Review tools follow all the chat results in the SDK's prompt.
  const review = sent === undefined ? site.review : undefined;
  const origin = review
    ? "review"
    : sent?.callId === part.toolCallId
      ? { item: sent.itemId }
      : undefined;
  if (part.type === "tool-call")
    return add(
      "action",
      part.toolName,
      JSON.stringify(part.input),
      origin,
      review?.revision,
    );
  const text =
    part.output.type === "text"
      ? part.output.value
      : JSON.stringify(part.output);
  const leftOut =
    site.kind === "summary" &&
    sent?.output !== undefined &&
    text === leftOutOutput(part.toolName, sent.output.size, sent.itemId);
  const cut =
    leftOut ||
    sent?.output?.form === "pointer" ||
    sent?.output?.form === "preview";
  add(
    cut ? "cut" : "result",
    part.toolName,
    text,
    leftOut ? "saved" : origin,
    review?.revision,
  );
}

export class Inspections {
  readonly #db: DatabaseSync;
  readonly #store: Store;

  constructor(db: DatabaseSync, store: Store) {
    this.#db = db;
    this.#store = store;
    // Only unfinished calls can have been interrupted by the previous process.
    db.exec(`UPDATE model_calls SET header = json_set(header, '$.status', 'failed')
      WHERE header ->> '$.status' = 'running'`);
  }

  /** A call made after an erasure can still send an older or inherited snapshot. */
  erase(agentId: string, kind: "memory" | "skills") {
    this.#db
      .prepare(`UPDATE agents SET ${kind}_erased_at =
      (SELECT revision FROM learning_boundary WHERE agent_id = ?1) WHERE id = ?1`)
      .run(agentId);
  }

  // A review uses the SDK's own tool loop. Its actions have no chat item or
  // tool_results row. Keep their text private until the review publishes.
  review(
    threadId: string,
    turnId: string,
    instruction: string,
    revision: number,
  ) {
    const site: Review = { instruction, revision, staged: new Map() };
    return {
      site,
      step: (tools: ReviewTool[]) => site.step?.(tools),
      publish: () => {
        if (site.staged.size === 0) return;
        this.#store.transaction(() => {
          for (const [digest, text] of site.staged)
            this.#save(threadId, text, `${turnId}:${digest}`);
        });
      },
    };
  }

  #pages(threadId: string, sources: Source[]) {
    const pages = [];
    for (let i = 0; i < sources.length; i += PAGE) {
      const page = sources.slice(i, i + PAGE);
      // A full page needs one lookup. While the last page grows, reuse
      // groups of eight instead of saving the whole page at every step.
      const size = page.length === PAGE ? PAGE : 8;
      const groups = [];
      for (let j = 0; j < page.length; j += size)
        groups.push(
          this.#save(threadId, JSON.stringify(page.slice(j, j + size))),
        );
      pages.push(groups);
    }
    return pages;
  }

  // The SDK finishes each step before starting the next attempt. Include the
  // last step even when no further request sends its results back to the model.
  #reviewStep(
    review: Review,
    threadId: string,
    id: number | bigint,
    pages: string[][],
    sources: Source[],
  ) {
    const start = sources.length - (sources.length % PAGE);
    const tail = sources.slice(start);
    review.step = (tools) => {
      if (!tools.length) return;
      const add = (kind: "action" | "result", source: string, text: string) => {
        const digest = hash(text);
        review.staged.set(digest, text);
        tail.push({
          kind,
          source,
          bytes: Buffer.byteLength(text),
          digest,
          origin: "review",
          learningRevision: review.revision,
        });
      };
      for (const tool of tools) {
        const name = tool.toolName.slice(0, 220);
        add("action", `Called ${name}`, JSON.stringify(tool.input));
        add("result", `Returned by ${name}`, String(tool.output));
      }
      this.#store.transaction(() => {
        const updated = pages
          .slice(0, start / PAGE)
          .concat(this.#pages(threadId, tail));
        this.#db
          .prepare("UPDATE model_calls SET pages = ? WHERE id = ?")
          .run(JSON.stringify(updated), id);
      });
    };
  }

  /** The call starts only once the freshness check passed, once per attempt. */
  start(site: Site, params: Params, now: () => number): ReturnType<Inspect> {
    const { threadId, model, kind } = site;
    const turnId = site.turnId ?? this.#store.latestTurnId(threadId);
    if (turnId === undefined) throw new Error("A model call needs a turn.");
    const header: Omit<ContextCall, "id"> = {
      kind,
      startedAt: now(),
      durationMs: null,
      status: "running",
      requested: {
        provider: model.provider.id,
        model: model.id,
        effort:
          model.provider.id === "openai" && params.tools !== undefined
            ? "none"
            : (params.reasoning ?? null),
      },
      confirmed: { provider: null, model: null, effort: null },
      inputTokens: null,
      outputTokens: null,
      cacheRead: null,
      cacheWrite: null,
      reasoningTokens: null,
      bytes: 0,
    };
    const id = this.#store.transaction(() => {
      const sources = this.#sources(site, params);
      const pages = this.#pages(threadId, sources);
      for (const part of sources) header.bytes += part.bytes;
      const callId = this.#db
        .prepare(`INSERT INTO model_calls (thread_id, turn_id, header, pages)
        VALUES (?, ?, ?, ?)`)
        .run(
          threadId,
          turnId,
          JSON.stringify(header),
          JSON.stringify(pages),
        ).lastInsertRowid;
      if (site.review)
        this.#reviewStep(site.review, threadId, callId, pages, sources);
      return callId;
    });
    let step: number | null = null;
    return (part) => {
      if (header.status !== "running") return;
      if (part?.type === "response-metadata")
        header.confirmed.model = reported(part.modelId);
      if (part?.type === "tool-call") step = site.step ?? null;
      if (part !== undefined && part.type !== "error" && part.type !== "finish")
        return;
      if (part?.type === "finish") usageOf(header, part);
      header.status = part?.type === "finish" ? "finished" : "failed";
      header.durationMs = Math.max(0, now() - header.startedAt);
      // A refused attempt can be retried at this step. Only the one that actually
      // asked for a tool can own that tool's result.
      this.#db
        .prepare("UPDATE model_calls SET header = ?, step = ? WHERE id = ?")
        .run(JSON.stringify(header), step, id);
    };
  }

  #save(threadId: string, body: string, digest = hash(body)): string {
    this.#db
      .prepare(
        "INSERT OR IGNORE INTO call_versions (thread_id, digest, body) VALUES (?, ?, ?)",
      )
      .run(threadId, digest, body);
    return digest;
  }

  #version(threadId: string, digest: string): string | undefined {
    return this.#db
      .prepare(
        "SELECT body FROM call_versions WHERE thread_id = ? AND digest = ?",
      )
      .get(threadId, digest)?.body as string | undefined;
  }

  #sources(site: Site, params: Params): Source[] {
    const { threadId, request } = site;
    const versions = this.#db
      .prepare(`SELECT
      (SELECT rowid FROM compactions WHERE thread_id = ?1 ORDER BY rowid DESC LIMIT 1) AS checkpoint,
      (SELECT rowid FROM prefix_revisions WHERE thread_id = ?1 ORDER BY n DESC, rowid DESC LIMIT 1) AS revision`)
      .get(threadId) as { checkpoint: number | null; revision: number | null };
    // A positive number names a compaction, a negative one a prefix revision, zero the original.
    const prefix =
      site.title === undefined
        ? (versions.checkpoint ?? -(versions.revision ?? 0))
        : undefined;
    const originOf = origins(site, versions.checkpoint);
    const sent = results(site);
    const sources: Source[] = [];
    const add: Add = (kind, source, text, origin, learningRevision) => {
      const digest =
        origin === "saved" ? this.#save(threadId, text) : hash(text);
      sources.push({
        kind,
        source: source.slice(0, 256),
        bytes: Buffer.byteLength(text),
        digest,
        origin,
        learningRevision,
      });
    };
    if (params.tools?.length)
      add("tools", "Tool definitions", JSON.stringify(params.tools), "saved");
    const next = { "tool-call": 0, "tool-result": 0 };
    const instructionCount =
      site.omit?.instructionCount ??
      request?.instructions.length ??
      params.prompt.length;
    for (const [index, message] of params.prompt.entries()) {
      if (message.role === "system") {
        if (index >= instructionCount)
          add("instructions", "Date notice", message.content, "saved");
        else
          systemParts(
            add,
            message.content,
            index,
            prefix,
            request?.learningRevision,
          );
        continue;
      }
      for (const part of message.content) {
        switch (part.type) {
          case "text":
            textPart(
              add,
              site,
              part.text,
              originOf(part.text),
              message.role,
              index === params.prompt.length - 1,
              prefix,
            );
            break;
          case "tool-call":
          case "tool-result":
            toolPart(add, part, sent[next[part.type]++], site);
            break;
          default:
            // No private reasoning or image contents go into the inspection.
            sources.push({
              kind: "other",
              source: part.type,
              bytes: opaqueBytes(part),
              digest: "",
            });
        }
      }
    }
    return sources;
  }

  /** A shared result names its author but has no reply call in the receiving chat.
   * Check the indexed calls of this turn, even when the branch ends partway through it. */
  hasReply(threadId: string, turnId: string): boolean {
    return (
      this.#db
        .prepare(`SELECT 1 FROM model_calls INDEXED BY calls_by_turn
      WHERE thread_id = ? AND turn_id = ? AND header ->> '$.kind' = 'reply' LIMIT 1`)
        .get(threadId, turnId) !== undefined
    );
  }

  // A Compact or a message copied from another thread can be newer than the last reply.
  // Read the last entry in calls_reply, including a failed attempt that left no text.
  #latestReply(threadId: string): string | undefined {
    return this.#db
      .prepare(`SELECT turn_id FROM model_calls
        WHERE thread_id = ? AND header ->> '$.kind' = 'reply' ORDER BY id DESC LIMIT 1`)
      .get(threadId)?.turn_id as string | undefined;
  }

  calls({
    threadId,
    turnId = this.#latestReply(threadId),
    before,
  }: ClientParams<"thread/calls">): ClientResult<"thread/calls"> {
    if (turnId === undefined) return { turnId: null, calls: [], before: null };
    if (this.#store.turnHeader(turnId)?.threadId !== threadId)
      throw new RequestError(
        "not_found",
        "No turn with that ID in the thread.",
      );
    const rows = this.#db
      .prepare(`SELECT id, header FROM model_calls
      WHERE thread_id = ? AND turn_id = ? AND id < ? ORDER BY id DESC LIMIT 33`)
      .all(threadId, turnId, before ?? Number.MAX_SAFE_INTEGER) as {
      id: number;
      header: string;
    }[];
    const calls = rows
      .slice(0, 32)
      .map(({ id, header }) => ({ id, ...JSON.parse(header) }));
    return {
      turnId,
      calls,
      before: rows.length > 32 ? (rows[31]?.id ?? null) : null,
    };
  }

  call({
    threadId,
    callId,
    after = 0,
  }: ClientParams<"thread/call">): ClientResult<"thread/call"> {
    const row = this.#db
      .prepare(`SELECT pages, turn_id, step, memory_erased_at AS memory, skills_erased_at AS skills
        FROM model_calls JOIN threads ON threads.id = model_calls.thread_id
        JOIN agents ON agents.id = (threads.thread ->> '$.agentId')
        WHERE model_calls.thread_id = ? AND model_calls.id = ?`)
      .get(threadId, callId) as
      | {
          pages: string;
          turn_id: string;
          step: number | null;
          memory: number;
          skills: number;
        }
      | undefined;
    if (!row)
      throw new RequestError(
        "not_found",
        "No model call with that ID in the thread.",
      );
    const pages = JSON.parse(row.pages) as string[][];
    const page = Math.floor(after / PAGE);
    const groups = pages[page];
    const parts: ContextPart[] = [];
    let size = 0;
    if (groups !== undefined) {
      const sources = groups.flatMap(
        (digest) =>
          JSON.parse(this.#version(threadId, digest) ?? "[]") as Source[],
      );
      for (const source of sources.slice(after % PAGE)) {
        if (parts.length && size + source.bytes > PAGE_BYTES)
          return { parts, after: after + parts.length };
        const { kind, bytes, source: name } = source;
        parts.push({
          kind,
          source: name,
          bytes,
          text: this.#verified(threadId, source, row),
        });
        size += bytes;
      }
      if (page + 1 < pages.length) return { parts, after: (page + 1) * PAGE };
    }
    if (row.step === null) return { parts, after: null };
    return this.#actions(
      threadId,
      row.turn_id,
      row.step,
      pages.length * PAGE,
      after,
      parts,
      size,
    );
  }

  #actions(
    threadId: string,
    turnId: string,
    step: number,
    base: number,
    after: number,
    parts: ContextPart[],
    size: number,
  ): ClientResult<"thread/call"> {
    // After the request's pages, the cursor advances by the tool result's rowid.
    let cursor = Math.max(0, after - base);
    // tool_results_by_turn bounds the scan to one turn (50 steps, TURN_CHARACTERS).
    const tools =
      this.#db.prepare(`SELECT rowid, item_id, content AS result, call
        FROM tool_results WHERE thread_id = ? AND turn_id = ? AND step = ? AND rowid > ? ORDER BY rowid LIMIT 33`);
    for (const tool of tools.iterate(threadId, turnId, step, cursor)) {
      if (parts.length > PAGE - 2 || size >= PAGE_BYTES)
        return { parts, after: base + cursor };
      const item = this.#store.item(threadId, String(tool.item_id))?.item;
      const call = tool.call === null ? item : JSON.parse(String(tool.call));
      if (call === undefined) continue;
      const text = JSON.stringify(call.input);
      const result = String(tool.result);
      const name = String(call.tool).slice(0, 220);
      parts.push(
        {
          kind: "action",
          source: `Called ${name}`,
          text,
          bytes: Buffer.byteLength(text),
        },
        {
          kind: "result",
          source: `Returned by ${name}`,
          text: result,
          bytes: Buffer.byteLength(result),
        },
      );
      size += Buffer.byteLength(text) + Buffer.byteLength(result);
      cursor = Number(tool.rowid);
    }
    return { parts, after: null };
  }

  #verified(
    threadId: string,
    source: Source,
    erased: { memory: number; skills: number; turn_id: string },
  ): string | null {
    if (
      (source.kind === "memory" || source.kind === "skills") &&
      (source.learningRevision === undefined ||
        source.learningRevision < erased[source.kind])
    )
      return null;
    // A review can copy information between stores. Erasing either hides its older actions.
    if (
      source.origin === "review" &&
      (source.learningRevision === undefined ||
        source.learningRevision < Math.max(erased.memory, erased.skills))
    )
      return null;
    const text = this.#resolve(threadId, source, erased.turn_id);
    return text !== undefined && hash(text) === source.digest ? text : null;
  }

  #item(id: string): Item | undefined {
    const owner = this.#db
      .prepare("SELECT thread_id FROM items WHERE id = ? AND deleted = 0")
      .get(id);
    return owner && this.#store.item(String(owner.thread_id), id)?.item;
  }

  #resolve(
    threadId: string,
    { kind, origin, digest }: Source,
    turnId: string,
  ): string | undefined {
    if (!origin) return;
    if (origin === "review")
      return this.#version(threadId, `${turnId}:${digest}`);
    if (typeof origin === "string") return this.#version(threadId, digest);
    if ("delivery" in origin)
      return this.#db
        .prepare("SELECT text FROM deliveries WHERE n = ?")
        .get(origin.delivery)?.text as string | undefined;
    if ("checkpoint" in origin) {
      const text = this.#db
        .prepare(`SELECT compaction ->> ? AS text
      FROM compactions WHERE thread_id = ? AND rowid = ?`)
        .get(
          origin.repeated ? "$.latest" : "$.checkpoint",
          threadId,
          origin.checkpoint,
        )?.text as string | undefined;
      const part = text?.slice(origin.from, origin.to);
      // An undivided source cannot prove when the host read any files it contains.
      if (kind === "summary" && part && checkpointSkillRange(part)) return;
      return part;
    }
    if ("prefix" in origin) return this.#prefix(threadId, origin);
    if ("title" in origin) return this.#title(origin.title);
    const item = this.#item(origin.item);
    if (!item) return;
    if (kind === "history") return this.#history(item, digest);
    return this.#tool(threadId, origin.item, item, kind, digest);
  }

  #prefix(
    threadId: string,
    {
      prefix,
      index,
      from,
      to,
      label = "",
    }: Extract<Origin, { prefix: number }>,
  ) {
    const row =
      prefix > 0
        ? this.#db
            .prepare(`SELECT compaction ->> '$.prefix' AS text
        FROM compactions WHERE thread_id = ? AND rowid = ?`)
            .get(threadId, prefix)
        : prefix < 0
          ? this.#db
              .prepare(
                "SELECT instructions AS text FROM prefix_revisions WHERE thread_id = ? AND rowid = ?",
              )
              .get(threadId, -prefix)
          : this.#db
              .prepare(
                "SELECT instructions AS text FROM prefixes WHERE thread_id = ?",
              )
              .get(threadId);
    const body =
      row && JSON.parse(String(row.text))[index]?.content.slice(from, to);
    return body === undefined ? undefined : label + body;
  }
  #whole = (file: AgentFile) =>
    Buffer.from(this.#store.storedFile(file.id)?.data ?? []).toString();

  #title({
    messageId,
    repliedTo,
  }: NonNullable<Site["title"]>): string | undefined {
    const message = this.#item(messageId);
    const parent = repliedTo && this.#item(repliedTo);
    if (message?.type !== "userMessage" || (repliedTo && !parent)) return;
    return titleInput(
      parent && "text" in parent ? parent.text : null,
      message.file ? this.#whole(message.file) : message.text,
    );
  }

  #history(item: Item, digest: string): string | undefined {
    // The thread that owns the message and branches below it read its original
    // wording. The main chat reads a notice about the thread instead.
    if (item.type === "userMessage" && item.startedThread) {
      const original = userText(item, this.#whole);
      if (hash(original) === digest) return original;
    }
    // With search off, the same post omitted its link to the source conversation.
    const linked = runnerWorded(item, this.#whole, true);
    if (linked !== undefined)
      return hash(linked) === digest
        ? linked
        : runnerWorded(item, this.#whole, false);
    return item.type === "userMessage"
      ? userText(item, this.#whole)
      : item.type === "agentMessage"
        ? item.text
        : undefined;
  }

  #tool(
    threadId: string,
    itemId: string,
    item: Item,
    kind: ContextPart["kind"],
    digest: string,
  ) {
    const row = this.#store.inspectedTool(threadId, itemId);
    if (kind === "action")
      return row?.call
        ? JSON.stringify(JSON.parse(String(row.call)).input)
        : item.type === "toolCall"
          ? JSON.stringify(item.input)
          : undefined;
    return [row?.content, row?.pointer].find(
      (text): text is string =>
        typeof text === "string" && hash(text) === digest,
    );
  }
}
