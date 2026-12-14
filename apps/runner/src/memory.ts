// The agent's memory: one MEMORY.md of at most 4,000 characters (Hermes's combined memory size,
// with room for pointers) in its computer, put in the prefix of each new chat, with detail files
// beside it that its lines point to, as Claude Code splits an index from its files. The runner
// reaches memory only through this module's exports (the prefix's block, the `memory` tool, and
// reading and writing the file for the app), so another memory mechanism can replace it later.
import { MAX_MEMORY_LENGTH } from "@yourterms/protocol";
import * as z from "zod";
import type { Computer } from "./computer-types.ts";
import { HOME, oneAtATime, readIfAny } from "./home.ts";
import { outsideContent } from "./prompt.ts";
import type { ComputerCall, HostTool, ToolOutcome } from "./tools.ts";

const MEMORY_FOLDER = `${HOME}/memory`;
export const MEMORY_FILE = `${MEMORY_FOLDER}/MEMORY.md`;

/** The agent's MEMORY.md, "" when there is none. */
export async function readMemory(computer: Computer): Promise<string> {
  const data = await readIfAny(computer, MEMORY_FILE);
  return data === null ? "" : new TextDecoder().decode(data);
}

export async function writeMemory(
  computer: Computer,
  text: string,
): Promise<void> {
  await computer.writeFiles(
    new Map([[MEMORY_FILE, new TextEncoder().encode(text)]]),
  );
}

const size = (text: string) =>
  `${text.length.toLocaleString("en-US")} of ${MAX_MEMORY_LENGTH.toLocaleString("en-US")} characters`;

/**
 * Memory as a new chat's prefix and a review's instruction show it: MEMORY.md as outside content,
 * because the user and the agent edit it, of which a file the agent made longer with its other
 * tools shows only the first 4,000 characters.
 */
export async function memoryBlock(computer: Computer): Promise<string> {
  // A JavaScript character takes at most 3 bytes of UTF-8; streaming drops one cut at the end.
  const data = await readIfAny(computer, MEMORY_FILE, 3 * MAX_MEMORY_LENGTH);
  const text = new TextDecoder()
    .decode(data ?? new Uint8Array(), { stream: true })
    .slice(0, MAX_MEMORY_LENGTH);
  return `Current memory:\n${outsideContent("memory", text.trim())}`;
}

const operation = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    line: z.string().min(1).describe("The line to add."),
  }),
  z.object({
    op: z.literal("replace"),
    old_text: z
      .string()
      .min(1)
      .describe("Text inside one line of MEMORY.md, exactly as it is there."),
    new_text: z.string().describe("The text to put in its place."),
  }),
  z.object({
    op: z.literal("remove"),
    text: z
      .string()
      .min(1)
      .describe("Text of the one line to remove, exactly as it is there."),
  }),
  z.object({
    op: z.literal("write_file"),
    name: z
      .string()
      .max(255)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, {
        message:
          "Use letters, digits, dots, hyphens and underscores, starting with a letter or digit.",
      })
      .refine((name) => name !== "MEMORY.md", {
        message:
          "MEMORY.md is changed with add, replace and remove, never written whole.",
      })
      .describe(`A file name in ${MEMORY_FOLDER}, such as clients.md.`),
    content: z.string().describe("The file's whole new text."),
  }),
]);

type Operation = z.infer<typeof operation>;

/** MEMORY.md's text after the operations, or why they cannot all apply. */
function applied(
  text: string,
  operations: Operation[],
): { text: string } | { error: string } {
  let lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const op of operations) {
    const next = appliedOne(lines, op);
    if (typeof next === "string") return { error: next };
    lines = next;
  }
  return { text: lines.length === 0 ? "" : `${lines.join("\n")}\n` };
}

/** The lines after one operation, or why it cannot apply. A detail file changes no line. */
function appliedOne(lines: string[], op: Operation): string[] | string {
  switch (op.op) {
    case "add": {
      const line = op.line.trim();
      return lines.includes(line) ? lines : [...lines, line];
    }
    case "replace": {
      const count = lines.reduce(
        (sum, line) => sum + line.split(op.old_text).length - 1,
        0,
      );
      if (count !== 1)
        return `${quoted(op.old_text)} ${times(count)} in MEMORY.md.`;
      return lines.map((line) => line.split(op.old_text).join(op.new_text));
    }
    case "remove": {
      const count = lines.filter((line) => line.includes(op.text)).length;
      if (count !== 1)
        return `${quoted(op.text)} is in ${count} lines of MEMORY.md, not one.`;
      return lines.filter((line) => !line.includes(op.text));
    }
    case "write_file":
      return lines;
  }
}

const quoted = (text: string) =>
  `“${text.length > 80 ? `${text.slice(0, 79)}…` : text}”`;
const times = (count: number) =>
  count === 0 ? "is not" : `appears ${count} times`;

const refused = (error: string, forModel = error): ToolOutcome => ({
  forModel,
  output: error,
  result: null,
  error,
});

export const memoryTool: HostTool<ComputerCall> = {
  description: `Change your memory, shown at the start of every chat: add, replace or remove lines in ${MEMORY_FILE}, or write a detail file next to it and point to it with a line holding its full path.`,
  longDescription: `The operations apply together or not at all. \`replace\` needs its \`old_text\` to appear exactly once in all of MEMORY.md; \`remove\` needs its \`text\` to be in exactly one line, which goes whole. MEMORY.md holds at most ${MAX_MEMORY_LENGTH.toLocaleString("en-US")} characters. A detail file is not shown at the start of a chat.`,
  inputSchema: z.object({ operations: z.array(operation).min(1) }),
  title: () => "Update memory",
  // Read, changed and saved with no other save of the agent's between, so a change the chat and a
  // thread make at once both stay.
  run: (input, call) => oneAtATime(call.agentId, () => change(input, call)),
};

async function change(
  input: unknown,
  call: ComputerCall,
): Promise<ToolOutcome> {
  const { operations } = input as { operations: Operation[] };
  const computer = await call.computer();
  const before = await readMemory(computer);
  const after = applied(before, operations);
  if ("error" in after) return refused(`Not saved: ${after.error}`);
  const over = after.text.length - MAX_MEMORY_LENGTH;
  if (over > 0) {
    return refused(
      `Not saved: memory would be ${over} characters over its limit.`,
      // Whether to try again is the caller's: the review's text says a refusal ends it.
      `Not saved: MEMORY.md would have ${size(after.text)}, so ${over} characters would have to be freed. MEMORY.md now:\n${before}`,
    );
  }
  const files = new Map<string, Uint8Array>();
  const said: string[] = [];
  for (const op of operations) {
    if (op.op !== "write_file") continue;
    const file = `${MEMORY_FOLDER}/${op.name}`;
    files.set(file, new TextEncoder().encode(op.content));
    said.push(`Wrote ${file}.`);
  }
  if (after.text !== before) {
    files.set(MEMORY_FILE, new TextEncoder().encode(after.text));
    said.push(`Saved MEMORY.md, now ${size(after.text)}.`);
  }
  await computer.writeFiles(files);
  const changed = said.length > 0;
  const forModel = changed
    ? said.join("\n")
    : "Already saved; nothing changed.";
  return {
    forModel,
    output: forModel,
    result: changed ? "Memory updated" : "No change",
    error: null,
    ...(changed && { changes: [{ type: "memoryChanged" as const }] }),
  };
}
