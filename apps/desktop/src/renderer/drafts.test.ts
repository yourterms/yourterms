import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createDrafts, draftKey, MAX_RECOVERY_COPIES } from "./drafts.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/**
 * Stands in for localStorage, which keeps the drafts across restarts; it refuses to write the keys
 * in `full`, as a full storage does, and counts what it reads and writes.
 */
function memoryStorage() {
  const items = new Map<string, string>();
  const full = new Set<string>();
  const used = new Set<string>();
  return {
    items,
    full,
    used,
    getItem: (key: string) => {
      used.add(key);
      return items.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (full.has(key)) throw new DOMException("full", "QuotaExceededError");
      used.add(key);
      items.set(key, value);
    },
    removeItem: (key: string) => {
      used.add(key);
      items.delete(key);
    },
  };
}

test("each chat keeps its own draft across a restart", () => {
  const storage = memoryStorage();
  const before = createDrafts(storage);
  const chatOnR1 = draftKey("r1", "t1");
  const otherChat = draftKey("r1", "t2");
  const sameChatIdOnR2 = draftKey("r2", "t1");

  before.set(otherChat, "A new question");
  before.set(chatOnR1, "A follow-up");
  before.save();

  const after = createDrafts(storage);
  expect(after.get(otherChat)).toBe("A new question");
  expect(after.get(chatOnR1)).toBe("A follow-up");
  expect(after.get(sameChatIdOnR2)).toBe("");
});

test("typing is saved 250 ms after the first change, and an emptied draft is removed", () => {
  const storage = memoryStorage();
  const drafts = createDrafts(storage);
  const key = draftKey("r1", "t1");

  drafts.set(key, "Hel");
  vi.advanceTimersByTime(200);
  drafts.set(key, "Hello");
  expect(storage.items.get(key)).toBeUndefined();
  vi.advanceTimersByTime(50);
  expect(storage.items.get(key)).toBe("Hello");

  drafts.set(key, "");
  drafts.save();
  expect(storage.items.has(key)).toBe(false);
});

// The draft a Replace draft overwrote was left only on the clipboard.
test("a replaced draft is kept as the chat's recovery copy across a restart until it is brought back", () => {
  const storage = memoryStorage();
  const before = createDrafts(storage);
  const chat = draftKey("r1", "t1");
  before.set(chat, "My newer draft");

  before.replace(chat, "The recovered prompt");

  const after = createDrafts(storage);
  expect(after.get(chat)).toBe("The recovered prompt");
  expect(after.recoveryCopy(chat)).toBe("My newer draft");
  after.restoreRecoveryCopy(chat);
  expect(after.get(chat)).toBe("My newer draft");
  expect(after.recoveryCopy(chat)).toBe("The recovered prompt");
});

// A second replace overwrote the first copy, and restoring a copy overwrote the draft's newer
// edits.
test("every replaced draft stays recoverable, newest first, and restoring keeps the draft it replaces", () => {
  const drafts = createDrafts(memoryStorage());
  const chat = draftKey("r1", "t1");
  drafts.set(chat, "Draft A");
  drafts.replace(chat, "Prompt B");
  drafts.replace(chat, "Prompt C");
  drafts.set(chat, "Prompt C, edited");

  expect(drafts.recoveryCopy(chat)).toBe("Prompt B");
  drafts.restoreRecoveryCopy(chat);
  expect(drafts.get(chat)).toBe("Prompt B");
  expect(drafts.recoveryCopy(chat)).toBe("Prompt C, edited");
  drafts.dismissRecoveryCopy(chat);
  expect(drafts.recoveryCopy(chat)).toBe("Draft A");
  drafts.set(chat, "");
  drafts.restoreRecoveryCopy(chat);
  expect(drafts.get(chat)).toBe("Draft A");
  expect(drafts.recoveryCopy(chat)).toBeNull();
});

