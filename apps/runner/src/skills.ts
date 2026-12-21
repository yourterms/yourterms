// The agent's skills: folders `/home/box/skills/<name>/` in its computer, each with a SKILL.md in
// the Agent Skills format, named by the `name` in its front matter, which is also the folder's
// name. A new chat's prefix lists them; the agent reads one in full when it needs it.
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { MAX_FILE_BYTES, type Skill, skill } from "@yourterms/protocol";
import * as z from "zod";
import type { Computer } from "./computer-types.ts";
import { fromHome, HOME, inHome, oneAtATime, readIfAny } from "./home.ts";
import { outsideContent } from "./prompt.ts";
import type { ComputerCall, HostTool } from "./tools.ts";
import { isZip, unzip, type ZipEntry } from "./unzip.ts";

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

/** The name and description in a SKILL.md's front matter, or null without valid ones. */
function frontMatter(text: string) {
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
  const parsed = skill.safeParse({
    name: field("name"),
    description: field("description"),
  }).data;
  if (!parsed) return null;
  // A non-boolean or duplicate switch must not silently enable automatic invocation.
  const explicitOnly = lines.some((line) =>
    /^\s*["']?disable-model-invocation["']?\s*:(?!\s*["']?false["']?\s*(?:#|$))/i.test(
      line,
    ),
  );
  return { skill: parsed, explicitOnly };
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
function headerOf(data: Uint8Array) {
  return frontMatter(new TextDecoder().decode(data.subarray(0, HEADER_BYTES)));
}

const POLICY = "agents/openai.yaml";

/** Codex's switch lives alongside the method. Treat an unreadably long policy as explicit-only. */
function explicitPolicy(data: Uint8Array | null): boolean {
  if (!data) return false;
  if (data.length > HEADER_BYTES) return true;
  const text = new TextDecoder().decode(data);
  return /["']?allow_implicit_invocation["']?\s*:(?!\s*["']?true["']?\s*(?:[,}#]|$))/im.test(
    text,
  );
}

async function policyOf(computer: Computer, name: string) {
  return explicitPolicy(
    await readIfAny(computer, `${folderOf(name)}/${POLICY}`, HEADER_BYTES + 1),
  );
}

/** The direct read of a named method can bypass the short list, never the explicit-only rule. */
export async function checkSkillRead(file: string, call: ComputerCall) {
  const name = skillRead(file);
  if (!name) return;
  const computer = await call.computer();
  const header = headerOf((await computer.readPart(file, HEADER_BYTES)).data);
  if (
    (header?.explicitOnly || (await policyOf(computer, name))) &&
    !call.skillNamed?.(name)
  )
    throw new Error(
      "This skill needs an explicit request by name from the user.",
    );
}

/** A checkpoint restores only methods that remain eligible without a fresh request. */
export async function checkpointSkill(
  computer: Computer,
  name: string,
  characters: number,
) {
  // At most three UTF-8 bytes per UTF-16 code unit. Allow for a BOM and one
  // extra character so the checkpoint can tell when it cut the text short.
  const bytes = Math.max(HEADER_BYTES, 3 * (characters + 2));
  const { data } = await computer.readPart(skillFile(name), bytes);
  const header = headerOf(data);
  return header?.skill.name === name &&
    !header.explicitOnly &&
    !(await policyOf(computer, name))
    ? new TextDecoder().decode(data)
    : null;
}

/** The directory reads one page. Search advances through the library by folder, even on sparse matches. */
const DIRECTORY_FOLDERS = 16;
const SEARCH_FOLDERS = 64;
const SEARCH_HITS = 10;
const HEADER_BATCH = 8;

/**
 * Sort names once per change to the directory. A 128-byte stamp and 65-byte rows let even a
 * late page seek straight to its first name. Only names are cached: the files inside a folder
 * can change without touching the parent. Publish by rename so readers see a whole index.
 */
async function skillFolders(
  computer: Computer,
  offset: number | string,
  limit: number,
) {
  // The member can add or remove a skill between pages. Seek past the cursor by
  // name in the current index so that an earlier edit cannot shift the next page.
  // The protocol checks the cursor against the folder alphabet below.
  const rows =
    typeof offset === "number"
      ? `dd if="$cache" bs=64K iflag=skip_bytes,count_bytes,nofollow skip=${128 + offset * 65} count=${limit * 65} status=none`
      : `/usr/bin/python3 -IS -c '
import bisect, os, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
def name(row):
    return os.pread(fd, 64, 128 + 65 * row).rstrip()
rows = range((os.fstat(fd).st_size - 128) // 65)
start = bisect.bisect_right(rows, sys.argv[2].encode(), key=name)
sys.stdout.buffer.write(os.pread(fd, ${limit * 65}, 128 + 65 * start))
' "$cache" '${offset}'`;
  const ran = await inHome(
    computer,
    `test -d skills || exit 0
    set -eo pipefail
    export LC_ALL=C
    cache=.cache/yourterms/skill-folders
    stamp=$(stat -Lc '%d %i %z' skills)
    if [[ ! -f $cache || -L $cache ]] || ! read -r -n 128 old < "$cache" || [[ $old != "$stamp" ]]; then
      mkdir -p .cache/yourterms
      tmp=$(mktemp "$cache.XXXXXXXX")
      trap 'rm -f -- "$tmp"' EXIT
      printf '%-127s\\n' "$stamp" > "$tmp"
      ls --zero skills | awk -v RS='\\0' '/^[a-z0-9-]+$/ && length<=64 {printf "%-64s\\n", $0}' >> "$tmp"
      mv -fT -- "$tmp" "$cache"
    fi
    ${rows} |
    while read -r name; do
      [[ $name =~ ^[a-z0-9-]{1,64}$ ]] || continue
      if test -e "skills/$name/${POLICY}"; then printf '%s *\\n' "$name"; else printf '%s\\n' "$name"; fi
    done`,
  );
  return ran.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => ({
      name: line.split(" ")[0] ?? "",
      policy: line.endsWith(" *"),
    }));
}

