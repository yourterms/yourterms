import { describe, expect, test } from "vitest";
import {
  type Context,
  type ContextView,
  contextView,
  percentLabel,
  shortTokens,
  tokensLabel,
  windowLabel,
} from "./context.ts";

// GPT-6.2 Sol as the runner counts it on each route (apps/runner/src/compaction.test.ts checks the
// runner's side): the published window of 1,050,000, 128,000 of it the reply's room, compacting at
// 895,972. The proxy's output cap is the whole 128,000; elsewhere ours is 32,000, so the rest is
// the provider's reserve. Behind OpenRouter the limit can come sooner, where its character limit
// is nearer.
const sol = {
  window: 1_050_000,
  reply: 128_000,
  output: 128_000,
  limit: 895_972,
};
const capped = { ...sol, output: 32_000 };
const routes: [string, Omit<Context, "tokens">][] = [
  ["the proxy", sol],
  ["OpenAI's API", capped],
  ["OpenRouter", capped],
  ["OpenRouter, its character limit nearer", { ...capped, limit: 850_000 }],
];

const figures = (view: ContextView) =>
  view.rows.map(({ key, thousands, tenths }) => [key, thousands, tenths]);

/**
 * Every figure the panel shows reconciles: the rows add up to the total in tokens and to 100.0%,
 * the tokens line's used figure is the Used row's, the headline percent is the Used row's rounded,
 * and no row is below 0. The labels are written from these same numbers.
 */
function expectReconciled(view: ContextView) {
  const used = view.rows[0];
  expect(used?.key).toBe("used");
  expect(view.rows.reduce((sum, row) => sum + row.thousands, 0)).toBe(
    view.total,
  );
  expect(view.rows.reduce((sum, row) => sum + row.tenths, 0)).toBe(1000);
  expect(view.used).toBe(used?.thousands);
  expect(view.percent).toBe(Math.round((used?.tenths ?? 0) / 10));
  expect(view.rows.every((row) => row.thousands >= 0 && row.tenths >= 0)).toBe(
    true,
  );
}

