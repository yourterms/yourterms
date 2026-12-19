// The installed host's update (update.ts) on a host laid out in a temporary folder: releases built
// and signed here with throwaway keys, which the test puts in release-key.json in place of the real
// ones, each with an installer that stands in for install.sh, and for the drain a runner whose stop
// is the service's, a close with a drain. The host is on Latest unless a test sets Stable, and a
// release carries both signatures unless a test leaves one out.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
// The key file the release check reads, the same module the updater's import reaches.
import releaseKeys from "../../../packages/protocol/src/release-key.json" with {
  type: "json",
};
import { Client, manualClock } from "./fixtures/client.ts";
import { home, useHost } from "./fixtures/host.ts";
import { scriptedModel } from "./fixtures/scripted-model.ts";
import {
  type Host,
  INSTALLED,
  newerRelease,
  type Release,
  SERVICE,
  update,
} from "./update.ts";

const runners = useHost("update-test");
let root = "";
let host: Host;
/** The files the fake GitHub serves, by URL. */
let served: Map<string, Buffer>;
/** The URLs the updater asked for. */
let asked: string[];
/** The releases published, by version. */
let offers: Map<string, Release>;

beforeEach(() => {
  // Real paths, as the installers see them, also where the temporary folder is a link.
  root = realpathSync(mkdtempSync(join(tmpdir(), "update-test-")));
  for (const name of ["latest", "stable", "stranger"])
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(root, name),
    ]);
  const keys = releaseKeys as Record<"latest" | "stable", string[]>;
  keys.latest = [readFileSync(join(root, "latest.pub"), "utf8")];
  keys.stable = [readFileSync(join(root, "stable.pub"), "utf8")];
  served = new Map();
  asked = [];
  offers = new Map();
  host = {
    versions: join(root, "opt"),
    data: realpathSync(home),
    backups: join(root, "backups"),
    channelFile: join(root, "channel"),
    lockFile: join(root, "update.lock"),
    get: async (url) => {
      asked.push(url);
      const body = served.get(url);
      if (body === undefined) throw new Error(`${url}: 404`);
      return body;
    },
    stop: async () => {},
    // What systemd would say of a service still trying to start.
    state: () => "activating",
    log: () => {},
  };
  writeFileSync(host.channelFile, "latest\n");
  installed("2027.1.1");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A version's folder with an installer that points `current` at it, as install.sh does, then `then`. */
function version(folder: string, number: string, then = "exit 0") {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "VERSION"), `${number}\n`);
  const installer = join(folder, "install.sh");
  writeFileSync(
    installer,
    `#!/bin/sh\nset -e\nhere=$(cd "$(dirname "$0")" && pwd)\nif [ ! "$here" -ef "${host.versions}/${number}" ]; then rm -rf "${host.versions}/${number}"; cp -R "$here" "${host.versions}/${number}"; fi\nln -sfn "${host.versions}/${number}" "${host.versions}/current"\ntouch "${host.versions}/${number}/ran"\n${then}\n`,
  );
  chmodSync(installer, 0o755);
}

function installed(number: string) {
  version(join(host.versions, number), number);
  symlinkSync(join(host.versions, number), join(host.versions, "current"));
}

/** `signer`'s OpenSSH signature of `file` in `namespace`, as ssh-keygen makes it. */
function sign(file: string, signer: string, namespace: string): string {
  rmSync(`${file}.sig`, { force: true });
  execFileSync("ssh-keygen", [
    "-q",
    "-Y",
    "sign",
    "-f",
    join(root, signer),
    "-n",
    namespace,
    file,
  ]);
  return readFileSync(`${file}.sig`, "utf8");
}

/**
 * Publishes release `number`, whose installer ends with `then`, and returns it as GitHub offers it:
 * `sig` signs SHA256SUMS.sig in the latest namespace, and `notes` the signature in its notes in the
 * stable namespace, as promotion adds it; null leaves that one out.
 */