/** Invalid or unreadable methods never become candidates. The member sees explicit-only ones too. */
async function* headers(
  computer: Computer,
  folders: Awaited<ReturnType<typeof skillFolders>>,
  member = false,
) {
  for (let at = 0; at < folders.length; at += HEADER_BATCH) {
    const batch = folders
      .slice(at, at + HEADER_BATCH)
      .map(async ({ name, policy }) => {
        if (!skill.shape.name.safeParse(name).success) return null;
        const header = await computer
          .readPart(skillFile(name), HEADER_BYTES)
          .catch(() => null);
        const parsed = header && headerOf(header.data);
        if (parsed?.skill.name !== name) return null;
        if (
          !member &&
          (parsed.explicitOnly || (policy && (await policyOf(computer, name))))
        )
          return null;
        return parsed.skill;
      });
    yield* await Promise.all(batch);
  }
}

/** Members can browse explicit-only skills too, or type /name without paging to it. */
export async function listSkills(
  computer: Computer,
  after?: string,
  name?: string,
) {
  const folders = name
    ? [{ name, policy: false }]
    : await skillFolders(computer, after ?? 0, SEARCH_FOLDERS + 1);
  const page = folders.slice(0, SEARCH_FOLDERS);
  const skills: Skill[] = [];
  for await (const entry of headers(computer, page, true))
    if (entry) skills.push(entry);
  return {
    skills,
    ...(folders.length > page.length && { next: page.at(-1)?.name }),
  };
}

/** The member can open an explicit-only skill too. Check the header on the same read. */
export async function readSkill(
  computer: Computer,
  name: string,
  bytes: number,
) {
  const data = await readIfAny(computer, skillFile(name), bytes);
  if (!data || headerOf(data)?.skill.name !== name) return null;
  return new TextDecoder().decode(data);
}

function listing(entry: Skill) {
  const description = entry.description.replace(/\s+/g, " ");
  const short =
    description.length > 200 ? `${description.slice(0, 199)}…` : description;
  return `- ${entry.name}: ${short}`;
}

/** Keep the same limit on all models, counting escaping, the wrapper and the search hint. */
function skillsBlock(skills: Skill[], more: boolean) {
  const lines = skills.map(listing);
  for (;;) {
    const body = `${outsideContent("skills", lines.join("\n"))}${more ? "\nFor more skills, use search_skills." : ""}`;
    const snapshot = `Skills snapshot:\n${body}`;
    if (snapshot.length <= 4000)
      return { snapshot, current: `Current skills:\n${body}` };
    lines.pop();
    more = true;
  }
}

