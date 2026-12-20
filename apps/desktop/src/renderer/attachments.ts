import {
  type AgentFile,
  MAX_ATTACHMENTS,
  MAX_FILE_BYTES,
} from "@yourterms/protocol";
import { MAX_RECOVERY_COPIES } from "./drafts.ts";
import type { MessageKey } from "./messages.ts";
import type { SentFile } from "./viewer/store.ts";

// The files added to each draft in an agent's chat, by the draft's key (drafts.ts), until its
// message is sent. They stay in the window, because a picked file cannot be saved in its storage:
// they survive switching chats and views as the draft's text does, but not a restart. Nothing
// reaches the agent host before Send, so removing a file needs no host call; `send` uploads each
// file with `file/upload` just before the turn starts, one at a time, so only one file's bytes
// are encoded and on their way at once (performance review, Astra's finding 2).

/**
 * A file added to a draft: waiting for Send, uploading, uploaded with the host's record while the
 * message waits (its next Send does not upload it again; a file put back from a message taken
 * back has only that record), or not added and why.
 */
export type Attachment = { id: string; name: string } & (
  | { state: "added"; file: File }
  | { state: "uploading"; file: File }
  | { state: "uploaded"; file?: File; uploaded: SentFile }
  | { state: "failed"; error: MessageKey }
);

const none: Attachment[] = [];