function publish(
  number: string,
  then = "exit 0",
  {
    sig = "latest",
    notes = "stable",
  }: { sig?: string | null; notes?: string | null } = {},
): Release {
  const name = `yourterms-host-${number}-linux-x64`;
  const build = join(root, "build");
  version(join(build, name), number, then);
  execFileSync("tar", ["czf", `${name}.tar.gz`, name], { cwd: build });
  const archive = readFileSync(join(build, `${name}.tar.gz`));
  const sums = join(build, "SHA256SUMS");
  const digest = createHash("sha256").update(archive).digest("hex");
  writeFileSync(sums, `${digest}  ${name}.tar.gz\n`);
  const base = `https://github.com/yourterms/yourterms/releases/download/v${number}`;
  served.set(`${base}/${name}.tar.gz`, archive);
  served.set(`${base}/SHA256SUMS`, readFileSync(sums));
  served.delete(`${base}/SHA256SUMS.sig`);
  if (sig !== null)
    served.set(
      `${base}/SHA256SUMS.sig`,
      Buffer.from(sign(sums, sig, "yourterms-latest")),
    );
  const stableSignature =
    notes === null
      ? ""
      : `\n### Stable signature\n\n\`\`\`\n${sign(sums, notes, "yourterms-stable").trim()}\n\`\`\`\n`;
  rmSync(build, { recursive: true });
  const release = {
    version: number,
    tag: `v${number}`,
    notes: `### Fixed\n\n- Messages keep their order.\n${stableSignature}`,
  };
  offers.set(number, release);
  return release;
}

/** Release `number` as its latest publish offered it. */
function offer(number: string): Release {
  const release = offers.get(number);
  if (release === undefined) throw new Error(`${number} is not published`);
  return release;
}

/**
 * The host update, which runs on an installed host, and so on Linux only: its lock and the installer
 * it runs take Python's fcntl, which Windows lacks, so its tests run only where it can.
 */
const linux = process.platform === "linux";
const onLinux = test.runIf(linux);

const current = () => realpathSync(join(host.versions, "current"));

onLinux(
  "an update with a turn in flight lets it finish, backs up the data with it, and switches",
  async () => {
    const { model, nextCall } = scriptedModel();
    const time = manualClock();
    const runner = await runners.launch(model, { clock: time });
    const client = await Client.connect(runner.socketPath);
    const [agent] = (await client.request("agent/list", {})).agents;
    const { threadId, turnId } = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId: agent?.chatId ?? "",
      text: "Hello",
    });
    const call = await nextCall();
    call.text("Partial");
    // What `systemctl stop` does to the service: SIGQUIT, a close with a drain (main.ts).
    host.stop = async () => {
      const closing = runner.close(60_000);
      await vi.waitFor(() => expect(time.pending()).toContain(60_000));
      call.text(" and the rest");
      call.finish();
      await closing;
    };
    const release = publish("2027.1.2");

    expect(await update(host, release)).toBe(true);

    expect(current()).toBe(join(host.versions, "2027.1.2"));
    expect(existsSync(join(current(), "ran"))).toBe(true);
    const backup = join(host.backups, "2027.1.1");
    expect(readFileSync(join(backup, "runner.db"))).toEqual(
      readFileSync(join(home, "runner.db")),
    );
    const again = await runners.launch(scriptedModel().model);
    const after = await Client.connect(again.socketPath);
    const { snapshot } = await after.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(snapshot?.turns).toMatchObject([
      {
        id: turnId,
        status: "completed",
        items: [
          { type: "userMessage" },
          { type: "agentMessage", text: "Partial and the rest" },
        ],
      },
    ]);
  },
);

