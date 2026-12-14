// The window's file viewer: the one file the pop-up shows, over the whole window, and where the
// conversation around a card is, for the viewer's header. It lives in the window only.
import type { AgentFile } from "@yourterms/protocol";
import { createContext, useContext } from "react";
import type { FileRead } from "../chat/Files.tsx";
import type { Sender } from "../Message.tsx";

/**
 * A file as a message holds it: the host's record, or only its ID and name for a send the window
 * saved before it kept the whole record; the viewer reads the rest.
 */
export type SentFile = Pick<AgentFile, "id" | "name"> & Partial<AgentFile>;

/** Who shared a file and when, as the message that shows it says; `at` null when not known. */
export type Shared = { sender: Sender; at: number | null };

/**
 * Where the conversation around a card is, as the viewer's header says it: "in Anna’s chat", "in a
 * thread".
 */
export const ConversationPlace = createContext<string | null>(null);

export type Opened = {
  file: SentFile;
  read: (fileId: string) => Promise<FileRead>;
  shared: Shared;
  where: string | null;
  /** The control that opened it, which takes focus back when it closes. */
  opener: HTMLElement | null;
};

let opened: Opened | null = null;
const listeners = new Set<() => void>();

function set(next: Opened | null): void {
  opened = next;
  for (const listener of listeners) listener();
}

export const viewer = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  opened: () => opened,
  close: () => set(null),
};

/** Opens a card's file in the viewer, shared as the card's message says, where its conversation is. */
export function useOpenFile(
  read: (fileId: string) => Promise<FileRead>,
  shared: Shared,
) {
  const where = useContext(ConversationPlace);
  return (file: SentFile, opener: HTMLElement | null) =>
    set({ file, read, shared, where, opener });
}
