// The window's file viewer: the one file the pop-up shows, over the whole window, and where the
// conversation around a card is, for the viewer's header. It lives in the window only.
import type { Agent, AgentFile, ClientResult } from "@yourterms/protocol";
import { createContext, useContext } from "react";
import type { FileRead } from "../chat/Files.tsx";
import type { Sender } from "../Message.tsx";
import type { MessageKey } from "../messages.ts";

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

export type ViewerRead =
  | (FileRead & { truncated?: boolean })
  | { empty: MessageKey };

export type Opened = {
  name: string;
  /** Only a file sent in a message has an ID for sharing. */
  sent?: SentFile;
  read: () => Promise<ViewerRead>;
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
  openKnowledge(
    agent: Agent,
    skill: string | undefined,
    opener: HTMLElement,
    read: () => Promise<ClientResult<"memory/read"> | MessageKey>,
  ) {
    const name = skill ? "SKILL.md" : "MEMORY.md";
    set({
      name,
      shared: {
        sender: { name: agent.name, color: agent.color, kind: "agent" },
        at: null,
      },
      where: skill ?? null,
      opener,
      read: async () => {
        const result = await read();
        if (result === "skills.gone") return { empty: result };
        if (typeof result === "string") return { error: result };
        if (!skill && !result.truncated && !result.text.trim())
          return { empty: "memory.empty" };
        const bytes = new TextEncoder().encode(result.text);
        return {
          file: { name, mediaType: "text/markdown", size: bytes.length },
          bytes,
          truncated: result.truncated,
        };
      },
    });
  },
  close: () => set(null),
};

/** Opens a card's file in the viewer, shared as the card's message says, where its conversation is. */
export function useOpenFile(
  read: (fileId: string) => Promise<FileRead>,
  shared: Shared,
) {
  const where = useContext(ConversationPlace);
  return (file: SentFile, opener: HTMLElement | null) =>
    set({
      name: file.name,
      sent: file,
      read: () => read(file.id),
      shared,
      where,
      opener,
    });
}