export function createAttachments(newId: () => string) {
  let all: Record<string, Attachment[]> = {};
  // Each draft's files kept with its recovery copies (drafts.ts), newest last, so keeping and
  // bringing back one touches no other; each copy's own until it is restored or dismissed. Copies
  // kept before a restart have none, files not surviving one.
  const aside: Record<string, Attachment[][]> = {};
  const sendingKeys = new Set<string>();
  const listeners = new Set<() => void>();
  // The files held for unsent messages, which a restart of the app loses: every chip not refused,
  // in a draft or a recovery copy. Each operation adjusts the count by the files it adds or drops,
  // counted where it already finds them, so it walks no list for it; each draft's and each copy's
  // own count lets a copy that goes drop its files without counting them again.
  let heldFiles = 0;
  const draftFiles: Record<string, number> = {};
  const asideFiles: Record<string, number[]> = {};

  function get(key: string): Attachment[] {
    return all[key] ?? none;
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  /**
   * Changes the draft's chips, which hold `files` more files after it (fewer when negative): a
   * number, or what the update counted as it went.
   */
  function change(
    key: string,
    update: (list: Attachment[]) => Attachment[],
    files: number | (() => number) = 0,
  ) {
    all = { ...all, [key]: update(get(key)) };
    const delta = typeof files === "number" ? files : files();
    draftFiles[key] = (draftFiles[key] ?? 0) + delta;
    heldFiles += delta;
    notify();
  }

  /** Drops the recovery copies' count `files`, as a copy goes without coming back. */
  function dropped(files: number): void {
    heldFiles -= files;
    if (files > 0) notify();
  }

  return {
    get,
    /** Whether a draft or a recovery copy holds a file, as an automatic update asks (Conversation.tsx). */
    holdFiles: () => heldFiles > 0,
    /**
     * Adds `files` to the draft. A file over the protocol's size limit, or one past the
     * message's 10 files, stays as a failed chip that says why; a file with the name of one
     * already added replaces it in the draft.
     */
    add(key: string, files: File[]): void {
      for (const file of files) {
        const { name } = file;
        let replaced = 0;
        const others = get(key).filter((chip) => {
          if (chip.name !== name) return true;
          if (chip.state !== "failed") replaced += 1;
          return false;
        });
        const refused: MessageKey | null =
          file.size > MAX_FILE_BYTES
            ? "attach.tooLarge"
            : others.filter((chip) => chip.state !== "failed").length >=
                MAX_ATTACHMENTS
              ? "attach.tooMany"
              : null;
        const id = newId();
        if (refused)
          change(key, (list) => [
            ...list,
            { id, name, state: "failed", error: refused },
          ]);
        else
          change(
            key,
            () => [...others, { id, name, state: "added", file }],
            1 - replaced,
          );
      }
    },
    /**
     * Puts files the host already keeps back into the draft, as uploaded, such as the files of a
     * message Stop gave back; one already there stays once. The caller checks they fit beside the
     * draft's.
     */
    restore(key: string, files: SentFile[]): void {
      const kept = new Set(
        get(key).flatMap((chip) =>
          chip.state === "uploaded" ? [chip.uploaded.id] : [],
        ),
      );
      const added = files
        .filter((file) => !kept.has(file.id))
        .map(
          (file): Attachment => ({
            id: newId(),
            name: file.name,
            state: "uploaded",
            uploaded: file,
          }),
        );
      if (added.length > 0)
        change(key, (list) => [...list, ...added], added.length);
    },
    /**
     * The draft's text became the newest recovery copy: its files go with it, or, without
     * `withFiles`, stay in the draft and the copy has none. Never while the draft's message is on
     * its way, so a copy holds no file still uploading.
     */
    setAside(key: string, withFiles = true): void {
      const list = aside[key] ?? [];
      const counts = asideFiles[key] ?? [];
      const moved = withFiles ? (draftFiles[key] ?? 0) : 0;
      list.push(withFiles ? get(key) : none);
      counts.push(moved);
      heldFiles += moved;
      // The oldest copy, which the drafts drop past their cap, goes with its files.
      if (list.length > MAX_RECOVERY_COPIES) {
        list.shift();
        dropped(counts.shift() ?? 0);
      }
      aside[key] = list;
      asideFiles[key] = counts;
      if (withFiles) change(key, () => none, -moved);
    },
    /**
     * The newest recovery copy came back as the draft: its files come back with it, and the
     * draft's own go with the draft when it became the newest copy in its place (`keptDraft`).
     */
    bringBack(key: string, keptDraft: boolean): void {
      const list = aside[key] ?? [];
      const counts = asideFiles[key] ?? [];
      const back = list.pop() ?? none;
      const backFiles = counts.pop() ?? 0;
      const draft = draftFiles[key] ?? 0;
      // The copy's files leave the copies for the draft; the draft's go to a copy, or go.
      heldFiles -= backFiles;
      if (keptDraft) {
        list.push(get(key));
        counts.push(draft);
        heldFiles += draft;
      }
      aside[key] = list;
      asideFiles[key] = counts;
      change(key, () => back, backFiles - draft);
    },
    /** The newest recovery copy was dismissed: its files go with it. */
    dropAside(key: string): void {
      aside[key]?.pop();
      dropped(asideFiles[key]?.pop() ?? 0);
    },
    /** Move unsent chips to an empty draft. On confirmation, the recovery copies go too. */
    move(from: string, to: string, withCopies = false): void {
      if (withCopies) {
        aside[to] = aside[from] ?? [];
        asideFiles[to] = asideFiles[from] ?? [];
        delete aside[from];
        delete asideFiles[from];
      }
      all[to] = get(from);
      draftFiles[to] = draftFiles[from] ?? 0;
      delete all[from];
      delete draftFiles[from];
      notify();
    },
    /** The draft and its recovery copies were removed, as its thread is deleted: their files go. */
    forget(key: string): void {
      delete aside[key];
      // At most `MAX_RECOVERY_COPIES` counts, whatever the copies hold.
      for (const files of asideFiles[key] ?? []) heldFiles -= files;
      delete asideFiles[key];
      change(key, () => none, -(draftFiles[key] ?? 0));
    },
    remove(key: string, id: string): void {
      let files = 0;
      change(
        key,
        (list) =>
          list.filter((each) => {
            if (each.id !== id) return true;
            if (each.state !== "failed") files -= 1;
            return false;
          }),
        () => files,
      );
    },
    /** Whether the draft's message is on its way: its files uploading, until `send` resolves. */
    sending(key: string): boolean {
      return sendingKeys.has(key);
    },
    /**
     * Sends the draft's message with its files. `uploadFile` uploads one (`file/upload`) and
     * resolves the host's record of it or the catalogue key of why not, or rejects when the file
     * cannot be read; the files upload one after another, each kept with its record once uploaded.
     * Once every one is, `start` sends the message with the files still in the draft and says
     * whether it left; only then do their chips go. When an upload fails, nothing is sent: its chip says
     * why, and the others wait, uploaded, for the next Send. Resolves whether the message left.
     */
    async send(
      key: string,
      uploadFile: (file: File) => Promise<AgentFile | { error: MessageKey }>,
      start: (files: SentFile[]) => boolean,
    ): Promise<boolean> {
      sendingKeys.add(key);
      change(key, (list) =>
        list.map((chip) =>
          chip.state === "added" ? { ...chip, state: "uploading" } : chip,
        ),
      );
      let failed = false;
      for (const { id } of get(key)) {
        // A chip removed while the files before it uploaded is not sent.
        const chip = get(key).find((other) => other.id === id);
        if (chip?.state !== "uploading") continue;
        const result = await uploadFile(chip.file).catch(
          (): { error: MessageKey } => ({ error: "attach.unreadable" }),
        );
        if ("error" in result) failed = true;
        // A failed upload's chip keeps no file; an uploaded one waits, held, for the message.
        let lost = 0;
        change(
          key,
          (list) =>
            list.map((other): Attachment => {
              if (other.id !== id || other.state !== "uploading") return other;
              if (!("error" in result))
                return { ...other, state: "uploaded", uploaded: result };
              lost = 1;
              return { id, name: other.name, state: "failed", ...result };
            }),
          () => -lost,
        );
      }
      const uploaded = get(key).flatMap((chip) =>
        chip.state === "uploaded" ? [chip.uploaded] : [],
      );
      const left = !failed && start(uploaded);
      sendingKeys.delete(key);
      if (left) {
        // The message took its uploaded files to the host.
        let sent = 0;
        change(
          key,
          (list) =>
            list.filter((chip) => {
              if (chip.state !== "uploaded") return true;
              sent += 1;
              return false;
            }),
          () => -sent,
        );
      }
      return left;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
