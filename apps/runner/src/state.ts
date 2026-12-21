// What a checkpoint restates of a chat after a summary: the chat's live items, a short line each
// with its ID, the text of the skills the agent read, and paths of files read or written.
// Skills come back in full up to their cap (5,000 tokens each, 25,000 in all, the oldest left out),
// because skills forgotten after a summary are a known Claude Code failure; documents are only named, because reading them again spends the room the summary freed; a card is
// one line, because whole exchanges would pin old rounds, and the agent reads it in full by its ID.
// The items' statuses are the store's (`Store.liveInChat`); the skills and documents are kept by
// the runner for the checkpoint alone (`Store.used`), changed by the file calls that use them.
import { posix } from "node:path";
import {
  type LiveItem,
  type RequestItem,
  type TaskItem,
  unhandled,
} from "@yourterms/protocol";
import { HOME } from "./home.ts";
import { inertTags, outsideContent } from "./prompt.ts";
import { skillFile } from "./skills.ts";

/** The skills the agent read, and the documents it read or wrote, the least recent first. */
export type Used = { skills: string[]; documents: string[] };

/** The skills folder in the agent's computer, and a skill's file in it. */
const SKILL_FILE =
  /^\/home\/box\/skills\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/;
/** The most skills, and the most documents, a chat keeps: the most recent ones. */
const MAX_USED = 10;
/** The longest path kept, as a tool's input allows. */
const MAX_PATH = 4096;
/** How much of one skill, and of all, a checkpoint puts back, in tokens (after Claude Code). */
const SKILL_TOKENS = 5_000;
const SKILLS_TOKENS = 25_000;

/** The runner puts the skill lines together, after the summary. Summary text cannot
 * forge its closing tag and an excerpt cannot forge the end of its wrapper. */
