import { expect, test } from "vitest";
import { fitInto } from "./window-place.ts";

// A 1440 × 900 screen, as left after a wider monitor or one above it was unplugged.
const screen = { x: 0, y: 0, width: 1440, height: 900 };

test.each([
  {
    saved: "on a wider monitor, one column left on this one",
    bounds: { x: 1439, y: 30, width: 1100, height: 760 },
    placed: { x: 340, y: 30, width: 1100, height: 760 },
  },
  {
    saved: "on a monitor above, five rows left on this one",
    bounds: { x: 120, y: -755, width: 1100, height: 760 },
    placed: { x: 120, y: 0, width: 1100, height: 760 },
  },
  {
    saved: "larger than this screen",
    bounds: { x: -200, y: -100, width: 2000, height: 1200 },
    placed: { x: 0, y: 0, width: 1440, height: 900 },
  },
  {
    saved: "inside this screen",
    bounds: { x: 40, y: 30, width: 1100, height: 760 },
    placed: { x: 40, y: 30, width: 1100, height: 760 },
  },
])("a window saved $saved opens whole on it", ({ bounds, placed }) => {
  expect(fitInto(bounds, screen)).toEqual(placed);
});
