import { expect, test, vi } from "vitest";
import {
  actionKeys,
  messageTime,
  shortcutOf,
  startsSelection,
} from "./Message.tsx";

// The shared message: the time of day beside the name, hours unpadded, the full date as tooltip.
test("a message uses an unpadded 24-hour clock, with a localised date and time in its tooltip", () => {
  const at = new Date(2026, 11, 4, 9, 5).getTime();
  expect(messageTime(at, "en-GB")).toMatchObject({
    time: "9:05",
    full: "Friday, 4 December 2026 at 09:05",
  });
  const evening = new Date(2026, 11, 4, 21, 5).getTime();
  expect(messageTime(evening, "en-US")).toMatchObject({
    time: "21:05",
    full: expect.stringContaining("21:05"),
  });
});

// The tooltip format is kept between messages; a change of the system's time zone, as when the laptop
// travels, must still show at once, in the time and in the tooltip's date.
test("a message's time follows a change of the system's time zone", () => {
  const at = Date.UTC(2026, 11, 5, 1, 5);
  try {
    vi.stubEnv("TZ", "UTC");
    expect(messageTime(at, "en-GB")).toMatchObject({
      time: "1:05",
      full: "Saturday, 5 December 2026 at 01:05",
    });
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(messageTime(at, "en-GB")).toMatchObject({
      time: "17:05",
      full: "Friday, 4 December 2026 at 17:05",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

// A stand-in for a press in the transcript: `inside` says whether its target is in the
// transcript's own content, `control` whether it is in a button, link or field.
const press = ({
  inside = true,
  control = false,
  pointerType = "mouse",
  button = 0,
} = {}) => {
  const target = { closest: () => (control ? {} : null) };
  return {
    pointerType,
    button,
    target: target as unknown as EventTarget,
    currentTarget: { contains: (node: unknown) => inside && node === target },
  };
};

// The toolbars hide while a press in the transcript may select text.
test("a mouse press on a message's text may start a selection", () => {
  expect(startsSelection(press())).toBe(true);
});

test("a press on a control, with another button or by touch starts none", () => {
  expect(startsSelection(press({ control: true }))).toBe(false);
  expect(startsSelection(press({ button: 2 }))).toBe(false);
  expect(startsSelection(press({ pointerType: "touch" }))).toBe(false);
});

// More actions' menu renders outside the transcript, though its events bubble through it; its
// press used to hide the toolbar holding the menu's trigger, so the menu moved away under the
// pointer and Delete message… was lost.
test("a press in a menu or dialog a toolbar opened starts none", () => {
  expect(startsSelection(press({ inside: false }))).toBe(false);
});

// The toolbar's keys, as Slack's where it has one:
// a press names the shortcut a button shows, and a press with Alt or Shift, or of a named key, none.
test("a key press names the shortcut a toolbar button shows, and only a plain or Ctrl/⌘ letter does", () => {
  const press = (key: string, more: Partial<KeyboardEvent> = {}) =>
    shortcutOf({
      key,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      ...more,
    });
  expect(press("t")).toBe(actionKeys.reply);
  expect(press("m")).toBe(actionKeys.more);
  expect(press("c", { ctrlKey: true })).toBe("Ctrl+C");
  expect(press("c", { metaKey: true })).toBe("⌘C");
  expect(press("T", { shiftKey: true })).toBeNull();
  expect(press("t", { altKey: true })).toBeNull();
  expect(press("Enter")).toBeNull();
  expect([actionKeys.reply, actionKeys.more]).toEqual(["T", "M"]);
  expect(["Ctrl+C", "⌘C"]).toContain(actionKeys.copy);
});
