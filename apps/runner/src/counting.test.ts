// The counting rules on their own: the limit at several windows, a request's estimate by the
// ratios, an image's count from its header, and when the provider's count of the latest call is
// the start of the next estimate. Whole turns through the runner are in compaction.test.ts.
import type { ModelMessage, SystemModelMessage } from "ai";
import { describe, expect, test } from "vitest";
import {
  baselineOf,
  type ConfiguredModel,
  compactionPoint,
  contextLimit,
  estimate,
  fullness,
  imageSize,
  measure,
  stepAllowance,
} from "./counting.ts";

const model = (contextWindow: number, maxTokens = 32_000): ConfiguredModel => ({
  id: "m",
  displayName: "M",
  provider: { id: "test", name: "Test" },
  contextWindow,
  maxTokens,
  ratios: { chat: 4, tool: 2, densest: 1.47 },
  image: { patch: 32, multiplier: 1.2, cap: 36_000 },
  readsImages: true,
});

describe("the limit", () => {
  test.each([
    // Four windows, all with a 32,000 cap, at OpenAI's figures: a reserve of
    // S ÷ 1.47 − S ÷ 2 + 8,000, so 26,027 for S = 100,000, against the fixed S ÷ 6 + 8,000 it
    // replaced.
    [128_000, 48_000, 79_346],
    [272_000, 100_000, 213_972],
    [400_000, 100_000, 341_972],
    [1_000_000, 100_000, 941_972],
  ])(
    "a window of %i allows %i characters a step and has the limit %i",
    (window, allowance, limit) => {
      expect(stepAllowance(model(window))).toBe(allowance);
      expect(contextLimit(model(window))).toBe(limit);
    },
  );
});

describe("an agent's compaction point", () => {
  // A 1,000,000 window's limit is 941,972 (above); an agent may set a lower point, never a higher.
  test.each([
    [null, 941_972],
    [400_000, 400_000],
    [2_000_000, 941_972],
  ])("with compactAt %s the chat compacts at %i", (compactAt, point) => {
    expect(compactionPoint(model(1_000_000), compactAt)).toBe(point);
  });

  test("a request is full at the agent's point, below the limit", () => {
    const chat = {
      instructions: [],
      // 1,700,000 characters at 4 a token: 425,000 tokens.
      messages: [{ role: "user" as const, content: "x".repeat(1_700_000) }],
    };
    const measured = measure(chat, 0, model(1_000_000), undefined);
    expect(fullness(measured, model(1_000_000), null)).toBeLessThan(1);
    expect(fullness(measured, model(1_000_000), 400_000)).toBeGreaterThan(1);
  });
});

describe("the reserve follows the family's densest text", () => {
  // Mistral Small in the OpenRouter run of 30 Nov 2026: a window of 134,000 with the cap of 32,000,
  // tool output counted at 2.0 characters a token, a semicolon ledger at 1.08. S is 51,000.
  const mistralSmall = {
    ...model(134_000),
    ratios: { chat: 3.3, tool: 2, densest: 1.08 },
  };
  const before = {
    instructions: [],
    messages: [{ role: "user" as const, content: "Read the ledger." }],
  };
  // One step of 51,000 characters of the ledger, on top of a chat the provider counted at 59,000.
  const after = {
    instructions: [],
    messages: [
      ...before.messages,
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "c",
            toolName: "read_file",
            output: { type: "text" as const, value: ";".repeat(51_000) },
          },
        ],
      },
    ],
  };
  const baseline = baselineOf(
    measure(before, 0, mistralSmall, undefined),
    mistralSmall,
    59_000,
  );

  test("a step of the densest text at the step allowance makes the chat compact before it passes the window", () => {
    // Estimated 59,000 + 25,500 = 84,500, under the fixed sixth's limit of 102,000 − (8,500 +
    // 8,000) = 85,500, though it holds 59,000 + 47,222 = 106,222 tokens, past 102,000. The reserve
    // 51,000 ÷ 1.08 − 51,000 ÷ 2 + 8,000 = 29,722 makes the limit 72,277.
    expect(estimate(after, 0, mistralSmall, baseline)).toBe(84_500);
    expect(contextLimit(mistralSmall)).toBe(72_277);
    expect(
      fullness(measure(after, 0, mistralSmall, baseline), mistralSmall, null),
    ).toBeGreaterThanOrEqual(1);
  });
});

