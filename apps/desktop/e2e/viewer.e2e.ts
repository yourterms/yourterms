// Files through the main process: files added by Add files, a paste and a drop, sent without words
// and shown in the message while it is on its way and after, with Escape closing the viewer's Find
// before the viewer; a message's files back in the message box after Withdraw or Stop; and a
// program the window can never have the system open, nor a huge image decoded; and a new query in
// a PDF goes to its match.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import type { FileOpener } from "../src/preload/bridge.ts";
import {
  deliver,
  dismissTooltip,
  expect,
  parts,
  pick,
  settled,
  test,
} from "./app.ts";

const fixture = (name: string) =>
  readFileSync(
    new URL(`../src/renderer/viewer/fixtures/${name}`, import.meta.url),
  );

const samples = () => [
  {
    name: "annual-accounts.pdf",
    mimeType: "application/pdf",
    buffer: fixture("annual-accounts.pdf"),
  },
  {
    name: "vat-notes.md",
    mimeType: "text/markdown",
    buffer: fixture("vat-notes.md"),
  },
  {
    name: "receipt.jpg",
    mimeType: "image/jpeg",
    buffer: fixture("receipt.jpg"),
  },
  { name: "voice.mp3", mimeType: "audio/mpeg", buffer: Buffer.from("ID3 ") },
];

test("files added by button, paste and drop go without words, shown with the message on its way, and Escape closes the tooltip before Find and the viewer", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here first." },
    { text: "Got all five." },
  );
  const window = await profile.launch({ host });
  const { editor, send, transcript } = parts(window);
  await editor.fill("Hello");
  await send.click();
  await expect(transcript).toContainText("Here first.");

  const [pdf, notes, receipt, memo] = samples();
  if (!pdf || !notes || !receipt || !memo) throw new Error("no samples");
  await pick(window, [pdf]);
  // A paste of files adds them all and pastes no text (it used to do nothing), a screenshot among
  // them as the system names it.
  await deliver(editor, "paste", [
    { name: notes.name, mimeType: notes.mimeType, bytes: [...notes.buffer] },
    { name: "image.png", mimeType: "image/jpeg", bytes: [...receipt.buffer] },
  ]);
  // A drop of several files from another app.
  await deliver(editor, "drop", [
    {
      name: receipt.name,
      mimeType: receipt.mimeType,
      bytes: [...receipt.buffer],
    },
    { name: memo.name, mimeType: memo.mimeType, bytes: [...memo.buffer] },
  ]);
  const chips = window.getByRole("list", { name: "Files to send" });
  await expect(chips.getByRole("listitem")).toHaveCount(5);
  await expect(chips.getByRole("img", { name: "receipt.jpg" })).toBeVisible();
  await expect(chips.getByRole("img", { name: "image.png" })).toBeVisible();
  await expect(chips).toContainText("PDF · 48 KB");
  await expect(editor).toHaveValue("");

  // Sent without words; while it is on its way the message shows with its files (they used to show
  // only once its turn came).
  const release = await profile.holdSends();
  await send.click();
  await expect(chips).toBeHidden();
  const sent = transcript.getByRole("list", { name: "Files sent" });
  await expect(sent.getByRole("button", { name: /^Open / })).toHaveCount(5);
  // Clicked once the send's move of the view has ended (`settled`).
  await settled(transcript);
  // Opened while on its way, the file's card is replaced by the turn's once it is accepted; Escape
  // gives focus to that card (found by review: focus was lost with the card that opened it).
  await sent.getByRole("button", { name: "Open annual-accounts.pdf" }).click();
  const viewer = window.getByRole("dialog", { name: "annual-accounts.pdf" });
  await expect(viewer.getByRole("document", { name: "Pages" })).toBeFocused();
  await release();
  // The viewer hides the window behind it from the accessibility tree, so by its element.
  await expect(window.locator("main")).toContainText("Got all five.");
  await window.keyboard.press("Control+f");
  const find = viewer.getByRole("textbox", { name: "Find in file" });
  await expect(find).toBeFocused();
  await viewer.getByRole("button", { name: "More actions" }).hover();
  await dismissTooltip(window, "More actions");
  await expect(find).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(find).toBeHidden();
  await expect(viewer).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  await expect(
    sent.getByRole("button", { name: "Open annual-accounts.pdf" }),
  ).toBeFocused();
  await expect(sent.getByRole("button", { name: /^Open / })).toHaveCount(5);
  const request = JSON.stringify(profile.model.requests.at(-1));
  for (const name of [
    "annual-accounts.pdf",
    "vat-notes.md",
    "receipt.jpg",
    "image.png",
    "voice.mp3",
  ])
    expect(request).toContain(name);
});