test("a deleted thread's draft goes with its recovery copies, and other drafts stay", () => {
  const storage = memoryStorage();
  const drafts = createDrafts(storage);
  const deleted = draftKey("r1", "t1");
  const other = draftKey("r1", "t2");
  drafts.set(deleted, "First");
  drafts.replace(deleted, "Recovered");
  drafts.set(other, "Keep me");
  drafts.save();

  drafts.remove(deleted);
  expect(drafts.get(deleted)).toBe("");
  expect(drafts.recoveryCopy(deleted)).toBeNull();
  expect([...storage.items.keys()]).toEqual([other]);
});

// A draft of files alone is kept as a recovery copy too, so its files have one to go with.
test("a draft with files and no text is kept as an empty recovery copy when replaced", () => {
  const drafts = createDrafts(memoryStorage());
  const key = draftKey("r1", "t1");
  expect(drafts.replace(key, "Edit your routine: “Open invoices” ", true)).toBe(
    "kept",
  );
  expect(drafts.recoveryCopy(key)).toBe("");
  expect(drafts.replace(key, "Edit your routine: “Open invoices” ")).toBe(
    "none",
  );
});

// Up over a draft keeps it aside, also one with the words of the message Up shows, and Down past
// the newest brings it back without keeping the shown message as a copy of its own.
test("a draft Up puts aside comes back as it was, the message shown dropped", () => {
  const drafts = createDrafts(memoryStorage());
  const chat = draftKey("r1", "t1");
  drafts.set(chat, "Older draft");
  drafts.replace(chat, "Used again");
  drafts.set(chat, "Status?");
  expect(drafts.replace(chat, "Status?", true)).toBe("kept");
  drafts.set(chat, "Plan the trip");
  drafts.restoreRecoveryCopy(chat, "never");
  expect(drafts.get(chat)).toBe("Status?");
  expect(drafts.recoveryCopy(chat)).toBe("Older draft");
});

// Up and Down past the newest read and rewrote the whole list of older copies.
test("keeping a draft and bringing it back reads and writes only the draft and the newest copy", () => {
  const storage = memoryStorage();
  const chat = draftKey("r1", "t1");
  storage.items.set(`recovery-copies:${chat}`, JSON.stringify(["Old"]));
  const drafts = createDrafts(storage);
  drafts.set(chat, "Mine");
  drafts.save();
  storage.used.clear();
  drafts.replace(chat, "Latest", true);
  drafts.restoreRecoveryCopy(chat, "never");
  expect([...storage.used].sort()).toEqual([chat, `recovery-copy:${chat}`]);
  expect(drafts.get(chat)).toBe("Mine");
  expect(drafts.recoveryCopy(chat)).toBe("Old");
});

// A Restore whose copy the full storage refused stayed pending, and the next Up wrote over the
// only saved copy of the restored text.
test("an action whose copy the full storage refuses changes nothing and says so, so no copy is lost", () => {
  const storage = memoryStorage();
  const chat = draftKey("r1", "t1");
  storage.items.set(`recovery-copies:${chat}`, JSON.stringify(["Earlier"]));
  const drafts = createDrafts(storage);
  drafts.set(chat, "Mine");
  drafts.save();
  storage.full.add(`recovery-copy:${chat}`);
  expect(drafts.restoreRecoveryCopy(chat)).toBe("full");
  expect(drafts.get(chat)).toBe("Mine");
  expect(drafts.notKept(chat)).toBe(true);
  expect(drafts.replace(chat, "Latest", true)).toBe("full");
  const restarted = createDrafts(storage);
  expect(restarted.get(chat)).toBe("Mine");
  expect(restarted.recoveryCopy(chat)).toBe("Earlier");
  drafts.set(chat, "Mine, edited");
  expect(drafts.notKept(chat)).toBe(false);
});