onLinux(
  "a new version that does not start is rolled back, with the data as it was before",
  async () => {
    writeFileSync(join(host.data, "runner.db"), "version 1 data");
    const stops = vi.fn(async () => {});
    host.stop = stops;
    // It notes which file the backup holds, then changes the data, as a newer schema's start
    // would, before it fails.
    const backedUp = join(host.backups, "2027.1.1", "runner.db");
    publish(
      "2027.1.2",
      `ls -i "${backedUp}" > "${root}/inode"\necho "version 2 data" > "${host.data}/runner.db"\nexit 1`,
    );

    expect(await update(host, offer("2027.1.2"))).toBe(false);

    expect(current()).toBe(join(host.versions, "2027.1.1"));
    expect(existsSync(join(current(), "ran"))).toBe(true);
    expect(readFileSync(join(host.data, "runner.db"), "utf8")).toBe(
      "version 1 data",
    );
    // The backup's own file, renamed into place, not a copy, which could run out of room.
    const [inode] = readFileSync(join(root, "inode"), "utf8")
      .trim()
      .split(/\s+/);
    expect(statSync(join(host.data, "runner.db")).ino).toBe(Number(inode));
    expect(existsSync(`${host.data}.failed`)).toBe(false);
    expect(stops).toHaveBeenCalledTimes(2);
    expect(readdirSync(host.versions).sort()).toEqual(["2027.1.1", "current"]);
  },
);

onLinux(
  "when the version before does not start either, the update says what systemd reports and where both data are",
  async () => {
    writeFileSync(join(host.data, "runner.db"), "version 1 data");
    version(join(host.versions, "2027.1.1"), "2027.1.1", "exit 1");
    publish(
      "2027.1.2",
      `echo "version 2 data" > "${host.data}/runner.db"\nexit 1`,
    );

    await expect(update(host, offer("2027.1.2"))).rejects.toThrow(
      `2027.1.1 did not start again either; systemd reports the host as activating. The data as it was before the update is in ${host.data}, the data 2027.1.2 left in ${host.data}.failed`,
    );
    expect(readFileSync(join(host.data, "runner.db"), "utf8")).toBe(
      "version 1 data",
    );
    expect(readFileSync(join(`${host.data}.failed`, "runner.db"), "utf8")).toBe(
      "version 2 data\n",
    );
  },
);

onLinux(
  "a second update keeps one backup, also while it runs and after it fails",
  async () => {
    publish("2027.1.2");
    expect(await update(host, offer("2027.1.2"))).toBe(true);
    // The installer, which runs once the backup is made, lists the backups then.
    publish("2027.1.3", `ls "${host.backups}" > "${root}/during"\nexit 1`);

    expect(await update(host, offer("2027.1.3"))).toBe(false);

    expect(readFileSync(join(root, "during"), "utf8")).toBe("2027.1.2\n");
    // Going back renamed the backup into place as the data.
    expect(readdirSync(host.backups)).toEqual([]);
    expect(readdirSync(host.versions).sort()).toEqual(["2027.1.2", "current"]);
  },
);

onLinux(
  "an update of a release the host already runs, such as one offered before the timer's update, changes nothing",
  async () => {
    publish("2027.1.2");
    const release = offer("2027.1.2");
    expect(await update(host, release)).toBe(true);
    const stops = vi.fn(async () => {});
    host.stop = stops;

    expect(await update(host, release)).toBe(true);

    expect(stops).not.toHaveBeenCalled();
    expect(readdirSync(host.versions).sort()).toEqual([
      "2027.1.1",
      "2027.1.2",
      "current",
    ]);
    expect(readdirSync(host.backups)).toEqual(["2027.1.1"]);
  },
);