const CHECKPOINT_SKILLS =
  /\n- The skill [a-z0-9-]+ \(\/home\/box\/skills\/[^\n]+(?:\n<outside_content source="skill">[\s\S]*?<\/outside_content>)?/g;

export function checkpointSkillRange(checkpoint: string) {
  const end = checkpoint.indexOf("</compacted-summary>");
  if (end === -1) return;
  const lines = [...checkpoint.slice(end).matchAll(CHECKPOINT_SKILLS)];
  const first = lines[0];
  const last = lines.at(-1);
  if (first && last)
    return { from: end + first.index, to: end + last.index + last[0].length };
}

/** Strip the runner's stored skill lines, including pre-existing checkpoints. */
export function withoutCheckpointSkills(checkpoint: string): string {
  const end = checkpoint.indexOf("</compacted-summary>");
  if (end === -1) return checkpoint;
  return (
    checkpoint.slice(0, end) +
    checkpoint
      .slice(end)
      .replace(CHECKPOINT_SKILLS, "")
      .replace(
        /\n\nWhat was live in this chat when this checkpoint was written:(?=\n\n|$)/,
        "",
      )
  );
}

/**
 * What a file tool call that succeeded used, added as the most recent: the skill whose `SKILL.md`
 * it read, or the document it read or wrote; `used` itself when that changes nothing. The agent's
 * memory and skills folders and the runner's saved outputs are not documents.
 */
export function withUse(
  used: Used,
  tool: string,
  input: Record<string, unknown>,
): Used {
  if (typeof input.path !== "string") return used;
  const path = posix.resolve("/workspace", input.path);
  const skill = SKILL_FILE.exec(path)?.[1];
  if (skill !== undefined)
    return tool === "read_file"
      ? changed(used, { ...used, skills: mostRecent(used.skills, skill) })
      : used;
  if (
    path.length > MAX_PATH ||
    path.startsWith(`${HOME}/`) ||
    path.startsWith("/workspace/outputs/")
  )
    return used;
  return changed(used, {
    ...used,
    documents: mostRecent(used.documents, path),
  });
}

function mostRecent(list: string[], entry: string): string[] {
  return [...list.filter((each) => each !== entry), entry].slice(-MAX_USED);
}

function changed(before: Used, after: Used): Used {
  return JSON.stringify(after) === JSON.stringify(before) ? before : after;
}

/** What rendering a checkpoint's block needs from the agent's computer. */
export type CheckpointSources = {
  /** Read enough to tell whether the current skill fits, or null if unavailable. */
  skill: (name: string, characters: number) => Promise<string | null>;
  /** The chat ratio of the model that reads it, to cut a skill's text by tokens. */
  ratio: number;
};

/**
 * A checkpoint's block on what was live when it was written: each live item as a short line with
 * its ID, each card the member settled and each background task that ended whose message has not
 * reached the agent yet (`undelivered`), each skill used whole (at most 5,000 tokens each and 25,000 in all, the oldest left out
 * first) and each document named, not read again. Empty when there is none of them.
 */
export async function stateForCheckpoint(
  live: LiveItem[],
  undelivered: (RequestItem | TaskItem)[],
  used: Used,
  sources: CheckpointSources,
): Promise<string> {
  const skillTexts = await skillExcerpts(used.skills, sources);
  const cards = [...live, ...undelivered].some(
    (item) => item.type === "request",
  );
  const lines = [
    ...live.flatMap(liveLine),
    ...undelivered.map(
      (item) =>
        `- ${item.type === "request" ? cardLine(item, false) : taskLine(item, false)}`,
    ),
    ...(cards
      ? ["read_chat_item reads each of these cards whole by its ID."]
      : []),
    ...used.skills.map((name) => skillLine(name, skillTexts.get(name))),
    // A path holds whatever a file was named, so the paths come as outside content.
    ...(used.documents.length === 0
      ? []
      : [
          `- Files read or written in this chat, including references. Contents may have changed. One JSON path per line.\n${documentBlock(used.documents)}`,
        ]),
  ];
  return lines.length === 0
    ? ""
    : `What was live in this chat when this checkpoint was written:\n${lines.join("\n")}`;
}

/**
 * A live item's line in a checkpoint: what it is, with the ID `read_chat_item` reads it by; none
 * for a follow-up, which the agent reads only once it joins a turn.
 */
function liveLine(item: LiveItem): string[] {
  switch (item.type) {
    case "request":
      return [`- ${cardLine(item, true)}`];
    case "task":
      return [`- ${taskLine(item, true)}`];
    case "followUp":
      return [];
    default:
      return unhandled(item);
  }
}

/** The characters of an item's subject a checkpoint gives: its first line, cut past this. */
const SUBJECT_CHARACTERS = 100;

/**
 * A text's subject: its first line, at most `SUBJECT_CHARACTERS`, cut with "…", as data on the
 * item's own line: a JSON string, its runner tags made inert, so it ends where the quote does.
 */
function subject(text: string): string {
  const [first = ""] = text.trim().split("\n");
  const cut =
    first.length > SUBJECT_CHARACTERS
      ? `${first.slice(0, SUBJECT_CHARACTERS)}…`
      : first;
  return JSON.stringify(inertTags(cut));
}

/**
 * A background task's line: a running one's, with when it started, or for one whose notice has
 * not reached the agent its recorded status, with an unconfirmed stop, and that the notice is
 * pending; then a command's subject, the agent's own words,
 * as data, while a server call's title is the runner's.
 */
function taskLine(
  { id, kind, title, log, startedAt, status, unconfirmedStop }: TaskItem,
  running: boolean,
): string {
  const named = kind === "command" ? "" : ` ${JSON.stringify(title)},`;
  const output = log === null ? "" : `, its output in ${log}`;
  const line = `Background task ${id},${named} started ${new Date(startedAt).toISOString()}${output}: ${running ? "still running, with a notice when it ends" : `${status}${unconfirmedStop ? ", its stop not confirmed, so it may still be running" : ""}, and its notice is pending`}.`;
  return kind === "command"
    ? `${line} Your description of it, as data: ${subject(title)}`
    : line;
}

/**
 * A card's line: an open one's, that the agent waits for the answer, or one the member settled
 * whose message has not reached the agent, that it is pending; then the question's subject, as
 * data, which `read_chat_item` gives whole, as the block says once for all cards.
 */
function cardLine({ id, request }: RequestItem, open: boolean): string {
  switch (request.kind) {
    case "question":
      return `${
        open
          ? `Open question ${id}: you are waiting for the user's answer, which comes as a message naming this question`
          : `Question ${id}, which the user answered or closed: what they did is pending, as a message naming this question`
      }. Its subject, as data: ${subject(request.question)}`;
    case "questions":
      return `${
        open
          ? `Open questions ${id}: you are waiting for the user's answers, which come as one message naming this card`
          : `Questions ${id}, which the user answered or closed: what they did is pending, as one message naming this card`
      }. Their subjects, as data: ${request.questions.map(({ question }) => subject(question)).join(", ")}`;
    case "connect":
      return open
        ? `Open proposal ${id}: you proposed connecting the MCP server "${request.server.name}" and are waiting for the user to add it, which comes as a message naming this proposal.`
        : `Proposal ${id} to connect the MCP server "${request.server.name}", which the user settled: what they did is pending, as a message naming this proposal.`;
    default:
      return unhandled(request);
  }
}

/**
 * The text of each skill used that a checkpoint puts back, newest first so the oldest are the ones
 * left out: at most 5,000 tokens each and 25,000 in all.
 */
async function skillExcerpts(
  skills: string[],
  sources: CheckpointSources,
): Promise<Map<string, { text: string; cut: boolean }>> {
  let left = SKILLS_TOKENS * sources.ratio;
  const excerpts = new Map<string, { text: string; cut: boolean }>();
  for (const name of [...skills].reverse()) {
    const limit = Math.floor(Math.min(SKILL_TOKENS * sources.ratio, left));
    if (limit === 0) break;
    const file = await sources.skill(name, limit);
    if (!file) continue;
    const text = file.slice(0, limit).toWellFormed();
    left -= text.length;
    excerpts.set(name, { text, cut: text.length < file.length });
  }
  return excerpts;
}

/** A skill's line in a checkpoint: an excerpt says so, so the rest is read from the file. */
function skillLine(
  name: string,
  kept: { text: string; cut: boolean } | undefined,
): string {
  const path = skillFile(name);
  const used = `- The skill ${name} (${path}), which you used in this chat`;
  if (kept === undefined) return `${used}.`;
  return kept.cut
    ? `${used}, its first ${kept.text.length} characters as its file reads now (the rest is in the file):\n${outsideContent("skill", kept.text)}`
    : `${used}, as its file reads now:\n${outsideContent("skill", kept.text)}`;
}

/**
 * Document paths as the model gets them: outside content, because a path holds whatever a file was
 * named, each one a JSON string on its own line, so a newline in a name cannot split one path into
 * two and each is read back exactly.
 */
function documentBlock(paths: string[]): string {
  return outsideContent(
    "documents",
    paths.map((path) => JSON.stringify(path)).join("\n"),
  );
}