// A refused save threw out of the effect that left a chat and out of a send.
test("a save the full storage refuses throws to no caller, and the draft waits in memory", () => {
  const storage = memoryStorage();
  const chat = draftKey("r1", "t1");
  const drafts = createDrafts(storage);
  storage.full.add(chat);
  drafts.set(chat, "A long draft");
  expect(() => drafts.save()).not.toThrow();
  expect(drafts.get(chat)).toBe("A long draft");
  storage.full.clear();
  drafts.save();
  expect(createDrafts(storage).get(chat)).toBe("A long draft");
});

// The list of copies grew with every replaced draft, and with it what each keeping read and wrote.
test("a draft keeps its 20 newest recovery copies, a 21st dropping the oldest", () => {
  const drafts = createDrafts(memoryStorage());
  const chat = draftKey("r1", "t1");
  for (let at = 0; at <= MAX_RECOVERY_COPIES; at++) {
    drafts.set(chat, `Draft ${at}`);
    drafts.replace(chat, "Latest", true);
  }
  const kept: string[] = [];
  for (let copy = drafts.recoveryCopy(chat); copy !== null; ) {
    kept.push(copy);
    drafts.dismissRecoveryCopy(chat);
    copy = drafts.recoveryCopy(chat);
  }
  expect(kept).toHaveLength(MAX_RECOVERY_COPIES);
  expect(kept[0]).toBe(`Draft ${MAX_RECOVERY_COPIES}`);
  expect(kept.at(-1)).toBe("Draft 1");
});

// Up's place, the `/` menu and a send's clearing go by the draft's revision: the same words written
// by something else must not pass for the text they knew.
test("each change to a draft gives it a revision never seen before, also for the same words", () => {
  const drafts = createDrafts(memoryStorage());
  const chat = draftKey("r1", "t1");
  const seen = [drafts.revision(chat)];
  drafts.set(chat, "Same");
  seen.push(drafts.revision(chat));
  drafts.replace(chat, "Same");
  seen.push(drafts.revision(chat));
  drafts.set(draftKey("r1", "t2"), "Other chat");
  expect(drafts.revision(chat)).toBe(seen.at(-1));
  drafts.set(chat, "Same");
  seen.push(drafts.revision(chat));
  expect(new Set(seen).size).toBe(seen.length);
});

test("if a thread cannot take every recovery copy, the draft and its copies stay together across a restart", () => {
  const storage = memoryStorage();
  const drafts = createDrafts(storage);
  drafts.set("reply", "Earlier");
  drafts.replace("reply", "Next message");
  storage.full.add("recovery-copy:thread");
  drafts.bind("reply", "thread");
  const after = createDrafts(storage);
  expect(after.get("reply")).toBe("Next message");
  expect(after.recoveryCopy("reply")).toBe("Earlier");
  expect(after.get("thread")).toBe("");
});

test("a draft moves only when saved and listed, and takes its next message and recovery copy to the confirmed thread", () => {
  const storage = memoryStorage();
  const drafts = createDrafts(storage);
  drafts.set("chat", "Keep in chat");
  drafts.replace("chat", "Move to thread");
  const entry = { id: "d1", chatId: "chat", parentRef: null };
  const draft = draftKey("r1", entry.id);
  storage.full.add("thread-drafts:r1:chat");
  expect(drafts.move("chat", "r1", entry, "Move to thread")).toBeNull();
  expect(drafts.get("chat")).toBe("Move to thread");
  expect(drafts.get(draft)).toBe("");
  storage.full.clear();
  expect(drafts.move("chat", "r1", entry, "Move to thread")).toBe(draft);
  expect(drafts.get("chat")).toBe("");
  expect(drafts.get(draft)).toBe("Move to thread");
  drafts.set(draft, "A second message");
  drafts.replace(draft, "An edit");
  drafts.bind(draft, "thread");
  const after = createDrafts(storage);
  expect(after.get("thread")).toBe("An edit");
  expect(after.recoveryCopy("thread")).toBe("A second message");
  expect(after.recoveryCopy("chat")).toBe("Keep in chat");
  expect(after.get(draft)).toBe("");
});
