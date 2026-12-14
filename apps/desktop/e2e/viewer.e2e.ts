// Files and the file viewer: files added by Add files, a paste and a drop, sent without words and
// shown in the message while it is on its way and after; each previewed type opening in the viewer
// with its tools, and a type without a preview with the ways to open it elsewhere; Find, the zoom
// keys, Esc closing Find before the viewer, and typing that changes nothing while the viewer is
// open.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import type { FileOpener } from "../src/preload/bridge.ts";
import { deliver, expect, type Profile, parts, pick, test } from "./app.ts";

const fixture = (name: string) =>
  readFileSync(
    new URL(`../src/renderer/viewer/fixtures/${name}`, import.meta.url),
  );

const log = Array.from({ length: 300 }, (_, i) =>
  i === 9 || i === 149 ? `line ${i + 1} match` : `line ${i + 1}`,
).join("\n");

/** The viewer's zoom, as its control shows it. */
const zoom = (viewer: Locator) =>
  viewer.getByRole("button", { name: /^\d+%$/ });

const samples = () => [
  {
    name: "annual-accounts.pdf",
    mimeType: "application/pdf",
    buffer: fixture("annual-accounts.pdf"),
  },
  { name: "log.txt", mimeType: "text/plain", buffer: Buffer.from(log) },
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

test("files added by button, paste and drop go without words, shown with the message on its way", async ({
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

  const [pdf, , notes, receipt, memo] = samples();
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
  // Opened while on its way, the file's card is replaced by the turn's once it is accepted; Escape
  // gives focus to that card (found by review: focus was lost with the card that opened it).
  await sent.getByRole("button", { name: "Open annual-accounts.pdf" }).click();
  const viewer = window.getByRole("dialog", { name: "annual-accounts.pdf" });
  await expect(viewer.getByRole("document", { name: "Pages" })).toBeFocused();
  await release();
  // The viewer hides the window behind it from the accessibility tree, so by its element.
  await expect(window.locator("main")).toContainText("Got all five.");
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

/** Sends the samples named `names` in one message, and resolves the window and its parts. */
async function sent(profile: Profile, names: string[]) {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Got them." });
  const window = await profile.launch({ host });
  const shown = parts(window);
  await pick(
    window,
    samples().filter((sample) => names.includes(sample.name)),
  );
  await shown.send.click();
  await expect(shown.transcript).toContainText("Got them.");
  return { window, ...shown };
}

test("a PDF, a text and a Markdown file open with Find and zoom, Escape closes Find first, and typing changes nothing", async ({
  profile,
}) => {
  const { window, editor, transcript } = await sent(profile, [
    "annual-accounts.pdf",
    "log.txt",
    "vat-notes.md",
  ]);

  // A PDF: who shared it, when and where; thumbnails; Find, with Escape closing it before the
  // viewer; the zoom keys; focus back on its card.
  const card = transcript.getByRole("button", {
    name: "Open annual-accounts.pdf",
  });
  await card.click();
  const pdf = window.getByRole("dialog", { name: "annual-accounts.pdf" });
  await expect(pdf).toContainText("You");
  await expect(pdf).toContainText("Today at");
  await expect(pdf).toContainText("in Assistant’s chat");
  await expect(
    pdf.getByRole("listbox", { name: "Page thumbnails" }).getByRole("option"),
  ).toHaveCount(3);
  await expect(pdf.getByRole("document", { name: "Pages" })).toBeFocused();
  const fitted = await zoom(pdf).textContent();
  await window.keyboard.press("+");
  await expect(zoom(pdf)).not.toHaveText(fitted ?? "");
  await window.keyboard.press("0");
  await expect(zoom(pdf)).toHaveText(fitted ?? "");
  // The app's own Ctrl+F (the chat's search) does not open behind it; the viewer's Find does.
  await window.keyboard.press("Control+f");
  const find = pdf.getByRole("textbox", { name: "Find in file" });
  await expect(find).toBeFocused();
  await window.keyboard.type("Input VAT");
  await expect(
    pdf.getByRole("status").filter({ hasText: "1 of 1" }),
  ).toBeVisible();
  await expect(
    window.getByRole("textbox", { name: "Search chat and threads" }),
  ).toHaveCount(0);
  // Each page is a group named by its number whose text is read aloud (found by review: as an
  // image, its text was hidden from screen readers).
  await expect(pdf.getByRole("group", { name: "Page 3" })).toContainText(
    "Input VAT",
  );
  await window.keyboard.press("Escape");
  await expect(find).toBeHidden();
  await expect(pdf).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(pdf).toBeHidden();
  await expect(card).toBeFocused();

  // Text: Find reaches a match further down and brings it into view.
  await transcript.getByRole("button", { name: "Open log.txt" }).click();
  const text = window.getByRole("dialog", { name: "log.txt" });
  await expect(text.getByText("line 300")).toBeVisible();
  await window.keyboard.press("Control+f");
  await window.keyboard.type("match");
  await expect(
    text.getByRole("status").filter({ hasText: "1 of 2" }),
  ).toBeVisible();
  await window.keyboard.press("Enter");
  await expect(
    text.getByRole("status").filter({ hasText: "2 of 2" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      window.evaluate(() => {
        const [range] = CSS.highlights.get("viewer-find-current") ?? [];
        const box = (range as Range | undefined)?.getBoundingClientRect();
        return box !== undefined && box.top > 0 && box.bottom < innerHeight;
      }),
    )
    .toBe(true);
  await window.keyboard.press("Escape");
  await window.keyboard.press("Escape");
  await expect(text).toBeHidden();

  // Markdown, rendered only, and typing meant for the message box changes nothing while it is
  // open (plain keys used to close the viewer and quote the file).
  await transcript.getByRole("button", { name: "Open vat-notes.md" }).click();
  const notes = window.getByRole("dialog", { name: "vat-notes.md" });
  const heading = notes.getByRole("heading", {
    name: "Notes for the Q3 VAT return",
  });
  await expect(heading).toBeVisible();
  await window.keyboard.type("can you check this, a or o?");
  await expect(notes).toBeVisible();
  await expect(heading).toBeVisible();
  await expect(notes.getByRole("button", { name: "Copy text" })).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(notes).toBeHidden();
  await expect(editor).toHaveValue("");
});

test("an image zooms by its keys and closes on its ground, and a type without a preview offers the ways to open it", async ({
  profile,
}) => {
  const { window, transcript } = await sent(profile, [
    "receipt.jpg",
    "voice.mp3",
  ]);

  // An image: the zoom keys, a drag that pans and does not close it, and a click on the ground
  // around it that does.
  await transcript.getByRole("button", { name: "Open receipt.jpg" }).click();
  const photo = window.getByRole("dialog", { name: "receipt.jpg" });
  await expect
    .poll(() =>
      photo
        .getByRole("img", { name: "receipt.jpg" })
        .evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBe(520);
  await window.keyboard.type("abc");
  const fit = await zoom(photo).textContent();
  await window.keyboard.press("=");
  await expect(zoom(photo)).toHaveText("100%");
  await window.keyboard.press("-");
  await expect(zoom(photo)).toHaveText("75%");
  await window.keyboard.press("0");
  await expect(zoom(photo)).toHaveText(fit ?? "");
  await window.keyboard.press("+");
  const ground = photo.getByRole("document", { name: "receipt.jpg" });
  const box = await ground.boundingBox();
  if (!box) throw new Error("no image ground");
  await window.mouse.move(box.x + 20, box.y + 20);
  await window.mouse.down();
  await window.mouse.move(box.x + 120, box.y + 80, { steps: 5 });
  await window.mouse.up();
  await expect(photo).toBeVisible();
  await window.mouse.click(box.x + 20, box.y + 20);
  await expect(photo).toBeHidden();

  // A type without a preview: its name and size, and the ways to open it elsewhere.
  await transcript.getByRole("button", { name: "Open voice.mp3" }).click();
  const memo = window.getByRole("dialog", { name: "voice.mp3" });
  await expect(memo).toContainText("No preview for this type of file yet");
  await expect(memo).toContainText("MP3 · 4 bytes");
  await profile.answerOpen();
  await memo
    .getByRole("button", { name: "Open with your default app" })
    .click();
  await expect.poll(async () => (await profile.opened()).length).toBe(1);
  // Show in folder saves it in Downloads once, however often it is asked.
  const downloads = join(profile.root, "downloads");
  mkdirSync(downloads);
  await profile.answerShow(downloads);
  for (let i = 0; i < 2; i++) {
    await memo.getByRole("button", { name: "More actions" }).click();
    await window.getByRole("menuitem", { name: "Show in folder" }).click();
  }
  await expect.poll(async () => (await profile.opened()).length).toBe(2);
  expect(readdirSync(downloads)).toEqual(["voice.mp3"]);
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

// Found by review: Open with your default app handed any file to the system, which runs a program,
// a script or a shortcut; an image whose header declares a huge picture was decoded as a thumbnail.
test("a program is never opened in its app, a huge image is never decoded, and a shared file names its agent", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Got them." },
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: "cp attachments/*/run.sh back.sh",
            description: "Copy the script",
          },
        },
        { name: "share_file", arguments: { path: "back.sh" } },
      ],
    },
    { text: "Shared it back." },
  );
  const window = await profile.launch({ host });
  const { editor, send, transcript } = parts(window);
  // A PNG header that declares 20,000 by 20,000 pixels: 400 megapixels.
  const huge = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
    0x44, 0x52, 0, 0, 0x4e, 0x20, 0, 0, 0x4e, 0x20, 8, 6, 0, 0, 0,
  ]);
  await pick(window, [
    {
      name: "setup.exe",
      mimeType: "",
      buffer: Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]),
    },
    { name: "run.sh", mimeType: "", buffer: Buffer.from("echo hi\n") },
    { name: "huge.png", mimeType: "image/png", buffer: huge },
  ]);
  await send.click();
  await expect(transcript).toContainText("Got them.");

  // The huge image shows as a card, not a thumbnail, and its viewer says it is too large.
  const card = transcript.getByRole("button", { name: "Open huge.png" });
  await expect(card).toContainText("PNG");
  await card.click();
  const image = window.getByRole("dialog", { name: "huge.png" });
  await expect(image).toContainText("This image is too large to preview.");
  await expect(image.getByRole("img", { name: "huge.png" })).toHaveCount(0);
  await window.keyboard.press("Escape");

  // A program offers Download and Show in folder, never Open with your default app.
  await profile.answerOpen();
  await transcript.getByRole("button", { name: "Open setup.exe" }).click();
  const program = window.getByRole("dialog", { name: "setup.exe" });
  await expect(program).toContainText("No preview for this type of file yet");
  await expect(
    program.getByRole("button", { name: "Show in folder" }),
  ).toBeVisible();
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

  // A file the agent shared names the agent in the viewer's header.
  await editor.fill("Share the script back");
  await send.click();
  await expect(transcript).toContainText("Shared it back.");
  await transcript.getByRole("button", { name: "Open back.sh" }).click();
  const shared = window.getByRole("dialog", { name: "back.sh" });
  await expect(shared.getByText("Assistant", { exact: true })).toBeVisible();
  await expect(shared).toContainText("echo hi");
});

