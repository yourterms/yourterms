import { expect, test } from "vitest";
import {
  clampWidth,
  draggedWidth,
  savedWidth,
  widthAfterKey,
} from "./Splitter.tsx";

const bounds = { initial: 248, min: 220, max: 360 };
const key = (key: string, shiftKey = false) => ({ key, shiftKey });

// Arrows 10 px as Slack's sidebar edge, Shift 48, Home and End to the bounds, Enter
// back to the initial width, never past a bound.
test.each([
  [key("ArrowRight"), 248, 258],
  [key("ArrowLeft"), 248, 238],
  [key("ArrowRight", true), 248, 296],
  [key("ArrowLeft", true), 248, 220],
  [key("ArrowRight"), 352, 360],
  [key("Home"), 300, 220],
  [key("End"), 300, 360],
  [key("Enter"), 300, 248],
])("%j from %i gives %i", (event, width, next) => {
  expect(widthAfterKey(event, width, bounds)).toBe(next);
});

// The thread pane's handle is on its leading border, so ← widens it.
test.each([
  [key("ArrowLeft"), 248, 258],
  [key("ArrowRight", true), 248, 220],
  [key("Home"), 300, 220],
])("on a leading border %j from %i gives %i", (event, width, next) => {
  expect(widthAfterKey(event, width, bounds, "start")).toBe(next);
});

// The agents list collapses to its 57 px strip: the narrowing arrow at the least width and Home
// collapse it, the other arrow brings it back at the least. (Enter there is the toggle's, in
// `Splitter`.)
test.each([
  [key("ArrowLeft"), 228, 220],
  [key("ArrowLeft"), 220, 57],
  [key("ArrowLeft"), 57, 57],
  [key("Home"), 300, 57],
  [key("ArrowRight"), 57, 220],
])("collapsing, %j from %i gives %i", (event, width, next) => {
  expect(widthAfterKey(event, width, bounds, "end", 57)).toBe(next);
});

// As Telegram Desktop's chat list: a drag past half the least width snaps to the strip; and
// as Slack's resizer, within 15 px of the initial width it holds there.
test.each([
  [300, 300],
  [264, 264],
  [263, 248],
  [233, 248],
  [232, 232],
  [150, 220],
  [110, 220],
  [109, 57],
  [20, 57],
])("dragged to %i the pane is %i", (width, next) => {
  expect(draggedWidth(width, bounds, 57)).toBe(next);
});

test("without a snap a drag stops at the least width", () => {
  expect(draggedWidth(20, bounds)).toBe(220);
});

test("other keys leave the width to the page", () => {
  expect(widthAfterKey(key("a"), 248, bounds)).toBeNull();
});

test("a width is kept within its bounds", () => {
  expect(clampWidth(100, bounds)).toBe(220);
  expect(clampWidth(500, bounds)).toBe(360);
  expect(clampWidth(300, bounds)).toBe(300);
});

test("the saved width comes back within the bounds, the initial one when none or unreadable", () => {
  const storage = (value: string | null) => ({ getItem: () => value });
  expect(savedWidth(storage("300"), "w", bounds)).toBe(300);
  expect(savedWidth(storage("900"), "w", bounds)).toBe(360);
  expect(savedWidth(storage(null), "w", bounds)).toBe(248);
  expect(savedWidth(storage("wide"), "w", bounds)).toBe(248);
});
