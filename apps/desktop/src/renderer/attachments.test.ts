import { type AgentFile, MAX_FILE_BYTES } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { createAttachments } from "./attachments.ts";
import { MAX_RECOVERY_COPIES } from "./drafts.ts";
import type { MessageKey } from "./messages.ts";
import type { SentFile } from "./viewer/store.ts";

function setup() {
  let ids = 0;
  return createAttachments(() => `c${++ids}`);
}

const text = (name: string, content = "notes") =>
  new File([content], name, { type: "text/plain" });

// The host's record of an uploaded file, as `file/upload` answers it.
const kept = (id: string): AgentFile => ({
  id,
  name: id,
  path: `/workspace/attachments/${id}`,
  size: 5,
  mediaType: "text/plain",
});
const ids = (uploaded: SentFile[]) => uploaded.map((file) => file.id);

const shown = (list: ReturnType<ReturnType<typeof setup>["get"]>) =>
  list.map((chip) => [
    chip.name,
    chip.state === "failed" ? chip.error : chip.state,
  ]);

test("a file over the size limit and an 11th file stay as chips that say why, and a file with an added name replaces it even at the limit", () => {
  const files = setup();
  files.add("d1", [
    new File([new Uint8Array(MAX_FILE_BYTES + 1)], "scan.pdf"),
    ...Array.from({ length: 10 }, (_, i) => text(`file${i}.txt`)),
    text("extra.txt"),
    text("file3.txt", "newer notes"),
  ]);

  const list = files.get("d1");
  expect(shown(list).filter(([, state]) => state !== "added")).toEqual([
    ["scan.pdf", "attach.tooLarge"],
    ["extra.txt", "attach.tooMany"],
  ]);
  expect(list.filter((chip) => chip.state === "added")).toHaveLength(10);
  const replaced = list.find((chip) => chip.name === "file3.txt");
  expect(replaced?.state === "added" && replaced.file.size).toBe(11);
  // Each draft has its own files.
  expect(files.get("d2")).toEqual([]);
});

// Files used to upload as soon as they were added, so a file removed or left in a draft stayed
// on the host; now Send uploads them, and only then do their chips go.
test("Send uploads the draft's files and starts the message with their IDs, and the chips go", async () => {
  const files = setup();
  files.add("d1", [text("a.txt"), text("b.txt")]);
  const started: string[][] = [];

  const sending = files.send(
    "d1",
    async (file) => kept(`id-${file.name}`),
    (uploaded) => started.push(ids(uploaded)) > 0,
  );
  expect(shown(files.get("d1"))).toEqual([
    ["a.txt", "uploading"],
    ["b.txt", "uploading"],
  ]);

  expect(await sending).toBe(true);
  expect(started).toEqual([["id-a.txt", "id-b.txt"]]);
  expect(files.get("d1")).toEqual([]);
});

// The chips went before the message was saved to be sent, so a save that failed lost them.
test("a message that does not leave keeps its files for the next Send", async () => {
  const files = setup();
  files.add("d1", [text("a.txt")]);

  expect(
    await files.send(
      "d1",
      async (file) => kept(`id-${file.name}`),
      () => false,
    ),
  ).toBe(false);
  expect(shown(files.get("d1"))).toEqual([["a.txt", "uploaded"]]);
});

// All files were read into base64 and sent at once: ten 10 MB files held about 133 MB of text
// and the app's main process.
test("files upload one at a time", async () => {
  const files = setup();
  files.add("d1", [text("a.txt"), text("b.txt")]);
  const uploading: string[] = [];
  const finish: (() => void)[] = [];

  const sending = files.send(
    "d1",
    (file) =>
      new Promise((resolve) => {
        uploading.push(file.name);
        finish.push(() => resolve(kept(`id-${file.name}`)));
      }),
    () => true,
  );
  await Promise.resolve();
  expect(uploading).toEqual(["a.txt"]);
  finish[0]?.();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(uploading).toEqual(["a.txt", "b.txt"]);
  finish[1]?.();

  expect(await sending).toBe(true);
});

