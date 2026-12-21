// One save from a turn or review is one entry, even when it touches several files. Compare and
// restore exact bytes (including a skill's binary files). Only the previews reach the app.
import { isUtf8 } from "node:buffer";
import { posix } from "node:path";
import { type LearningChange, MAX_FILE_BYTES } from "@yourterms/protocol";
import type { Computer } from "./computer-types.ts";
import { fromHome, HOME, inHome, readIfAny, writeTogether } from "./home.ts";
import { MEMORY_FILE } from "./memory.ts";
import { RequestError } from "./request-error.ts";
import type { Clock } from "./runner.ts";
import { skillRead } from "./skills.ts";
import type { Store } from "./store.ts";
import type { Change } from "./tools.ts";

type Version = { path: string; before: string | null; after: string | null };

// Bound both the paths in the single publication command and the saved bytes on either side.
const MAX_FILES = 128;
const PATH_BYTES = 8192;
const PREVIEW_ROOM = 32_000;

/** Purge old versions even on an idle host. A host that was off catches up at startup. */
export function expireLearning(store: Store, clock: Clock) {
  let cancel: () => void;
  function expire() {
    store.expireLearning();
    cancel = clock.setTimeout(expire, 24 * 60 * 60_000);
  }
  expire();
  return () => cancel();
}

function encoded(data: Uint8Array | null) {
  return data === null ? null : Buffer.from(data).toString("base64");
}

function preview(data: Uint8Array | null, room: number): string | null {
  if (data === null) return null;
  if (!isUtf8(data) || data.includes(0))
    return `[Binary file, ${data.length} bytes]`;
  const text = new TextDecoder().decode(data.subarray(0, room * 3));
  return text.length <= room && data.length <= room * 3
    ? text
    : `${text.slice(0, room)}\n[… preview, ${data.length} bytes in full …]`;
}

/** Only clearing the index or removing a skill's SKILL.md is an erasure. Restoring
 * another version, or removing an auxiliary file, leaves earlier snapshots visible. */
function erasedSources(files: Map<string, Uint8Array | null>) {
  const memory = files.get(MEMORY_FILE);
  return {
    memory:
      memory === null ||
      (memory !== undefined && !new TextDecoder().decode(memory).trim()),
    skills: [...files].some(
      ([path, data]) => data === null && skillRead(path) !== undefined,
    ),
  };
}

/** One line per changed store or skill, even if a review rewrote it several times.
 * An install can put supporting files before SKILL.md, or change just those files. */
function savedLines(learningId: number, files: LearningChange["files"]) {
  const lines = new Map<string, Change>();
  for (const { path, before } of files) {
    if (path.startsWith("memory/")) {
      lines.set("memory", { type: "memoryChanged", learningId });
      continue;
    }
    const name = path.split("/", 2)[1];
    if (!name) continue;
    const folder = `skills/${name}`;
    const main = path === `${folder}/SKILL.md`;
    if (main || !lines.has(folder))
      lines.set(folder, {
        type: "skillChanged",
        name,
        change: main && before === null ? "created" : "updated",
        learningId,
      });
  }
  return lines.values();
}

/** Called under the agent's oneAtATime lock, from the first read through publication. */
async function save(
  store: Store,
  agentId: string,
  computer: Computer,
  automatic: boolean,
  changes: Change[],
  writes: Map<string, Uint8Array | null>,
  publish: () => Promise<boolean>,
): Promise<boolean> {
  const versions: Version[] = [];
  const files: LearningChange["files"] = [];
  let oldBytes = 0;
  let newBytes = 0;
  let paths = 0;
  const room = Math.floor(PREVIEW_ROOM / (2 * writes.size));
  for (const [path, after] of writes) {
    paths += Buffer.byteLength(fromHome(path));
    if (writes.size > MAX_FILES || paths > PATH_BYTES)
      throw new Error("Too many files or long paths to undo this save.");
    const before = await readIfAny(computer, path);
    oldBytes += before?.length ?? 0;
    newBytes += after?.length ?? 0;
    if (oldBytes > MAX_FILE_BYTES || newBytes > MAX_FILE_BYTES)
      throw new Error(
        "The files before and after a save may each total at most 10 MB.",
      );
    if (before && after && Buffer.from(before).equals(after)) continue;
    versions.push({
      path,
      before: encoded(before),
      after: encoded(after),
    });
    files.push({
      path: posix.relative(HOME, path),
      before: preview(before, room),
      after: preview(after, room),
    });
  }
  if (!(await publish())) return false;
  if (versions.length > 0) {
    let lines: Iterable<Change> = [];
    store.knowledgeChanged(agentId, erasedSources(writes), () => {
      const id = store.saveLearning(
        agentId,
        automatic,
        files,
        JSON.stringify(versions),
      );
      lines = savedLines(id, files);
    });
    changes.push(...lines);
  }
  return true;
}

/** The memory and skill tools publish together. A review calls this only at its final commit. */
export function withHistory(
  store: Store,
  agentId: string,
  computer: Computer,
  automatic: boolean,
  changes: Change[],
): Computer {
  return {
    ...computer,
    writeFiles: (files, signal) =>
      save(store, agentId, computer, automatic, changes, files, () =>
        computer.writeFiles(files, signal),
      ),
  };
}

/** Installing a skill replaces its entire folder, so undo must recover files the zip left out. */
export async function recordInstall(
  store: Store,
  agentId: string,
  computer: Computer,
  changes: Change[],
  folder: string,
  files: Map<string, Uint8Array>,
  publish: () => Promise<void>,
) {
  const writes = new Map<string, Uint8Array | null>(files);
  const dir = fromHome(folder);
  const { stdout } = await inHome(
    computer,
    `test ! -d ${dir} || find ${dir} ! -type d -print0 | head -c ${PATH_BYTES + 1}`,
  );
  if (Buffer.byteLength(stdout) > PATH_BYTES)
    throw new Error("Too many files or long paths to undo this installation.");
  for (const name of stdout.split("\0").filter(Boolean)) {
    const path = posix.join(HOME, name);
    if (!path.startsWith(`${folder}/`))
      throw new Error("The skill listed a file outside its folder.");
    if (!writes.has(path)) writes.set(path, null);
  }
  await save(store, agentId, computer, false, changes, writes, async () => {
    await publish();
    return true;
  });
}

/** A conflict in any one file must leave every file in this change alone. */
export async function undoLearning(
  store: Store,
  agentId: string,
  computer: Computer,
  id: number,
) {
  const stored = store.learningVersions(agentId, id);
  if (stored === undefined)
    throw new RequestError("not_found", "No saved change with that ID.");
  if (stored === null) return;
  const files = new Map<string, Uint8Array | null>();
  const expected = new Map<string, Uint8Array | null>();
  for (const file of JSON.parse(stored) as Version[]) {
    files.set(
      file.path,
      file.before === null ? null : Buffer.from(file.before, "base64"),
    );
    expected.set(
      file.path,
      file.after === null ? null : Buffer.from(file.after, "base64"),
    );
  }
  if (!(await writeTogether(computer, files, agentId, undefined, expected)))
    throw new RequestError(
      "learning_conflict",
      "A file has changed since this save. Nothing was undone.",
    );
  store.knowledgeChanged(agentId, erasedSources(files), () =>
    store.markUndone(agentId, id),
  );
}
