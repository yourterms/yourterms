import { describe, expect, test } from "vitest";
import {
  decodeMessage,
  encodeMessage,
  LineSplitter,
  MAX_LINE_BYTES,
} from "./codec.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("LineSplitter", () => {
  test("a message split across chunks, even inside one character, comes out whole", () => {
    const line = bytes('{"text":"Grüße"}\n');
    const cut = line.indexOf(0xc3) + 1; // between the two bytes of "ü"
    const splitter = new LineSplitter();
    expect(splitter.push(line.subarray(0, 4))).toEqual([]);
    expect(splitter.push(line.subarray(4, cut))).toEqual([]);
    expect(splitter.push(line.subarray(cut))).toEqual(['{"text":"Grüße"}']);
  });

  test("messages joined in one chunk come out in order, and the tail waits for its newline", () => {
    const splitter = new LineSplitter();
    expect(splitter.push(bytes('{"a":1}\n\n{"b":2}\r\n{"c"'))).toEqual([
      '{"a":1}',
      '{"b":2}\r',
    ]);
    expect(splitter.push(bytes(":3}\n"))).toEqual(['{"c":3}']);
  });

  // Without the limit, a peer that never sends a newline grows the buffer without bound.
  test("a line over the limit throws before its newline arrives", () => {
    const splitter = new LineSplitter();
    expect(splitter.push(new Uint8Array(MAX_LINE_BYTES).fill(0x61))).toEqual(
      [],
    );
    expect(() => splitter.push(bytes("a"))).toThrow();
  });

  test("bytes that are not UTF-8 throw instead of turning into replacement characters", () => {
    expect(() =>
      new LineSplitter().push(new Uint8Array([0x22, 0xff, 0x22, 0x0a])),
    ).toThrow();
  });
});

describe("encodeMessage and decodeMessage", () => {
  test("text with newlines encodes to one line that decodes to the same message", () => {
    const sent = {
      jsonrpc: "2.0" as const,
      id: 7,
      method: "turn/start",
      params: { text: "line one\nline two\r\n" },
    };
    const lines = new LineSplitter().push(bytes(encodeMessage(sent)));
    expect(lines).toHaveLength(1);
    expect(decodeMessage(lines[0] ?? "")).toEqual({ ok: true, message: sent });
  });

  // A `thread/delta` counts UTF-16 code units, so it may end inside a surrogate pair.
  test("half of a surrogate pair decodes as it was sent", () => {
    const sent = {
      jsonrpc: "2.0" as const,
      method: "thread/delta",
      params: { delta: "Smile \ud83d" },
    };
    const lines = new LineSplitter().push(bytes(encodeMessage(sent)));
    expect(decodeMessage(lines[0] ?? "")).toEqual({ ok: true, message: sent });
  });

  test.each([
    ["not JSON", -32700, "{"],
    [
      "a JSON-RPC 1.0 request",
      -32600,
      '{"jsonrpc":"1.0","id":1,"method":"runner/status"}',
    ],
    // Read as a notification, it would get no response and the caller would wait forever.
    [
      "a request whose id is an object",
      -32600,
      '{"jsonrpc":"2.0","id":{},"method":"x"}',
    ],
    [
      "a response with neither result nor error",
      -32600,
      '{"jsonrpc":"2.0","id":1}',
    ],
    [
      "params given as an array",
      -32600,
      '{"jsonrpc":"2.0","id":1,"method":"x","params":[1]}',
    ],
  ])("%s is answered with error %i and id null", (_, code, line) => {
    const decoded = decodeMessage(line);
    expect(decoded.ok).toBe(false);
    expect(decoded.ok || decoded.error).toMatchObject({
      id: null,
      error: { code },
    });
  });

  test("a request without params decodes with empty params", () => {
    expect(
      decodeMessage('{"jsonrpc":"2.0","id":"a","method":"runner/status"}'),
    ).toEqual({
      ok: true,
      message: { jsonrpc: "2.0", id: "a", method: "runner/status", params: {} },
    });
  });
});