/** A review may also need another file to forget a fact. Keep its file list short and eligible. */
export async function skillDirectory(computer: Computer, review = false) {
  const folders = await skillFolders(computer, 0, DIRECTORY_FOLDERS + 1);
  const skills: Skill[] = [];
  for await (const entry of headers(
    computer,
    folders.slice(0, DIRECTORY_FOLDERS),
  ))
    if (entry) skills.push(entry);
  const block = skillsBlock(skills, folders.length > DIRECTORY_FOLDERS);
  if (!review || !skills.length) return { ...block, files: "" };
  // Every name has passed skill.shape.name and contains only letters, digits and internal hyphens.
  const paths = skills.map(({ name }) => name).join(" ");
  const ran = await inHome(
    computer,
    `cd skills && find ${paths} -mindepth 1 -type f ! -name SKILL.md | head -n 40 | sort`,
  );
  const files = ran.stdout.trim().slice(0, 4000);
  return {
    ...block,
    files: files
      ? `Files of your skills besides their SKILL.md, each a path in ${SKILLS_FOLDER}:\n${outsideContent("skill files", files)}`
      : "",
  };
}

export const searchSkillsTool: HostTool<ComputerCall> = {
  description: `Search by name or description beyond the list. Read ${SKILLS_FOLDER}/<name>/SKILL.md directly and use it when the user requests it by name (including /name). Otherwise judge relevance.`,
  longDescription:
    "All words must occur in the name or description, ignoring case. Continue at the returned offset, even when a page has no matches.",
  inputSchema: z.object({
    query: z.string().trim().min(1).max(500),
    offset: z.int().min(0).optional(),
  }),
  title: () => "Search skills",
  target: (input) => (input as { query: string }).query,
  run: async (input, call) => {
    const { query, offset = 0 } = input as { query: string; offset?: number };
    const words = query.toLowerCase().split(/\s+/);
    const computer = await call.computer();
    const folders = await skillFolders(computer, offset, SEARCH_FOLDERS + 1);
    const lines: string[] = [];
    let scanned = 0;
    for await (const entry of headers(
      computer,
      folders.slice(0, SEARCH_FOLDERS),
    )) {
      scanned++;
      if (!entry) continue;
      const text = `${entry.name} ${entry.description}`.toLowerCase();
      if (words.every((word) => text.includes(word)))
        lines.push(listing(entry));
      if (lines.length === SEARCH_HITS) break;
    }
    const output = lines.join("\n") || "No matches on this page.";
    return {
      forModel: output,
      output,
      error: null,
      result: `${lines.length} ${lines.length === 1 ? "match" : "matches"}`,
      ...(scanned < folders.length && {
        note: `More results: offset ${offset + scanned}`,
      }),
    };
  },
};

/**
 * Installs a SKILL.md or a zip, replacing the skill of the same name. The files go into
 * a hidden folder first so a failed copy leaves the existing skill alone.
 */
async function addSkill(
  computer: Computer,
  data: Uint8Array,
  record?: ComputerCall["recordInstall"],
): Promise<{ skill: Skill; replaced: boolean }> {
  if (data.length > MAX_FILE_BYTES)
    throw new Error("The file is larger than 10 MB.");
  const files = isZip(data) ? zipFiles(data) : [{ name: "SKILL.md", data }];
  const main = files.find((file) => file.name === "SKILL.md");
  if (new Set(files.map((entry) => entry.name)).size !== files.length)
    throw new Error("A file occurs more than once in the zip.");
  // Checked as listing reads it, so a skill that is added is listed.
  const added = main && headerOf(main.data);
  if (!added)
    throw new Error(
      "There is no SKILL.md with a valid name and description in a front matter of at most 16 KB.",
    );
  const { name } = added.skill;
  const previous = await readIfAny(computer, skillFile(name), HEADER_BYTES);
  const policy = files.find((entry) => entry.name === POLICY)?.data;
  if (
    previous &&
    !added.explicitOnly &&
    !explicitPolicy(policy ?? null) &&
    (headerOf(previous)?.explicitOnly || (await policyOf(computer, name)))
  )
    throw new Error(
      "The installed skill requires an explicit request. Keep disable-model-invocation: true in SKILL.md or include its policy in the zip.",
    );
  const folder = fromHome(folderOf(name));
  const publish = async () => {
    const staging = `${SKILLS_FOLDER}/.adding-${randomUUID()}`;
    for (const file of files)
      await computer.writeFile(`${staging}/${file.name}`, file.data);
    await inHome(
      computer,
      `rm -rf -- ${folder} && mv -- ${fromHome(staging)} ${folder}`,
    );
  };
  if (record)
    await record(
      folderOf(name),
      new Map(
        files.map((file) => [`${folderOf(name)}/${file.name}`, file.data]),
      ),
      publish,
    );
  else await publish();
  return { skill: added.skill, replaced: previous !== null };
}