describe("OpenRouter's character limit", () => {
  // A listed 1,048,576 tokens with a 32,000 cap: 4,066,304 characters, less a reserve of
  // 4 × (100,000 ÷ 1.47 − 100,000 ÷ 2 + 8,000) = 104,109 characters, compacts from 3,962,195
  // characters. Text of 5 characters a token stays far below the token limit of 990,548 there.
  const behindOpenRouter = {
    ...model(1_048_576),
    ratios: { chat: 5, tool: 2, densest: 1.47 },
    characterLimit: (1_048_576 - 32_000) * 4,
  };
  // The model's own text, which counts at the chat ratio however long it is.
  const text = (characters: number) => ({
    instructions: [],
    messages: [{ role: "assistant" as const, content: "x".repeat(characters) }],
  });

  test.each([
    [3_960_000, false],
    [3_968_000, true],
  ])(
    "dense text of %i characters is at the limit: %s",
    (characters, atLimit) => {
      expect(
        estimate(text(characters), 0, behindOpenRouter, undefined),
      ).toBeLessThan(contextLimit(behindOpenRouter));
      expect(
        fullness(
          measure(text(characters), 0, behindOpenRouter, undefined),
          behindOpenRouter,
          null,
        ) >= 1,
      ).toBe(atLimit);
    },
  );

  test("a route without the check counts tokens only", () => {
    const { characterLimit: _, ...elsewhere } = behindOpenRouter;
    expect(
      fullness(
        measure(text(3_968_000), 0, elsewhere, undefined),
        elsewhere,
        null,
      ),
    ).toBeLessThan(1);
  });
});

/** A PNG's signature and header chunk, enough for its size. */
function png(width: number, height: number): Buffer {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.alloc(16)]);
}

describe("an image's size", () => {
  const gif = Buffer.alloc(32);
  gif.write("GIF89a", 0, "latin1");
  gif.writeUInt16LE(640, 6);
  gif.writeUInt16LE(480, 8);
  // A JPEG whose metadata segment comes before the frame that holds its size.
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]),
    Buffer.alloc(14),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00]),
    Buffer.alloc(16),
  ]);
  const webp = Buffer.alloc(32);
  webp.write("RIFF", 0, "latin1");
  webp.write("WEBPVP8X", 8, "latin1");
  webp.writeUIntLE(1919, 24, 3);
  webp.writeUIntLE(1079, 27, 3);
  test.each([
    ["a PNG", png(1024, 768), { width: 1024, height: 768 }],
    [
      "a PNG in base64",
      png(300, 200).toString("base64"),
      { width: 300, height: 200 },
    ],
    ["a GIF", gif, { width: 640, height: 480 }],
    ["a JPEG", jpeg, { width: 1280, height: 720 }],
    ["an extended WebP", webp, { width: 1920, height: 1080 }],
    ["something else", Buffer.alloc(64, 1), null],
  ])("%s", (_, data, size) => {
    expect(imageSize(data)).toEqual(size);
  });
});

