// The agent's skills: folders `/home/box/skills/<name>/` in its computer, each with a SKILL.md in
// the Agent Skills format, named by the `name` in its front matter, which is also the folder's
// name. A new chat's prefix lists them; the agent reads one in full when it needs it.
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { MAX_FILE_BYTES, type Skill, skill } from "@yourterms/protocol";
import * as z from "zod";
import type { Computer } from "./computer-types.ts";
import type { ConfiguredModel } from "./counting.ts";
import { fromHome, HOME, inHome, readIfAny } from "./home.ts";
import { outsideContent } from "./prompt.ts";
import type { ComputerCall, HostTool } from "./tools.ts";
import { isZip, unzip, type ZipEntry, ZipError } from "./unzip.ts";

const SKILLS_FOLDER = `${HOME}/skills`;
const folderOf = (name: string) => `${SKILLS_FOLDER}/${name}`;
/** A skill's SKILL.md in the agent's computer. */
export const skillFile = (name: string) => `${folderOf(name)}/SKILL.md`;

/**
 * The skill whose SKILL.md `path` is, for a `read_file` call, which the app then shows as "Used the
 * skill ⟨name⟩"; undefined for any other path. A relative path starts at /workspace, as
 * read_file reads it.
 */
export function skillRead(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const file = posix.resolve("/workspace", path);
  const name = posix.basename(posix.dirname(file));
  return file === skillFile(name) && skill.shape.name.safeParse(name).success
    ? name
    : undefined;
}

/** A skill the member added that cannot be one; its message is safe to show. */
export class InvalidSkill extends Error {}

/** The name and description in a SKILL.md's front matter, or null without valid ones. */
function frontMatter(text: string): Skill | null {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (block === undefined) return null;
  const lines = block.split(/\r?\n/);
  const field = (key: string) => {
    const index = lines.findIndex((line) => line.startsWith(`${key}:`));
    const line = lines[index];
    return line === undefined
      ? undefined
      : fieldValue(line.slice(key.length + 1).trim(), lines.slice(index + 1));
  };
  return (
    skill.safeParse({ name: field("name"), description: field("description") })
      .data ?? null
  );
}

/**
 * A field's value: a block of the indented lines after it, folded (>) or kept as lines (|), a
 * quoted string, or plain text.
 */
