import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { offerMove } from "./move.ts";

// Electron's app and dialog as a Mac shows them: the version the build was stamped with, whether
// it runs from Applications, the member's answer to the first sheet, and what Electron's move does
// (its documented outcomes: an app of that name already there, which it hands to the conflict
// handler, or a copy that fails and throws).
const mac = vi.hoisted(() => ({
  version: "2027.1.3",
  inApplications: false,
  answer: 0,
  move: "moves" as "moves" | "finds an installed app" | "fails to copy",
  conflictAnswer: undefined as boolean | undefined,
  sheets: [] as { message: string; detail?: string }[],
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => mac.version,
    isInApplicationsFolder: () => mac.inApplications,
    moveToApplicationsFolder: (options: {
      conflictHandler: (type: "exists" | "existsAndRunning") => boolean;
    }) => {
      if (mac.move === "fails to copy")
        throw new Error(
          "Failed to copy current bundle to the applications folder",
        );
      if (mac.move === "finds an installed app") {
        mac.conflictAnswer = options.conflictHandler("exists");
        return false;
      }
      return true;
    },
  },
  dialog: {
    showMessageBox: async (
      _window: BrowserWindow,
      sheet: { message: string; detail?: string },
    ) => {
      mac.sheets.push({ message: sheet.message, detail: sheet.detail });
      return { response: mac.answer };
    },
  },
}));

const window = {} as BrowserWindow;
const stillHere =
  "YourTerms could not move to your Applications folder and is still running from where you opened it.";

beforeEach(() => {
  Object.assign(mac, {
    version: "2027.1.3",
    inApplications: false,
    answer: 0,
    move: "moves",
    conflictAnswer: undefined,
    sheets: [],
  });
});

describe("the move to Applications", () => {
  it("is not offered by a checkout's build, a branch image included", async () => {
    mac.version = "0.0.0";
    await offerMove(window);
    expect(mac.sheets).toEqual([]);
  });

  it("is not offered once the app runs from Applications", async () => {
    mac.inApplications = true;
    await offerMove(window);
    expect(mac.sheets).toEqual([]);
  });

  it("moves without a second sheet when the member accepts and the copy succeeds", async () => {
    await offerMove(window);
    expect(mac.sheets.map((sheet) => sheet.message)).toEqual([
      "Move YourTerms to your Applications folder?",
    ]);
  });

  // A branch's or older build must never trash the YourTerms already installed.
  it("leaves an installed YourTerms in place and says how to replace it", async () => {
    mac.move = "finds an installed app";
    await offerMove(window);
    expect(mac.conflictAnswer).toBe(false);
    expect(mac.sheets[1]).toEqual({
      message: stillHere,
      detail:
        "Your Applications folder already has YourTerms, which stays as it is. To replace it, quit YourTerms and drag this one onto the Applications folder.",
    });
  });

  it("says the app is still where it was when the copy fails", async () => {
    mac.move = "fails to copy";
    await offerMove(window);
    expect(mac.sheets[1]).toEqual({ message: stillHere, detail: undefined });
  });
});
