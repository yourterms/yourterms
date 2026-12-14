// What a turn's model returns for continuing the chat, captured per part of each model call as
// its stream goes by, where the model's route keeps any (`ConfiguredModel.continuation`). The
// turn's loop (loop.ts) tells it each boundary of the stream and writes the rows it returns in the
// transactions of the items they go with.
import type { JSONValue, ProviderMetadata } from "ai";
import { MESSAGE_FIELDS } from "./config.ts";
import type { ConfiguredModel, ContinuationRule } from "./counting.ts";
import type { Continuation, ContinuationData } from "./store.ts";

/** A row without the item it goes with, which a part without text waits for. */
type Waiting = Omit<Continuation, "itemId">;

/**
 * The capture for the turn `turnId`, whose rows take the model call's number, the model, the
 * prefix and what the request held from `state` as each row is made.
 */
export function continuationCapture(
  turnId: string,
  state: {
    step: number;
    model: ConfiguredModel;
    prefix: string;
    held: Continuation["held"];
  },
) {
  const rule = state.model.continuation;
  /** The number the next part of the model call being streamed gets, in stream order. */
  let partCount = 0;
  /** The reasoning parts being streamed: each one's number, provider data, text and item. */
  const reasoning = new Map<
    string,
    {
      part: number;
      options?: ProviderMetadata;
      length: number;
      itemId?: string;
    }
  >();
  /** Rows of reasoning parts without text, sent before the item that comes next in the call. */
  let waiting: Waiting[] = [];
  /** The latest item of the model call being streamed, which its assistant message's rows go with. */
  let latest: string | null = null;
  /** The provider data the call's `finish` part brought, before the SDK runs the call's tools. */
  let ending: ProviderMetadata | undefined;
  /** Whether its assistant message's fields are kept. */
  let messageKept = false;

  const row = (
    rule: ContinuationRule,
    part: number,
    data: ContinuationData,
  ): Waiting => ({
    turnId,
    step: state.step,
    part,
    rule,
    model: state.model.id,
    prefix: state.prefix,
    data,
    held: state.held,
  });
  /** The waiting rows, given to the item `itemId`. */
  const waitingFor = (itemId: string): Continuation[] =>
    waiting.map((waits) => ({ ...waits, itemId }));

  return {
    /** A model call starts: nothing of the one before carries over. */
    callStarted() {
      partCount = 0;
      reasoning.clear();
      waiting = [];
      latest = null;
      ending = undefined;
      messageKept = false;
    },

    /** The provider data of the call's `finish` part, as it passes. */
    ended(metadata: ProviderMetadata | undefined) {
      ending = metadata;
    },

    /** The item `itemId` of the call started: the call's latest. */
    started(itemId: string) {
      latest = itemId;
    },

    /** The waiting rows, given to the item `itemId` as its text streams. */
    given(itemId: string): Continuation[] {
      const rows = waitingFor(itemId);
      waiting = [];
      return rows;
    },

    reasoningStarted(id: string, metadata: ProviderMetadata | undefined) {
      reasoning.set(id, {
        part: partCount++,
        options: merged(undefined, metadata),
        length: 0,
      });
    },

    /** A reasoning part's delta, `text` of the item `itemId` when it streams into one. */
    reasoningDelta(
      id: string,
      metadata: ProviderMetadata | undefined,
      text: string,
      itemId: string | null,
    ) {
      const streamed = reasoning.get(id);
      if (streamed === undefined) return;
      streamed.options = merged(streamed.options, metadata);
      if (text !== "" && itemId !== null) {
        streamed.itemId = itemId;
        streamed.length += text.length;
      }
    },

    /**
     * A reasoning part's end: its row with its item, or none when it holds no provider data or
     * had no text, whose row then waits for the next item.
     */
    reasoningEnded(
      id: string,
      metadata: ProviderMetadata | undefined,
    ): Continuation | undefined {
      const streamed = reasoning.get(id);
      reasoning.delete(id);
      if (streamed === undefined || rule === undefined) return undefined;
      const options = merged(streamed.options, metadata);
      if (!holds(options)) return undefined;
      const ended = row(rule, streamed.part, {
        reasoning: streamed.length,
        options,
      });
      if (streamed.itemId === undefined) {
        waiting.push(ended);
        return undefined;
      }
      return { ...ended, itemId: streamed.itemId };
    },

    /**
     * A tool call's part: the rows of the item it becomes, the waiting ones and its own provider
     * data, if its route keeps it. `kept` says which item took them.
     */
    call(
      metadata: ProviderMetadata | undefined,
    ): (itemId: string) => Continuation[] {
      const part = partCount++;
      return (itemId) => [
        ...waitingFor(itemId),
        ...(rule !== undefined && holds(metadata)
          ? [{ ...row(rule, part, { call: metadata }), itemId }]
          : []),
      ];
    },

    /** The card or tool item `itemId` of a call took the waiting rows, and is the call's latest. */
    kept(itemId: string) {
      waiting = [];
      latest = itemId;
    },

    /**
     * The fields of the call's assistant message the transport hook kept (config.ts), once, with
     * its latest item: as its first tool runs, so a call lost while it runs keeps them, or at its
     * end.
     */
    message(): Continuation | undefined {
      const message = ending?.[MESSAGE_FIELDS]?.message;
      if (messageKept || rule === undefined || latest === null)
        return undefined;
      if (!isRecord(message)) return undefined;
      messageKept = true;
      return {
        ...row(rule, partCount++, {
          message: message as Record<string, JSONValue>,
        }),
        itemId: latest,
      };
    },

    /**
     * At the call's end: the rows of reasoning parts without text that no item followed, sent
     * after its latest item; a call without any item has nowhere to send them.
     */
    last(): Continuation[] {
      const rows = waiting;
      waiting = [];
      if (latest === null) return [];
      const itemId = latest;
      return rows.map((waits) => ({
        ...waits,
        data: { ...waits.data, after: true as const },
        itemId,
      }));
    },
  };
}

/** Whether provider data holds anything, which a part without any has not. */
function holds(
  options: ProviderMetadata | undefined,
): options is ProviderMetadata {
  return (
    options !== undefined &&
    Object.values(options).some((value) => Object.keys(value).length > 0)
  );
}

/** `a` with what `b` adds, per provider: the data a part's start, deltas and end each bring. */
function merged(
  a: ProviderMetadata | undefined,
  b: ProviderMetadata | undefined,
): ProviderMetadata | undefined {
  if (b === undefined) return a;
  const all: ProviderMetadata = { ...a };
  for (const [provider, value] of Object.entries(b))
    all[provider] = { ...all[provider], ...value };
  return all;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