function fieldValue(value: string, after: string[]): string {
  if (/^[>|][-+]?$/.test(value)) {
    const end = after.findIndex((line) => /^\S/.test(line));
    const parts = after.slice(0, end === -1 ? undefined : end);
    const joint = value.startsWith(">") ? " " : "\n";
    return parts
      .map((line) => line.trim())
      .join(joint)
      .trim();
  }
  if (/^".*"$/.test(value)) {
    const parsed = safeJson(value);
    return typeof parsed === "string" ? parsed : value.slice(1, -1);
  }
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The most of a SKILL.md read for its front matter; a longer front matter is no skill's. */
const HEADER_BYTES = 16 * 1024;
/** The skill a SKILL.md names in its first `HEADER_BYTES`, as listing reads it, or null. */
function headerOf(data: Uint8Array): Skill | null {
  return frontMatter(new TextDecoder().decode(data.subarray(0, HEADER_BYTES)));
}

/** How many SKILL.md headers are read at once. */
const HEADER_BATCH = 8;
/**
 * Folder names listed per command: 10,000 of at most 65 characters each fit in the start of a
 * command's output that `exec` keeps (OUTPUT_KEPT in output.ts), so none is lost in a cut.
 */
const NAMES_PAGE = 10_000;

/** The agent's skills, sorted by name: each folder whose SKILL.md names it and describes it. */
export async function listSkills(computer: Computer): Promise<Skill[]> {
  const names = await skillFolders(computer);
  const found: (Skill | null)[] = [];
  for (let at = 0; at < names.length; at += HEADER_BATCH) {
    const batch = names.slice(at, at + HEADER_BATCH).map(async (name) => {
      // A SKILL.md that cannot be read is no skill.
      const header = await computer
        .readPart(skillFile(name), HEADER_BYTES)
        .catch(() => null);
      const parsed = header && headerOf(header.data);
      return parsed?.name === name ? parsed : null;
    });
    found.push(...(await Promise.all(batch)));
  }
  return found
    .filter((entry) => entry !== null)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The most files of all skills `skillFilesBlock` lists. */
const FILES_LISTED = 2000;

/**
 * The files in each skill's folder besides its SKILL.md, for a background review that may have to
 * remove from them what the member asked to forget, as outside content; empty when there are none.
 */
export async function skillFilesBlock(computer: Computer): Promise<string> {
  const ran = await inHome(
    computer,
    `test ! -d skills || (cd skills && find . -mindepth 2 -type f ! -path './*/SKILL.md' ! -path './.*' | sed 's|^\\./||' | sort | head -n ${FILES_LISTED})`,
  );
  const files = ran.stdout.split("\n").filter(Boolean);
  if (files.length === 0) return "";
  return `Files of your skills besides their SKILL.md, each a path in ${SKILLS_FOLDER}:\n${outsideContent("skill files", files.join("\n"))}`;
}

/** The names in the skills folder that a skill can have, a page at a time. */
async function skillFolders(computer: Computer): Promise<string[]> {
  const names: string[] = [];
  for (;;) {
    const ran = await inHome(
      computer,
      `test ! -d skills || ls -1 skills | grep -xE '[a-z0-9-]{1,64}' | tail -n +${names.length + 1} | head -n ${NAMES_PAGE}`,
    );
    const page = ran.stdout.split("\n").filter(Boolean);
    names.push(...page);
    if (page.length < NAMES_PAGE)
      return names.filter((name) => skill.shape.name.safeParse(name).success);
  }
}

/**
 * How many characters a chat's skills list may take: 1% of the model's window, as in Claude Code,
 * at the model's chat ratio, as the runner counts system text.
 */
export function skillsRoom(model: ConfiguredModel): number {
  return Math.floor(model.contextWindow * 0.01 * model.ratios.chat);
}

/**
 * The skills as a new chat's prefix and a review's instruction list them, as outside content, in
 * order. Within `room` characters, counted on the block as the model receives it (escaped, framed
 * and with its note), the list keeps the most skills that fit and a note after it says how many it
 * leaves out. Each description is at most 1,024 characters, the Agent Skills limit `skill` holds a
 * SKILL.md to, so within Claude Code's 1,536 per entry.
 */
export function skillsBlock(skills: Skill[], room = Infinity): string {
  const lines = skills.map(
    (entry) =>
      `- ${entry.name}: ${entry.description.replace(/\s+/g, " ")} (${skillFile(entry.name)})`,
  );
  const block = (shown: number) => {
    const list = `Current skills:\n${outsideContent("skills", lines.slice(0, shown).join("\n"))}`;
    return shown === lines.length
      ? list
      : `${list}\nThis list leaves out ${lines.length - shown} of the ${lines.length} skills to stay short; each skill is a folder in ${SKILLS_FOLDER} with its SKILL.md.`;
  };
  const whole = block(lines.length);
  if (whole.length <= room) return whole;
  let shown = 0;
  while (shown + 1 < lines.length && block(shown + 1).length <= room) shown++;
  return block(shown);
}

/**
 * Adds a skill from a SKILL.md or a zip, replacing the skill of the same name, for the member's
 * `skill/add` and the agent's `install_skill` alike; returns it, and whether it replaced one. The
 * files go into a hidden folder first, which then takes the skill's place, so a failed copy leaves
 * the old skill.
 */
export async function addSkill(
  computer: Computer,
  data: Uint8Array,
): Promise<{ skill: Skill; replaced: boolean }> {
  if (data.length > MAX_FILE_BYTES)
    throw new InvalidSkill("The file is larger than 10 MB.");
  const files = isZip(data) ? zipFiles(data) : [{ name: "SKILL.md", data }];
  const main = files.find((file) => file.name === "SKILL.md");
  // Checked as listing reads it, so a skill that is added is listed.
  const added = main && headerOf(main.data);
  if (!added)
    throw new InvalidSkill(
      "There is no SKILL.md with a valid name and description in a front matter of at most 16 KB.",
    );
  const staging = `${SKILLS_FOLDER}/.adding-${randomUUID()}`;
  for (const file of files)
    await computer.writeFile(`${staging}/${file.name}`, file.data);
  const replaced =
    (await readIfAny(computer, skillFile(added.name), 0)) !== null;
  const folder = fromHome(folderOf(added.name));
  await inHome(
    computer,
    `rm -rf -- ${folder} && mv -- ${fromHome(staging)} ${folder}`,
  );
  return { skill: added, replaced };
}

/** The agent installs a skill from a file in its computer, as the member's `skill/add` adds one. */
export const installSkillTool: HostTool<ComputerCall> = {
  description:
    "Install a skill from a SKILL.md or a zip of its folder in your computer, such as one the user sent you, with all its files. It replaces your skill of the same name.",
  longDescription: `The skill goes into ${SKILLS_FOLDER}/<name>, the name its SKILL.md's front matter gives, which also needs a description; a zip's files must stay inside the skill's folder.`,
  inputSchema: z.object({
    path: z.string().min(1).describe("The file's path in your computer."),
  }),
  title: (input) =>
    `Install the skill in ${posix.basename((input as { path: string }).path)}`,
  // The file's name as the path resolves, as installing opens it: `bundle.zip/.` is bundle.zip.
  target: (input) =>
    posix.basename(
      posix.resolve("/workspace", (input as { path: string }).path),
    ),
  run: async (input, call) => {
    const computer = await call.computer();
    const file = posix.resolve("/workspace", (input as { path: string }).path);
    // One byte past the limit is enough for addSkill to refuse a larger file.
    const { data } = await computer.readPart(file, MAX_FILE_BYTES + 1);
    const { skill: installed, replaced } = await addSkill(computer, data);
    const note = `Installed the skill ${installed.name} in ${folderOf(installed.name)}.`;
    return {
      forModel: "",
      note,
      output: note,
      result: replaced ? "Skill updated" : "Skill created",
      error: null,
      changes: [
        {
          type: "skillChanged",
          name: installed.name,
          change: replaced ? "updated" : "created",
        },
      ],
    };
  },
};

/**
 * A zip's files by their path in the skill's folder: SKILL.md is at the root or in one top folder,
 * which is left out. The `__MACOSX` folder that macOS adds to a zip is skipped.
 */
function zipFiles(zip: Uint8Array): ZipEntry[] {
  let entries: ZipEntry[];
  try {
    entries = unzip(zip).filter((entry) => !entry.name.startsWith("__MACOSX/"));
  } catch (error) {
    if (error instanceof ZipError) throw new InvalidSkill(error.message);
    throw error;
  }
  const folder = `${entries[0]?.name.split("/")[0]}/`;
  const top =
    entries.some((entry) => entry.name === "SKILL.md") ||
    !entries.some((entry) => entry.name === `${folder}SKILL.md`)
      ? ""
      : folder;
  return entries.map((entry) => {
    const name = posix.normalize(entry.name.slice(top.length));
    if (
      !entry.name.startsWith(top) ||
      posix.isAbsolute(name) ||
      name === "." ||
      name === ".." ||
      name.startsWith("../")
    )
      throw new InvalidSkill(
        "A file in the zip would land outside the skill's folder.",
      );
    return { name, data: entry.data };
  });
}

/** Deletes the skill's folder; false when there is none. */
export async function removeSkill(
  computer: Computer,
  name: string,
): Promise<boolean> {
  const folder = fromHome(folderOf(name));
  const found = await inHome(computer, `test -d ${folder}`, [1]);
  if (found.exitCode === 1) return false;
  await inHome(computer, `rm -rf -- ${folder}`);
  return true;
}

export const skillTool: HostTool<ComputerCall> = {
  description: `Create or update one of your skills: its name, a one-line description of what it does and when to use it, and the method. The tool writes ${SKILLS_FOLDER}/<name>/SKILL.md, and with \`files\` rewrites other text files in the skill's folder, such as a reference its method points to; to improve a skill, read it first.`,
  longDescription:
    "A file of the skill that `files` does not name stays as it is.",
  inputSchema: z.object({
    name: skill.shape.name.describe(
      "The skill's name: lowercase letters, digits and hyphens.",
    ),
    description: skill.shape.description.describe(
      "What the skill does and when to use it, in one line.",
    ),
    method: z.string().min(1).describe("The skill's body: the method."),
    files: z
      .array(
        z.object({
          path: z
            .string()
            .min(1)
            .describe(
              "The file's path inside the skill's folder, such as reference.md.",
            ),
          content: z.string().describe("The file's whole new text."),
        }),
      )
      .optional()
      .describe("Other text files of the skill to write, each replaced whole."),
    not_cleared: z
      .boolean()
      .optional()
      .describe(
        "Set when something the user asked you to forget stays in a file of this skill you cannot rewrite, such as a PDF; the user is told.",
      ),
  }),
  title: (input) => `Save the skill ${(input as Skill).name}`,
  target: (input) => (input as Skill).name,
  run: async (input, call) => {
    const {
      name,
      description,
      method,
      files = [],
      not_cleared = false,
    } = input as Skill & {
      method: string;
      files?: { path: string; content: string }[];
      not_cleared?: boolean;
    };
    const others = files.map(({ path, content }) => ({
      path: posix.normalize(path),
      content,
    }));
    const outside = others.find(
      ({ path }) =>
        posix.isAbsolute(path) ||
        path === ".." ||
        path.startsWith("../") ||
        path === "SKILL.md",
    );
    if (outside !== undefined)
      throw new Error(
        `${outside.path} is not another file inside the skill's folder; SKILL.md comes from the method.`,
      );
    const computer = await call.computer();
    const file = skillFile(name);
    // Reads none of the file; a review's own earlier save counts (review.ts).
    const exists = (await readIfAny(computer, file, 0)) !== null;
    const change = exists ? "updated" : "created";
    const text = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${method.trim()}\n`;
    await computer.writeFile(file, new TextEncoder().encode(text));
    for (const other of others)
      await computer.writeFile(
        `${SKILLS_FOLDER}/${name}/${other.path}`,
        new TextEncoder().encode(other.content),
      );
    const forModel = `Saved ${[file, ...others.map(({ path }) => `${SKILLS_FOLDER}/${name}/${path}`)].join(", ")}.`;
    return {
      forModel,
      output: forModel,
      result: change === "created" ? "Skill created" : "Skill updated",
      error: null,
      changes: [
        { type: "skillChanged", name, change },
        ...(not_cleared ? [{ type: "skillNotCleared" as const, name }] : []),
      ],
    };
  },
};