/** The agent installs a skill from a file in its computer. */
export const installSkillTool: HostTool<ComputerCall> = {
  description:
    "When the user asks, install a SKILL.md or zipped skill folder from your computer, replacing any skill with that name.",
  longDescription: `The skill goes into ${SKILLS_FOLDER}/<name>, the name its SKILL.md's front matter gives, which also needs a description; a zip's files must stay inside the skill's folder.`,
  inputSchema: z.object({
    path: z.string().min(1),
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
    if (
      !isZip(data) &&
      posix.basename(file) === "SKILL.md" &&
      explicitPolicy(
        await readIfAny(
          computer,
          posix.join(posix.dirname(file), POLICY),
          HEADER_BYTES + 1,
        ),
      ) &&
      !headerOf(data)?.explicitOnly
    )
      throw new Error(
        "Install a zip of this skill folder so it keeps the explicit-only policy in agents/openai.yaml.",
      );
    const { skill: installed, replaced } = await oneAtATime(call.agentId, () =>
      addSkill(computer, data, call.recordInstall),
    );
    const note = `Installed the skill ${installed.name} in ${folderOf(installed.name)}.`;
    return {
      forModel: "",
      note,
      output: note,
      result: replaced ? "Skill updated" : "Skill created",
      error: null,
    };
  },
};

/**
 * A zip's files by their path in the skill's folder: SKILL.md is at the root or in one top folder,
 * which is left out. The `__MACOSX` folder that macOS adds to a zip is skipped.
 */
function zipFiles(zip: Uint8Array): ZipEntry[] {
  const entries = unzip(zip).filter(
    (entry) => !entry.name.startsWith("__MACOSX/"),
  );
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
      throw new Error(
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
  description:
    'Save a reusable method across chats. For user tasks, change skills only on request via skill or install_skill. Read before editing. For creation, see describe_tool("skill").',
  longDescription: `Skill creator
For a new skill, identify the recurring task and when the method applies. If the user asked for a skill and that is unclear, ask. Write the shortest steps that reproduce the result and explain how to check it. Leave out one-off values and private examples. For a requested save, tell the user what the skill does and how to use it.

The tool writes ${SKILLS_FOLDER}/<name>/SKILL.md and replaces the other text files named in files. Changes keep explicit-only restrictions.`,
  inputSchema: z.object({
    name: skill.shape.name,
    description: skill.shape.description.describe(
      "Purpose and when to use it.",
    ),
    method: z.string().min(1),
    files: z
      .array(
        z.object({
          path: z.string().min(1).describe("Relative to the skill folder."),
          content: z.string(),
        }),
      )
      .optional()
      .describe("Replace these text files in full."),
    not_cleared: z
      .boolean()
      .optional()
      .describe(
        "Warn the user if a file still holds something they asked you to forget.",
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
        path.endsWith("/") ||
        path === "SKILL.md",
    );
    if (outside !== undefined)
      throw new Error(
        `${outside.path} is not another file inside the skill's folder; SKILL.md comes from the method.`,
      );
    const computer = await call.computer();
    const file = skillFile(name);
    const writes = new Map<string, Uint8Array>();
    const exists = await oneAtATime(call.agentId, async () => {
      const previous = await readIfAny(computer, file, HEADER_BYTES);
      const explicitOnly =
        (previous && headerOf(previous)?.explicitOnly) ||
        others.some(
          ({ path, content }) =>
            path === POLICY &&
            explicitPolicy(new TextEncoder().encode(content)),
        ) ||
        (previous && (await policyOf(computer, name)));
      const text = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${explicitOnly ? "disable-model-invocation: true\n" : ""}---\n\n${method.trim()}\n`;
      writes.set(file, new TextEncoder().encode(text));
      for (const other of others)
        writes.set(
          `${folderOf(name)}/${other.path}`,
          new TextEncoder().encode(other.content),
        );
      await computer.writeFiles(writes);
      return previous !== null;
    });
    const change = exists ? "updated" : "created";
    const forModel = `Saved ${[...writes.keys()].join(", ")}.`;
    return {
      forModel,
      output: forModel,
      result: change === "created" ? "Skill created" : "Skill updated",
      error: null,
      changes: not_cleared ? [{ type: "skillNotCleared", name }] : [],
    };
  },
};