onLinux(
  "only one update runs at a time: a second refuses while the first runs, as does one while another process holds the lock",
  async () => {
    publish("2027.1.2");
    const release = offer("2027.1.2");
    // Each stop waits until the other update has refused, so both try while one holds the lock.
    const refused = Promise.withResolvers<void>();
    const stops = vi.fn(() => refused.promise);
    host.stop = stops;
    const results = await Promise.allSettled(
      [update(host, release), update(host, release)].map((run) =>
        run.catch((error: unknown) => {
          refused.resolve();
          throw error;
        }),
      ),
    );
    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({
      reason: { message: "another update runs; try again once it has ended" },
    });
    expect(stops).toHaveBeenCalledTimes(1);

    // A lock another process holds with flock, as util-linux's flock(1) does, refuses an update
    // until that process ends, which drops it.
    publish("2027.1.3");
    const holder = spawn(
      "python3",
      [
        "-c",
        "import fcntl, sys\nf = open(sys.argv[1], 'a')\nfcntl.flock(f, fcntl.LOCK_EX)\nprint('held', flush=True)\nsys.stdin.read()",
        host.lockFile,
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    await once(holder.stdout, "data");
    const next = offer("2027.1.3");
    await expect(update(host, next)).rejects.toThrow("another update runs");
    holder.stdin.end();
    await once(holder, "exit");
    expect(await update(host, next)).toBe(true);
  },
);

// A file root could not read either stands for a disk that fills while the copy runs.
test.runIf(linux && process.getuid?.() !== 0)(
  "a backup cut off halfway leaves no backup, starts the host again as it was, or says what systemd reports when it cannot",
  async () => {
    publish("2027.1.2");
    const release = offer("2027.1.2");
    writeFileSync(join(host.data, "a"), "readable");
    writeFileSync(join(host.data, "b"), "unreadable");
    chmodSync(join(host.data, "b"), 0);
    try {
      await expect(update(host, release)).rejects.toThrow(
        "the backup failed, so nothing was updated; the host runs 2027.1.1 again",
      );
      expect(readdirSync(host.backups)).toEqual([]);
      expect(existsSync(join(current(), "ran"))).toBe(true);
      expect(existsSync(join(host.versions, "2027.1.2"))).toBe(false);

      version(join(host.versions, "2027.1.1"), "2027.1.1", "exit 1");
      await expect(update(host, release)).rejects.toThrow(
        "the backup failed and 2027.1.1 did not start again; systemd reports the host as activating",
      );
    } finally {
      chmodSync(join(host.data, "b"), 0o600);
    }
  },
);

// /dev/shm is a file system of its own wherever it exists, as on Linux.
test.runIf(
  linux &&
    existsSync("/dev/shm") &&
    statSync("/dev/shm").dev !== statSync(tmpdir()).dev,
)(
  "backups on another file system than the data stop the update before the host stops, since going back would need a copy",
  async () => {
    publish("2027.1.2");
    const stops = vi.fn(async () => {});
    host.stop = stops;
    host.backups = mkdtempSync("/dev/shm/update-test-");
    try {
      await expect(update(host, offer("2027.1.2"))).rejects.toThrow(
        "is on another file system",
      );
      expect(stops).not.toHaveBeenCalled();
    } finally {
      rmSync(host.backups, { recursive: true, force: true });
    }
  },
);

onLinux(
  "a download the signed list does not vouch for changes nothing",
  async () => {
    const stops = vi.fn(async () => {});
    host.stop = stops;
    const release = publish("2027.1.2");
    const archive =
      "https://github.com/yourterms/yourterms/releases/download/v2027.1.2/yourterms-host-2027.1.2-linux-x64.tar.gz";
    served.set(
      archive,
      Buffer.concat([served.get(archive) ?? Buffer.alloc(0), Buffer.from("x")]),
    );
    await expect(update(host, release)).rejects.toThrow(
      "not the file the signed list gives",
    );

    // A list that names no archive of the release stops the update before the archive's download.
    publish("2027.1.2");
    const archives = asked.length;
    await expect(
      update(host, { ...offer("2027.1.2"), version: "2027.1.3" }),
    ).rejects.toThrow("names no yourterms-host-2027.1.3-linux-x64.tar.gz");
    expect(asked.slice(archives).map((url) => url.split("/").pop())).toEqual([
      "SHA256SUMS",
      "SHA256SUMS.sig",
    ]);

    expect(stops).not.toHaveBeenCalled();
    expect(current()).toBe(join(host.versions, "2027.1.1"));
  },
);

// docs/releasing.md#the-signed-list: Stable takes only a stable key's signature from the notes;
// Latest that, or a latest key's in SHA256SUMS.sig. The check itself is release.ts's, tested there.
onLinux(
  "a Stable host refuses a release only the latest key signed, and installs nothing",
  async () => {
    writeFileSync(host.channelFile, "stable\n");
    const stops = vi.fn(async () => {});
    host.stop = stops;
    await expect(
      update(host, publish("2027.1.2", "exit 0", { notes: null })),
    ).rejects.toThrow("no stable key signed this release's SHA256SUMS");
    expect(stops).not.toHaveBeenCalled();
    expect(current()).toBe(join(host.versions, "2027.1.1"));
  },
);

onLinux(
  "a Stable host takes a release whose notes carry a stable key's signature, with no SHA256SUMS.sig",
  async () => {
    writeFileSync(host.channelFile, "stable\n");
    expect(
      await update(host, publish("2027.1.2", "exit 0", { sig: null })),
    ).toBe(true);
    expect(current()).toBe(join(host.versions, "2027.1.2"));
  },
);

onLinux(
  "a Latest host takes a release that only SHA256SUMS.sig signs",
  async () => {
    expect(
      await update(host, publish("2027.1.2", "exit 0", { notes: null })),
    ).toBe(true);
    expect(current()).toBe(join(host.versions, "2027.1.2"));
  },
);

onLinux(
  "a Latest host takes a release that only its notes sign, whatever SHA256SUMS.sig holds",
  async () => {
    expect(
      await update(host, publish("2027.1.2", "exit 0", { sig: "stranger" })),
    ).toBe(true);
    expect(current()).toBe(join(host.versions, "2027.1.2"));
  },
);

test("Stable offers GitHub's latest release and Latest the newest published one, each only when newer than the host's", async () => {
  const api = "https://api.github.com/repos/yourterms/yourterms/releases";
  const answer = (tag: string, body: string | null) =>
    Buffer.from(JSON.stringify({ tag_name: tag, body }));
  served.set(`${api}/latest`, answer("v2027.1.2", "### Fixed"));
  served.set(
    `${api}?per_page=1`,
    Buffer.from(`[${answer("v2027.1.10", null)}]`),
  );
  writeFileSync(host.channelFile, "stable\n");
  expect(await newerRelease(host)).toEqual({
    version: "2027.1.2",
    tag: "v2027.1.2",
    notes: "### Fixed",
  });
  writeFileSync(host.channelFile, "latest\n");
  expect(await newerRelease(host)).toEqual({
    version: "2027.1.10",
    tag: "v2027.1.10",
    notes: "",
  });

  // The installed version, an older one, and a tag that is no version: none is an update.
  for (const tag of ["v2027.1.1", "v2026.12.4", "nightly"]) {
    served.set(`${api}?per_page=1`, Buffer.from(`[${answer(tag, "")}]`));
    expect(await newerRelease(host)).toBeNull();
  }
  rmSync(host.channelFile);
  served.set(`${api}/latest`, answer("v2027.1.1", ""));
  expect(await newerRelease(host)).toBeNull();

  writeFileSync(host.channelFile, "beta\n");
  await expect(newerRelease(host)).rejects.toThrow(
    'says "beta"; write latest or stable',
  );
});

// The installer lays the host down and the update finds it there, each in its own language, so one
// path or name that differs would stop every update on an installed host.
onLinux(
  "the update finds the host where the installer puts it, and takes a lock of its own",
  () => {
    const installer = join(import.meta.dirname, "../release/install.py");
    const laid = JSON.parse(
      execFileSync("python3", [
        "-c",
        "import importlib.util, json, sys\nfrom pathlib import Path\nspec = importlib.util.spec_from_file_location('install', sys.argv[1])\ninstall = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(install)\nmachine = install.Machine(Path('/'))\nprint(json.dumps({'service': install.SERVICE, 'versions': str(machine.opt), 'data': str(machine.home.parent), 'lock': str(machine.lock)}))",
        installer,
      ]).toString(),
    );
    expect(laid).toMatchObject({
      service: SERVICE,
      versions: INSTALLED.versions,
      data: INSTALLED.data,
    });
    // The installers an update runs take theirs while the update holds its own.
    expect(laid.lock).not.toBe(INSTALLED.lockFile);
  },
);