// The files that did upload were uploaded again by the next Send.
test("a failed upload sends nothing: its chip says why, and the next Send sends the others without uploading them again", async () => {
  const files = setup();
  files.add("d1", [text("a.txt"), text("b.txt"), text("c.txt")]);
  const started: string[][] = [];
  const start = (uploaded: SentFile[]) => started.push(ids(uploaded)) > 0;

  const failed = await files.send(
    "d1",
    async (file) => {
      // A file that can no longer be read rejects, so its chip does not stay on Uploading.
      if (file.name === "c.txt")
        throw new DOMException("gone", "NotFoundError");
      return file.name === "b.txt"
        ? { error: "attach.failed" satisfies MessageKey }
        : kept(`id-${file.name}`);
    },
    start,
  );
  expect(failed).toBe(false);
  expect(started).toEqual([]);
  expect(shown(files.get("d1"))).toEqual([
    ["a.txt", "uploaded"],
    ["b.txt", "attach.failed"],
    ["c.txt", "attach.unreadable"],
  ]);

  for (const chip of files.get("d1"))
    if (chip.state === "failed") files.remove("d1", chip.id);
  files.add("d1", [text("d.txt")]);
  expect(
    await files.send("d1", async (file) => kept(`again-${file.name}`), start),
  ).toBe(true);
  expect(started).toEqual([["id-a.txt", "again-d.txt"]]);
});

// Removing the last uploading chip used to let a second Send start a second turn.
test("a file removed while it uploads is not sent, and the message is on its way until it leaves", async () => {
  const files = setup();
  files.add("d1", [text("a.txt"), text("b.txt")]);
  const started: string[][] = [];
  let finish: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const sending = files.send(
    "d1",
    async (file) => {
      await held;
      return kept(`id-${file.name}`);
    },
    (uploaded) => started.push(ids(uploaded)) > 0,
  );
  for (const chip of files.get("d1")) files.remove("d1", chip.id);
  expect(files.sending("d1")).toBe(true);
  finish();

  expect(await sending).toBe(true);
  expect(started).toEqual([[]]);
  expect(files.sending("d1")).toBe(false);
});

// A routine's Edit replaced the draft's text but left its files, which went with the edit
// message. A replaced draft's files go and come back with its text.
test("a draft's files go aside with its replaced text, come back with it, and go when it is dismissed", () => {
  const files = setup();
  files.add("d1", [text("invoice.pdf")]);
  files.setAside("d1");
  expect(files.get("d1")).toEqual([]);
  files.add("d1", [text("edit.txt")]);
  files.bringBack("d1", true);
  expect(shown(files.get("d1"))).toEqual([["invoice.pdf", "added"]]);
  files.bringBack("d1", true);
  expect(shown(files.get("d1"))).toEqual([["edit.txt", "added"]]);
  files.dropAside("d1");
  files.bringBack("d1", false);
  expect(files.get("d1")).toEqual([]);
});

// Only the newest copy kept files: one kept on top of an older copy lost the older copy's.
test("each recovery copy keeps its own files, also under newer copies, until it comes back", () => {
  const files = setup();
  files.add("d1", [text("first.txt")]);
  files.setAside("d1");
  files.setAside("d1", false);
  files.add("d1", [text("second.txt")]);
  files.setAside("d1");
  files.bringBack("d1", false);
  expect(shown(files.get("d1"))).toEqual([["second.txt", "added"]]);
  files.dropAside("d1");
  files.bringBack("d1", true);
  expect(shown(files.get("d1"))).toEqual([["first.txt", "added"]]);
  files.bringBack("d1", false);
  expect(shown(files.get("d1"))).toEqual([["second.txt", "added"]]);
});