// Found by review: Open with your default app handed any file to the system, which runs a program,
// a script or a shortcut; an image whose header declares a huge picture was decoded.
test("a program is never opened in its app, whatever the window asks, and a huge image is never decoded", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Got them." });
  const window = await profile.launch({ host });
  const { send, transcript } = parts(window);
  await pick(window, [
    {
      name: "setup.exe",
      mimeType: "",
      buffer: Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]),
    },
    { name: "run.sh", mimeType: "", buffer: Buffer.from("echo hi\n") },
    // A PNG header that declares 20,000 by 20,000 pixels: 400 megapixels.
    {
      name: "huge.png",
      mimeType: "image/png",
      buffer: Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
        0x44, 0x52, 0, 0, 0x4e, 0x20, 0, 0, 0x4e, 0x20, 8, 6, 0, 0, 0,
      ]),
    },
  ]);
  await send.click();
  await expect(transcript).toContainText("Got them.");

  // Clicked once the reply's move of the view has ended (`settled`).
  await settled(transcript);
  await transcript.getByRole("button", { name: "Open huge.png" }).click();
  const image = window.getByRole("dialog", { name: "huge.png" });
  await expect(image).toContainText("This image is too large to preview.");
  await expect(image.getByRole("img", { name: "huge.png" })).toHaveCount(0);
  await window.keyboard.press("Escape");
  await expect(image).toBeHidden();

  // A program offers Download and Show in folder, never Open with your default app.
  await profile.answerOpen();
  await transcript.getByRole("button", { name: "Open setup.exe" }).click();
  const program = window.getByRole("dialog", { name: "setup.exe" });
  await expect(program).toContainText("No preview for this type of file yet");
  await expect(
    program.getByRole("button", { name: "Show in folder" }),
  ).toBeVisible();
  await window.setViewportSize({ width: 192, height: 192 });
  const close = program.getByRole("button", { name: "Close (Esc)" });
  await expect(close).toBeInViewport({ ratio: 1 });
  // Electron reserves the top 40 px for dragging and the system buttons.
  expect((await close.boundingBox())?.y).toBeGreaterThanOrEqual(40);
  await program.getByRole("button", { name: "More actions" }).click();
  await expect(window.getByRole("menuitem")).toHaveText(["Show in folder"]);
  await window.keyboard.press("Escape");
  await expect(window.getByRole("menu")).toBeHidden();
  await expect(
    program.getByRole("button", { name: "Open with your default app" }),
  ).toHaveCount(0);
  await window.keyboard.press("Escape");
  await expect(program).toBeHidden();
  // The main process refuses it too, whatever the window asks.
  expect(
    await window.evaluate(() =>
      (globalThis as unknown as { files: FileOpener }).files.open(
        "run.sh",
        new TextEncoder().encode("echo hi"),
      ),
    ),
  ).toBe(false);
  expect(await profile.opened()).toEqual([]);
});