describe("the panel's figures", () => {
  test("Sol at 17K on the proxy reads as the sketch: 2% used, and four rows that add up to 1.05M", () => {
    const view = contextView({ ...sol, tokens: 17_000 }, null);
    expect(view).toMatchObject({
      percent: 2,
      used: 17,
      total: 1050,
      near: false,
    });
    expect(figures(view)).toEqual([
      ["used", 17, 16],
      ["free", 879, 837],
      ["reply", 128, 122],
      ["margin", 26, 25],
    ]);
    expect(tokensLabel(view.total)).toBe("1.05M");
  });

  test("where the provider keeps more than our output cap, its row says so", () => {
    const view = contextView({ ...capped, tokens: 17_000 }, null);
    expect(figures(view)[2]).toEqual(["replyReserve", 128, 122]);
  });

  test("where the published window holds the input alone, there is no reply row", () => {
    // Gemini on Google's own API: the reply comes on top of the 1,048,576 it publishes.
    const gemini = {
      window: 1_048_576,
      reply: 0,
      output: 32_000,
      limit: 1_037_312,
    };
    const view = contextView({ ...gemini, tokens: 17_000 }, null);
    expect(figures(view)).toEqual([
      ["used", 17, 16],
      ["free", 1020, 973],
      ["margin", 12, 11],
    ]);
    expect(tokensLabel(view.total)).toBe("1.049M");
    expectReconciled(view);
  });

  test.each(routes)("Sol's figures reconcile via %s", (_, context) => {
    for (const tokens of [0, 499, 17_000, 433_333, 849_500, 895_972]) {
      const view = contextView({ ...context, tokens }, null);
      expect(view.total).toBe(1050);
      expectReconciled(view);
    }
  });

  test("with the agent's threshold one row joins, the mark is named, and the sum still holds", () => {
    const view = contextView({ ...sol, tokens: 17_000 }, 400_000);
    expect(figures(view)).toEqual([
      ["used", 17, 16],
      ["free", 383, 365],
      ["past", 496, 472],
      ["reply", 128, 122],
      ["margin", 26, 25],
    ]);
    expect(view.threshold).toBe(400);
    expect(view.bar.point).toBeCloseTo(400_000 / 1_050_000);
  });

  test.each([
    ["above", 900_000],
    ["at", 895_972],
  ])("a threshold %s the model's limit takes no effect", (_, compactAt) => {
    const view = contextView({ ...sol, tokens: 300_000 }, compactAt);
    expect(view.rows.map(({ key }) => key)).toEqual([
      "used",
      "free",
      "reply",
      "margin",
    ]);
    expect(view.threshold).toBeNull();
    expect(view.bar.point).toBe(view.bar.limit);
  });

  test("the ring and bar darken within 10% of where the chat compacts, the model's or the agent's", () => {
    expect(contextView({ ...sol, tokens: 806_000 }, null).near).toBe(false);
    expect(contextView({ ...sol, tokens: 806_375 }, null).near).toBe(true);
    expect(contextView({ ...sol, tokens: 359_000 }, 400_000).near).toBe(false);
    expect(contextView({ ...sol, tokens: 360_000 }, 400_000).near).toBe(true);
    // Every figure stays of the window: at compaction Sol's ring stands at 85%.
    expect(contextView({ ...sol, tokens: 895_972 }, null).percent).toBe(85);
  });

  test("after a failed compaction Free is 0 and Used grows into the reserve, which shrinks by as much", () => {
    const past = contextView({ ...sol, tokens: 910_000 }, null);
    expect(figures(past)).toEqual([
      ["used", 910, 867],
      ["free", 0, 0],
      ["reply", 128, 122],
      ["margin", 12, 11],
    ]);
    expect(past.near).toBe(true);
    const over = contextView({ ...sol, tokens: 1_100_000 }, 400_000);
    expect(figures(over)).toEqual([
      ["used", 1050, 1000],
      ["free", 0, 0],
      ["past", 0, 0],
      ["reply", 0, 0],
      ["margin", 0, 0],
    ]);
    expect(over.percent).toBe(100);
    expectReconciled(over);
  });

  test("a small model's figures reconcile too, its reserve a larger share", () => {
    // Mistral Small: a window of 262,144, a reply cap of 32,000 and a margin of 33,926.
    const small = {
      window: 262_144,
      reply: 32_000,
      output: 32_000,
      limit: 196_218,
    };
    const view = contextView({ ...small, tokens: 20_400 }, null);
    expect(figures(view)).toEqual([
      ["used", 20, 78],
      ["free", 176, 671],
      ["reply", 32, 122],
      ["margin", 34, 129],
    ]);
    expect(tokensLabel(view.total)).toBe("262K");
    // At every count and threshold, on a test host's windows (27.7K reads 28K) and Gemini's too.
    for (const context of [
      small,
      { window: 28_182, reply: 2_000, output: 2_000, limit: 16_000 },
      { window: 27_700, reply: 3_000, output: 3_000, limit: 14_474 },
      { window: 1_048_576, reply: 32_000, output: 32_000, limit: 1_005_312 },
    ])
      for (let tokens = 0; tokens <= context.window * 1.1; tokens += 997)
        for (const compactAt of [null, 50_000, 100_000])
          expectReconciled(contextView({ ...context, tokens }, compactAt));
  });
});

test.each([
  [0, "0"],
  [17, "17K"],
  [879, "879K"],
  [1_000, "1M"],
  [1_037, "1.037M"],
  [1_049, "1.049M"],
  [1_050, "1.05M"],
  [1_081, "1.081M"],
])("%i thousand tokens read %s", (thousands, text) => {
  expect(tokensLabel(thousands)).toBe(text);
});

test.each([
  [0, "0.0%"],
  [16, "1.6%"],
  [837, "83.7%"],
  [1000, "100.0%"],
])("%i tenths read %s", (tenths, text) => {
  expect(percentLabel(tenths)).toBe(text);
});

test.each([
  [950, "950"],
  [27_000, "27K"],
  [128_000, "128K"],
  [262_144, "262K"],
  [895_972, "896K"],
  [1_000_000, "1M"],
  [1_050_000, "1.05M"],
])("%i tokens read %s", (tokens, text) => {
  expect(shortTokens(tokens)).toBe(text);
});

test.each([
  [1_050_000, "1M"],
  [1_048_576, "1M"],
  [2_000_000, "2M"],
  [400_000, "400K"],
  [262_144, "256K"],
  [200_000, "200K"],
  [131_072, "128K"],
  [128_000, "128K"],
])("a %i-token window is labelled %s", (tokens, text) => {
  expect(windowLabel(tokens)).toBe(text);
});