// Found by review: Stop on a message on its way gave back its text but not its files once the
// draft had a file of its own, and the recovery action gave back only the text.
test("a message Stop withdraws comes back with its files, also into a draft that has a file", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Here first." });
  const window = await profile.launch({ host });
  const { editor, send, stop, transcript } = parts(window);
  await editor.fill("Hello");
  await send.click();
  await expect(transcript).toContainText("Here first.");

  const [pdf, log] = samples();
  if (!pdf || !log) throw new Error("no samples");
  const chips = window.getByRole("list", { name: "Files to send" });
  const release = await profile.holdSends();
  const sendHeld = async (text: string) => {
    await pick(window, [pdf]);
    await editor.fill(text);
    await send.click();
    await expect(chips).toBeHidden();
  };

  // Into a box with a file of its own but no words, it comes back whole at once.
  await sendHeld("Check the accounts");
  await pick(window, [log]);
  await stop.click();
  await expect(window.getByText("Send cancelled")).toBeVisible();
  await expect(editor).toHaveValue("Check the accounts");
  await expect(chips).toContainText("annual-accounts.pdf");
  await expect(chips).toContainText("log.txt");

  // Into a box with words, it is offered, and Put back gives its files with its words.
  await chips.getByRole("button", { name: "Remove log.txt" }).click();
  await editor.fill("");
  await sendHeld("Check them again");
  await editor.fill("My own words");
  await stop.click();
  await expect(window.getByText("Send cancelled")).toBeVisible();
  await expect(chips).toBeHidden();
  await window.getByRole("button", { name: "Put back in message box" }).click();
  await window
    .getByRole("menuitem", { name: /Replace draft with earlier message/ })
    .click();
  await expect(editor).toHaveValue("Check them again");
  await expect(chips).toContainText("annual-accounts.pdf");
  await release();
});