// A message with a file sent into a running reply, then withdrawn, used to be gone with its file;
// Withdraw puts both back into the message box.
test("a message with a file withdrawn from a running reply comes back with its file", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const go = join(profile.root, "go");
  profile.model.replies.push({
    toolCalls: [
      {
        name: "shell",
        arguments: {
          command: `until [ -e '${go}' ]; do sleep 0.1; done`,
          description: "Check the figures",
        },
      },
    ],
  });
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("File my taxes");
  await editor.press("Enter");
  await expect(transcript).toContainText("Check the figures");

  const [pdf] = samples();
  if (!pdf) throw new Error("no samples");
  await pick(window, [pdf]);
  await editor.fill("Use these accounts");
  await editor.press("Enter");
  const waiting = window
    .getByRole("list", { name: "Messages waiting to send" })
    .getByRole("listitem");
  await expect(waiting).toContainText("Sends at the next step");
  await waiting.getByRole("button", { name: "Withdraw" }).click();
  await expect(editor).toHaveValue("Use these accounts");
  await expect(
    window.getByRole("list", { name: "Files to send" }),
  ).toContainText("annual-accounts.pdf");
  writeFileSync(go, "");
});

// Found by review: Stop on a message on its way gave back its text but not its files once the
// draft had a file of its own.
test("a message Stop withdraws comes back with its files into a draft that has a file", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { editor, send, stop } = parts(window);
  const [pdf, notes] = samples();
  if (!pdf || !notes) throw new Error("no samples");
  const chips = window.getByRole("list", { name: "Files to send" });
  await profile.holdSends();
  await pick(window, [pdf]);
  await editor.fill("Check the accounts");
  await send.click();
  await expect(chips).toBeHidden();

  await pick(window, [notes]);
  await stop.click();
  await expect(window.getByText("Send cancelled")).toBeVisible();
  await expect(editor).toHaveValue("Check the accounts");
  await expect(chips).toContainText("annual-accounts.pdf");
  await expect(chips).toContainText("vat-notes.md");
});

/** Whether Find's current match shows inside the PDF's pages, by its highlight. */
const matchShows = (pages: Locator) =>
  pages.evaluate((element) => {
    const marks = CSS.highlights.get("viewer-find-current") as
      | Set<Range>
      | undefined;
    const [range] = marks ?? [];
    if (range === undefined) return false;
    const box = range.getBoundingClientRect();
    const view = element.getBoundingClientRect();
    return box.height > 0 && box.top >= view.top && box.bottom <= view.bottom;
  });

// Found by review: a new query whose first match had the page and place of the one before (page 1,
// the first) left the view where it was, far from its match, and Find said "1 of 1"; going to its
// page's top then moved a match its drawn page had already centred out of view.
test("a new query in a PDF shows its match, from the match's own page and from far away", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Got the accounts." });
  const window = await profile.launch({ host });
  // Short, so page 1's top and its lower lines do not show at once.
  await window.setViewportSize({ width: 1280, height: 480 });
  const { send, transcript } = parts(window);
  const [pdf] = samples();
  if (!pdf) throw new Error("no samples");
  await pick(window, [pdf]);
  await send.click();
  await expect(transcript).toContainText("Got the accounts.");
  // Clicked once the reply's move of the view has ended (`settled`).
  await settled(transcript);
  await transcript
    .getByRole("button", { name: "Open annual-accounts.pdf" })
    .click();
  const viewer = window.getByRole("dialog", { name: "annual-accounts.pdf" });
  const pages = viewer.getByRole("document", { name: "Pages" });
  await expect(pages).toBeFocused();
  const zoomIn = viewer.getByRole("button", { name: /^Zoom in/ });
  await zoomIn.click();
  await zoomIn.click();
  await zoomIn.click();
  await window.keyboard.press("Control+f");
  const find = viewer.getByRole("textbox", { name: "Find in file" });
  // All three are on page 1 only, so each query's one match is the first on page 1.
  await find.fill("Fixed");
  await expect(viewer).toContainText("1 of 1");
  await expect.poll(() => matchShows(pages)).toBe(true);

  // From the match's own page, drawn.
  await find.fill("Cash at bank");
  await expect(viewer).toContainText("1 of 1");
  await expect.poll(() => matchShows(pages)).toBe(true);

  // From the last page, with page 1 no longer drawn.
  await pages.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    pages.getByRole("group", { name: "Page 1" }),
  ).not.toBeInViewport();
  await find.fill("Total assets");
  await expect(viewer).toContainText("1 of 1");
  await expect.poll(() => matchShows(pages)).toBe(true);
});
