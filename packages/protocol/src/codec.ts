// JSON-RPC 2.0 framing: one JSON message per line on a byte stream (a Unix socket, a named pipe or
// a TCP connection).
import * as z from "zod";
import { errorCodes } from "./protocol.ts";

/** The longest line either side reads (16 MiB); a longer one means a broken peer. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;

const NEWLINE = 0x0a;

/** Splits a byte stream into lines, keeping a partial line until the rest of it arrives. */
export class LineSplitter {
  #pending: Uint8Array[] = [];
  #pendingBytes = 0;
  readonly #utf8 = new TextDecoder("utf-8", { fatal: true });

  /**
   * Returns the complete lines in `chunk`, without their newline; empty lines are skipped.
   * Throws on a line over MAX_LINE_BYTES or one that is not UTF-8: close the connection then.
   */
  push(chunk: Uint8Array): string[] {
    const lines: string[] = [];
    let start = 0;
    for (
      let end = chunk.indexOf(NEWLINE);
      end !== -1;
      end = chunk.indexOf(NEWLINE, start)
    ) {
      this.#keep(chunk.subarray(start, end));
      const line = this.#utf8.decode(concat(this.#pending, this.#pendingBytes));
      this.#pending = [];
      this.#pendingBytes = 0;
      if (line !== "") lines.push(line);
      start = end + 1;
    }
    this.#keep(chunk.slice(start));
    return lines;
  }

  #keep(bytes: Uint8Array): void {
    this.#pendingBytes += bytes.length;
    if (this.#pendingBytes > MAX_LINE_BYTES) {
      throw new Error(`line longer than ${MAX_LINE_BYTES} bytes`);
    }
    if (bytes.length > 0) this.#pending.push(bytes);
  }
}

function concat(parts: Uint8Array[], length: number): Uint8Array {
  if (parts.length === 1 && parts[0]) return parts[0];
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

const jsonrpc = z.literal("2.0");
const requestId = z.union([z.string().min(1).max(128), z.int()]);
const params = z.record(z.string(), z.unknown()).default({});

const request = z.strictObject({
  jsonrpc,
  id: requestId,
  method: z.string(),
  params,
});
const notification = z.strictObject({ jsonrpc, method: z.string(), params });
const success = z.strictObject({ jsonrpc, id: requestId, result: z.unknown() });
const failure = z.strictObject({
  jsonrpc,
  id: requestId.nullable(),
  error: z.object({
    code: z.int(),
    message: z.string(),
    data: z.unknown().optional(),
  }),
});

/** Any JSON-RPC 2.0 message; params, when present, are an object. */
export const message = z.union([request, notification, success, failure]);

export type Message = z.infer<typeof message>;
export type Request = z.infer<typeof request>;
export type Notification = z.infer<typeof notification>;
export type Response = z.infer<typeof success> | z.infer<typeof failure>;
type ErrorResponse = z.infer<typeof failure>;

/** The line for one message: JSON never contains a raw newline, so the line is the message. */
export function encodeMessage(value: Message): string {
  return `${JSON.stringify(value)}\n`;
}

/**
 * Parses one line or frame. A failure carries the error response to send back (with id null, as
 * JSON-RPC requires when the id could not be read); a client that fails to decode a runner
 * message has met a runner bug and drops the message.
 */
export function decodeMessage(
  text: string,
): { ok: true; message: Message } | { ok: false; error: ErrorResponse } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: errorResponse(null, "parse_error", "The message is not JSON."),
    };
  }
  const parsed = message.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      error: errorResponse(
        null,
        "invalid_request",
        "The message is not a JSON-RPC 2.0 message.",
      ),
    };
  }
  return { ok: true, message: parsed.data };
}

/** An error response with a code from `errorCodes` and a message safe to show the user. */
export function errorResponse(
  id: string | number | null,
  code: keyof typeof errorCodes,
  message: string,
): ErrorResponse {
  return { jsonrpc: "2.0", id, error: { code: errorCodes[code], message } };
}