// Files set aside stayed for every copy the drafts had already dropped past their cap.
test("keeping a 21st copy's files drops the oldest copy's", () => {
  const files = setup();
  for (let at = 0; at <= MAX_RECOVERY_COPIES; at++) {
    files.add("d1", [text(`f${at}.txt`)]);
    files.setAside("d1");
  }
  const back: string[] = [];
  for (let at = 0; at <= MAX_RECOVERY_COPIES; at++) {
    files.bringBack("d1", false);
    back.push(...files.get("d1").map((chip) => chip.name));
  }
  expect(back).toHaveLength(MAX_RECOVERY_COPIES);
  expect(back[0]).toBe(`f${MAX_RECOVERY_COPIES}.txt`);
  expect(back.at(-1)).toBe("f1.txt");
});

test("a deleted thread's draft and copies lose their files", () => {
  const files = setup();
  files.add("d1", [text("first.txt")]);
  files.setAside("d1");
  files.add("d1", [text("second.txt")]);
  files.forget("d1");
  expect(files.get("d1")).toEqual([]);
  files.bringBack("d1", false);
  expect(files.get("d1")).toEqual([]);
});

// An automatic update waits while a draft holds files, which a restart loses: the store says so
// for any draft, refused chips aside, until the files are sent, removed or go with their thread.
test("the store says whether any draft holds a file, until the last one is sent, removed or forgotten", async () => {
  const files = setup();
  expect(files.holdFiles()).toBe(false);
  files.add("d1", [new File([new Uint8Array(MAX_FILE_BYTES + 1)], "scan.pdf")]);
  expect(files.holdFiles()).toBe(false);
  files.add("d1", [text("notes.txt")]);
  files.add("d2", [text("plan.txt")]);
  expect(files.holdFiles()).toBe(true);

  await files.send(
    "d1",
    async (file) => kept(file.name),
    () => true,
  );
  expect(files.holdFiles()).toBe(true);
  const [plan] = files.get("d2");
  files.remove("d2", plan?.id ?? "");
  expect(files.holdFiles()).toBe(false);
  files.add("d3", [text("draft.txt")]);
  files.forget("d3");
  expect(files.holdFiles()).toBe(false);
});

// Up, Use again and a routine's Edit put a draft and its files into a recovery copy, which a
// restart loses as well: the copy's files keep the update waiting until they come back, are
// dismissed or the copy is dropped past the cap.
test("files in a recovery copy still count, until the copy is dismissed or dropped past the cap", () => {
  const files = setup();
  files.add("d1", [text("notes.txt")]);
  files.setAside("d1");
  expect(files.get("d1")).toEqual([]);
  expect(files.holdFiles()).toBe(true);
  files.bringBack("d1", false);
  expect(files.holdFiles()).toBe(true);

  files.setAside("d1");
  files.dropAside("d1");
  expect(files.holdFiles()).toBe(false);

  files.add("d2", [text("plan.txt")]);
  files.setAside("d2");
  for (let i = 0; i < MAX_RECOVERY_COPIES; i++) files.setAside("d2", false);
  expect(files.holdFiles()).toBe(false);
});

test("bringing back a copy without files over a draft with files counts the draft's as the draft goes", () => {
  const files = setup();
  files.setAside("d1", false);
  files.add("d1", [text("notes.txt")]);
  files.bringBack("d1", true);
  expect(files.holdFiles()).toBe(true);
  files.bringBack("d1", false);
  expect(files.holdFiles()).toBe(true);

  files.setAside("d2", false);
  files.add("d2", [text("plan.txt")]);
  files.forget("d1");
  files.bringBack("d2", false);
  expect(files.holdFiles()).toBe(false);
});

// The count is kept, not worked out: adding refused files, which pile up without a cap, never
// walks the draft's chips for it (the count of the reviewed head did, twice per file).
test("adding refused files never walks the chips to count what is held", () => {
  const files = setup();
  const some = Array.prototype.some;
  let walks = 0;
  Array.prototype.some = function (...args) {
    walks += 1;
    return some.apply(this, args as Parameters<typeof some>);
  };
  try {
    for (let i = 0; i < 100; i++)
      files.add("d1", [
        new File([new Uint8Array(MAX_FILE_BYTES + 1)], `big${i}.bin`),
      ]);
  } finally {
    Array.prototype.some = some;
  }
  expect(walks).toBe(0);
  expect(files.holdFiles()).toBe(false);
});