describe("the estimate", () => {
  test("on a route that counts every image the same, an image of any size counts its fixed number", () => {
    // Llama 4 Maverick on Parasail: 2,467 tokens at 1,024 and at 4,096 pixels square.
    const fixed = { ...model(524_288), image: { fixed: 2_467 } };
    const images = {
      instructions: [],
      messages: [
        {
          role: "user" as const,
          content: [
            { type: "image" as const, image: png(1024, 1024) },
            { type: "image" as const, image: png(4096, 4096) },
          ],
        },
      ],
    };
    expect(estimate(images, 0, fixed, undefined)).toBe(2 * 2_467);
  });

  test("is the whole request by the ratios without a baseline: chat text, tool calls and output, tool definitions, and each image by its pixels up to the cap", () => {
    const request = {
      instructions: [
        { role: "system", content: "s".repeat(400) },
      ] as SystemModelMessage[],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "u".repeat(400) },
            { type: "image", image: png(1024, 1024) },
            { type: "image", image: png(8000, 8000) },
            { type: "image", image: Buffer.alloc(64, 1) },
          ],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "1",
              toolName: "read",
              input: { p: 1 },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "1",
              toolName: "read",
              output: { type: "text", value: "c".repeat(689) },
            },
          ],
        },
      ] as ModelMessage[],
    };
    // Chat: 800 characters ÷ 4 = 200. Tool: "read" and {"p":1} (11), the output (689) and the
    // definitions (300) are 1,000 ÷ 2 = 500. Images: 32 × 32 patches × 1.2 = 1,229; the 8,000-pixel
    // one and the unreadable one 36,000 each.
    expect(estimate(request, 300, model(400_000), undefined)).toBe(
      200 + 500 + 1_229 + 36_000 + 36_000,
    );
  });

  // A member's message up to the step allowance goes whole. At OpenAI's figures 100,000
  // characters of the densest text are 68,027 tokens: counted at the chat ratio of 4 the estimate
  // falls 43,027 short, past the reserve of 26,027; at the tool ratio of 2, 18,027, within it.
  test.each([
    [32_768, 8_192],
    [32_769, 16_385],
    [100_000, 50_000],
  ])(
    "a member's message of %i characters counts %i tokens: past 32,768 at the tool ratio",
    (characters, tokens) => {
      const message = {
        instructions: [],
        messages: [{ role: "user" as const, content: "x".repeat(characters) }],
      };
      expect(estimate(message, 0, model(400_000), undefined)).toBe(tokens);
    },
  );

  const system = (text: string) =>
    [{ role: "system", content: text }] as SystemModelMessage[];
  const sent = {
    instructions: system("s".repeat(400)),
    messages: [{ role: "user", content: "u".repeat(4000) }] as ModelMessage[],
  };
  const added: ModelMessage[] = [
    { role: "assistant", content: "a".repeat(40) },
    { role: "user", content: "v".repeat(40) },
  ];
  test.each([
    // The baseline's 5,000 plus the 80 characters added, ÷ 4.
    [
      "the same model, the request unchanged before what was added",
      "m",
      5_000,
      sent,
      5_020,
    ],
    // 100 + 1,000 + 20 by the ratios.
    ["another model", "other", 5_000, sent, 1_120],
    ["no input count reported", "m", undefined, sent, 1_120],
    [
      "an earlier message rewritten, as by a pointer pass or a summary",
      "m",
      5_000,
      {
        ...sent,
        messages: [
          { role: "user", content: "w".repeat(400) },
        ] as ModelMessage[],
      },
      220,
    ],
    [
      "the start of the prompt rebuilt",
      "m",
      5_000,
      { ...sent, instructions: system("t".repeat(400)) },
      1_120,
    ],
  ])("after a call, with %s", (_, modelId, input, before, expected) => {
    const called = { ...model(400_000), id: modelId };
    const baseline = baselineOf(
      measure(sent, 0, called, undefined),
      called,
      input,
    );
    const request = { ...before, messages: [...before.messages, ...added] };
    expect(estimate(request, 0, model(400_000), baseline)).toBe(expected);
  });

  // A rewrite that deletes continuation data changes what the provider counted.
  test("reasoning sent back counts at the chat ratio and its provider data at the tool ratio, and deleting the data makes the baseline unusable", () => {
    // `{"anthropic":{"signature":"…"}}` with 38 characters of signature: 68 characters.
    const signed = {
      instructions: [],
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "r".repeat(40),
              providerOptions: { anthropic: { signature: "s".repeat(38) } },
            },
            { type: "text", text: "a".repeat(40) },
          ],
        },
      ] as ModelMessage[],
    };
    // 80 characters of chat ÷ 4, and 68 of data ÷ 2.
    expect(estimate(signed, 0, model(400_000), undefined)).toBe(54);
    const baseline = baselineOf(
      measure(signed, 0, model(400_000), undefined),
      model(400_000),
      5_000,
    );
    const unsigned = {
      instructions: [],
      messages: [{ role: "assistant", content: "a".repeat(40) }, ...added],
    } as typeof signed;
    // 120 characters of chat ÷ 4, not the baseline's count.
    expect(estimate(unsigned, 0, model(400_000), baseline)).toBe(30);
  });
});
