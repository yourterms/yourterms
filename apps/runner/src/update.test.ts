// The installed host's update (update.ts) on a host laid out in a temporary folder: releases built
// and signed here with a throwaway key, each with an installer that stands in for install.sh, and
// for the drain a runner whose stop is the service's, a close with a drain.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Client, manualClock } from "./fixtures/client.ts";
import { home, useHost } from "./fixtures/host.ts";
import { scriptedModel } from "./fixtures/scripted-model.ts";
import { type Host, newerRelease, update } from "./update.ts";

const runners = useHost("update-test");
let root = "";
let host: Host;
/** The files the fake GitHub serves, by URL. */
let served: Map<string, Buffer>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "update-test-"));
  for (const name of ["release", "stranger"])
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(root, name),
    ]);
  served = new Map();
  host = {
    versions: join(root, "opt"),
    data: home,
    backups: join(root, "backups"),
    channelFile: join(root, "channel"),
    get: async (url) => {
      const body = served.get(url);
      if (body === undefined) throw new Error(`${url}: 404`);
      return body;
    },
    stop: async () => {},
    publicKey: readFileSync(join(root, "release.pub"), "utf8"),
    log: () => {},
  };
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
    `#!/bin/sh\nset -e\nhere=$(cd "$(dirname "$0")" && pwd)\nif [ "$here" != "${host.versions}/${number}" ]; then rm -rf "${host.versions}/${number}"; cp -R "$here" "${host.versions}/${number}"; fi\nln -sfn "${host.versions}/${number}" "${host.versions}/current"\ntouch "${host.versions}/${number}/ran"\n${then}\n`,
  );
  chmodSync(installer, 0o755);
}

function installed(number: string) {
  version(join(host.versions, number), number);
  symlinkSync(join(host.versions, number), join(host.versions, "current"));
}

/** Publishes release `number`, whose installer ends with `then`, signed by `signer`. */
function publish(number: string, then = "exit 0", signer = "release") {
  const name = `yourterms-host-${number}-linux-x64`;
  const build = join(root, "build");
  version(join(build, name), number, then);
  execFileSync("tar", ["czf", `${name}.tar.gz`, name], { cwd: build });
  const archive = readFileSync(join(build, `${name}.tar.gz`));
  const sums = join(build, "SHA256SUMS");
  writeFileSync(
    sums,
    `${execFileSync("sha256sum", [`${name}.tar.gz`], { cwd: build })}`,
  );
  execFileSync("ssh-keygen", [
    "-q",
    "-Y",
    "sign",
    "-f",
    join(root, signer),
    "-n",
    "yourterms-release",
    sums,
  ]);
  const base = `https://github.com/yourterms/yourterms/releases/download/v${number}`;
  served.set(`${base}/${name}.tar.gz`, archive);
  served.set(`${base}/SHA256SUMS`, readFileSync(sums));
  served.set(`${base}/SHA256SUMS.sig`, readFileSync(`${sums}.sig`));
  rmSync(build, { recursive: true });
}

const current = () => realpathSync(join(host.versions, "current"));

test("an update with a turn in flight lets it finish, backs up the data with it, and switches", async () => {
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
  publish("2027.1.2");

  expect(await update(host, { version: "2027.1.2", tag: "v2027.1.2" })).toBe(
    true,
  );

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
});

test("a new version that does not start is rolled back, with the data as it was before", async () => {
  writeFileSync(join(home, "runner.db"), "version 1 data");
  const stops = vi.fn(async () => {});
  host.stop = stops;
  // It changes the data, as a newer schema's start would, before it fails.
  publish("2027.1.2", `echo "version 2 data" > "${home}/runner.db"\nexit 1`);

  expect(await update(host, { version: "2027.1.2", tag: "v2027.1.2" })).toBe(
    false,
  );

  expect(current()).toBe(join(host.versions, "2027.1.1"));
  expect(existsSync(join(current(), "ran"))).toBe(true);
  expect(readFileSync(join(home, "runner.db"), "utf8")).toBe("version 1 data");
  expect(stops).toHaveBeenCalledTimes(2);
});

test("a backup that fails starts the host again as it was, and stops the update", async () => {
  publish("2027.1.2");
  writeFileSync(host.backups, "not a folder");

  await expect(
    update(host, { version: "2027.1.2", tag: "v2027.1.2" }),
  ).rejects.toThrow();

  expect(current()).toBe(join(host.versions, "2027.1.1"));
  expect(existsSync(join(current(), "ran"))).toBe(true);
  expect(existsSync(join(host.versions, "2027.1.2"))).toBe(false);
});

test("a download the release key did not vouch for changes nothing", async () => {
  const stops = vi.fn(async () => {});
  host.stop = stops;
  const release = { version: "2027.1.2", tag: "v2027.1.2" };
  publish("2027.1.2", "exit 0", "stranger");
  await expect(update(host, release)).rejects.toThrow(
    "not the release key's signature",
  );

  publish("2027.1.2");
  const archive =
    "https://github.com/yourterms/yourterms/releases/download/v2027.1.2/yourterms-host-2027.1.2-linux-x64.tar.gz";
  served.set(
    archive,
    Buffer.concat([served.get(archive) ?? Buffer.alloc(0), Buffer.from("x")]),
  );
  await expect(update(host, release)).rejects.toThrow(
    "not the file the signed list gives",
  );

  expect(stops).not.toHaveBeenCalled();
  expect(current()).toBe(join(host.versions, "2027.1.1"));
});

test("Stable takes GitHub's latest release, Latest the newest published one, and neither an older one", async () => {
  const api = "https://api.github.com/repos/yourterms/yourterms/releases";
  const list = (...tags: string[]) =>
    Buffer.from(JSON.stringify(tags.map((tag_name) => ({ tag_name }))));
  served.set(
    `${api}/latest`,
    Buffer.from(JSON.stringify({ tag_name: "v2027.1.2" })),
  );
  served.set(
    `${api}?per_page=30`,
    list("v2027.1.10", "v2027.1.2", "v2026.12.4"),
  );
  expect(await newerRelease(host)).toEqual({
    version: "2027.1.2",
    tag: "v2027.1.2",
  });

  writeFileSync(host.channelFile, "latest\n");
  expect(await newerRelease(host)).toEqual({
    version: "2027.1.10",
    tag: "v2027.1.10",
  });

  served.set(`${api}?per_page=30`, list("v2027.1.1", "v2026.12.4", "nightly"));
  expect(await newerRelease(host)).toBeNull();

  writeFileSync(host.channelFile, "beta\n");
  await expect(newerRelease(host)).rejects.toThrow(
    'says "beta"; write latest or stable',
  );
});
