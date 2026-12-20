// The Mac app's update on a real Mac (docs/releasing.md#installing-on-macos), which only macOS's
// ditto, codesign, renames and Electron's relaunch can show: it builds the app twice from this
// checkout, as version A and version B, installs A in an Applications folder of its own and lets
// it update itself to B, served by a local stand-in for GitHub with a throwaway Stable key built in
// for the real one, as the updater's tests put theirs; then once more with a B whose bundle was
// changed after signing, which A must refuse while it keeps running. `just desktop-mac-update`
// runs it, on an Apple silicon Mac; the full tier's macos-app job does. The checkout's files it
// changes for the builds are put back when it ends.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const out = path.join(root, "apps/desktop/out");
const [A, B] = ["2027.1.1", "2027.1.2"];
const zipName = `YourTerms-${B}-mac-arm64.zip`;
const work = mkdtempSync(path.join(tmpdir(), "mac-update-"));

const run = (command: string, args: string[]) =>
  execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const log = (line: string) => console.log(`mac-update: ${line}`);
const seconds = (since: number) =>
  `${((Date.now() - since) / 1000).toFixed(1)} s`;

/** Waits until `ready` returns a value, trying every half second for `limit` seconds. */
async function until<T>(
  what: string,
  limit: number,
  ready: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  for (const end = Date.now() + limit * 1000; Date.now() < end; ) {
    const value = await ready();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${what} did not happen within ${limit} s`);
}

// The stand-in for GitHub: Stable's request for the release GitHub marks latest, and its files.
let release: { json: object; files: Map<string, Buffer> } | null = null;
const server = createServer((request, response) => {
  if (request.url === "/releases/latest" && release) {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(release.json));
    return;
  }
  const file = release?.files.get(request.url ?? "");
  response.statusCode = file ? 200 : 404;
  response.end(file);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const key = path.join(work, "stable");
run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);

/** Offers B from the stand-in with `zip` as its Mac file, its list signed with the throwaway key. */
function offer(zip: Buffer): void {
  const sums = path.join(work, "SHA256SUMS");
  writeFileSync(
    sums,
    `${createHash("sha256").update(zip).digest("hex")}  ${zipName}\n`,
  );
  rmSync(`${sums}.sig`, { force: true });
  run("ssh-keygen", [
    "-q",
    "-Y",
    "sign",
    "-f",
    key,
    "-n",
    "yourterms-stable",
    sums,
  ]);
  const signature = readFileSync(`${sums}.sig`, "utf8");
  const assets = [zipName, "SHA256SUMS"].map((name) => ({
    name,
    browser_download_url: `${base}/files/${name}`,
  }));
  release = {
    json: {
      tag_name: `v${B}`,
      draft: false,
      prerelease: false,
      body: `A test release.\n\n### Stable signature\n\n\`\`\`\n${signature}\`\`\`\n`,
      assets,
    },
    files: new Map([
      [`/files/${zipName}`, zip],
      ["/files/SHA256SUMS", readFileSync(sums)],
    ]),
  };
}

/** Starts the app installed in `applications` on `profile`, with Chromium's debugging endpoint. */
function launch(applications: string, profile: string): ChildProcess {
  return spawn(
    path.join(applications, "YourTerms.app/Contents/MacOS/YourTerms"),
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      `--log-net-log=${profile}.netlog.json`,
    ],
    { stdio: "inherit" },
  );
}

/** The debugging address of the window of the app on `profile`, once it runs `version`. */
function windowOf(profile: string, version: string): Promise<string> {
  return until(`YourTerms ${version} opening its window`, 90, async () => {
    try {
      const port = readFileSync(
        path.join(profile, "DevToolsActivePort"),
        "utf8",
      ).split("\n")[0];
      const about = await (
        await fetch(`http://127.0.0.1:${port}/json/version`)
      ).text();
      if (!about.includes(` YourTerms/${version} `)) return undefined;
      const pages = (await (
        await fetch(`http://127.0.0.1:${port}/json/list`)
      ).json()) as {
        url: string;
        webSocketDebuggerUrl: string;
      }[];
      return pages.find((page) => page.url.includes("/main_window/index.html"))
        ?.webSocketDebuggerUrl;
    } catch {
      return undefined; // not started yet, or the old version going away
    }
  });
}

/** Evaluates `expression` in the window, awaiting the promise it gives, and returns its value. */
async function evaluate(window: string, expression: string): Promise<unknown> {
  const socket = new WebSocket(window);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const answer = new Promise<string>((resolve) => {
    socket.onmessage = (event) => resolve(String(event.data));
  });
  socket.send(
    JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression, awaitPromise: true, returnByValue: true },
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer in 120 s to ${expression}`)),
      120_000,
    );
  });
  const { result } = JSON.parse(await Promise.race([answer, timeout]));
  clearTimeout(timer);
  socket.close();
  if (result.exceptionDetails)
    throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

/** The update's status, once the window's `window.updates` reports a settled one in `states`. */
const settledStatus = (window: string, states: string[]) =>
  evaluate(
    window,
    `new Promise((resolve) => window.updates.onChange((updates) => {
      if (!updates.checking && ${JSON.stringify(states)}.includes(updates.status.state))
        resolve(updates.status);
    }))`,
  );

const info = (bundle: string, key: string) =>
  run("plutil", [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    path.join(bundle, "Contents/Info.plist"),
  ]).trim();

/** A fresh Applications folder with A installed, and a fresh profile, for one update. */
function installA(name: string) {
  const applications = path.join(work, name, "Applications");
  mkdirSync(applications, { recursive: true });
  run("ditto", [
    path.join(work, "A/YourTerms.app"),
    path.join(applications, "YourTerms.app"),
  ]);
  return { applications, profile: path.join(work, name, "profile") };
}

/** Lets A in `applications` update itself to the offered B, by the member's consent. */
async function updateA(applications: string, profile: string) {
  const app = launch(applications, profile);
  const window = await windowOf(profile, A);
  expect(await settledStatus(window, ["available"]), {
    state: "available",
    version: B,
  });
  await evaluate(window, `window.updates.install(${JSON.stringify(B)})`);
  return app;
}

function expect(actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted))
    throw new Error(
      `got ${JSON.stringify(actual)}, wanted ${JSON.stringify(wanted)}`,
    );
}

// The files the builds change: each app's version, the Stable key, and the release list's address.
const changed = [
  "packages/protocol/src/release-key.json",
  "apps/desktop/src/main/updates.ts",
  ...readdirSync(path.join(root, "apps")).map(
    (app) => `apps/${app}/package.json`,
  ),
].filter((file) => existsSync(path.join(root, file)));
const saved = new Map(
  changed.map((file) => [file, readFileSync(path.join(root, file))]),
);
const started: ChildProcess[] = [];
try {
  writeFileSync(
    path.join(root, "packages/protocol/src/release-key.json"),
    `${JSON.stringify({ latest: [], stable: [readFileSync(`${key}.pub`, "utf8").trim()] })}\n`,
  );
  const updater = path.join(root, "apps/desktop/src/main/updates.ts");
  const github = "https://api.github.com/repos/yourterms/yourterms/releases";
  const source = readFileSync(updater, "utf8");
  if (!source.includes(github))
    throw new Error(`updates.ts no longer reads ${github}`);
  writeFileSync(updater, source.replace(github, `${base}/releases`));

  for (const version of [A, B]) {
    const since = Date.now();
    run("python3", ["scripts/version.py", "stamp", version]);
    execFileSync("just", ["desktop-dmg"], { cwd: root, stdio: "inherit" });
    run("ditto", [
      path.join(out, "YourTerms-darwin-arm64/YourTerms.app"),
      path.join(work, version === A ? "A" : "B", "YourTerms.app"),
    ]);
    log(`built ${version} in ${seconds(since)}`);
  }
  const zip = readFileSync(path.join(out, zipName));
  log(`${zipName}: ${(zip.length / 1e6).toFixed(0)} MB`);

  // A updates itself to B: the app that comes up is B, in A's place, and nothing else is left.
  offer(zip);
  const first = installA("good");
  const bundle = path.join(first.applications, "YourTerms.app");
  const since = Date.now();
  const appA = await updateA(first.applications, first.profile);
  started.push(appA);
  const windowB = await windowOf(first.profile, B);
  log(
    `A gave its place to B, which opened its window, ${seconds(since)} after Update now`,
  );
  expect(appA.exitCode !== null || appA.signalCode !== null, true);
  expect(info(bundle, "CFBundleShortVersionString"), B);
  run("codesign", ["--verify", "--deep", "--strict", bundle]);
  // A file the app downloads itself carries no quarantine, so macOS asks nothing of the new version.
  expect(run("xattr", [bundle]).includes("com.apple.quarantine"), false);
  await until("the old bundle being removed", 30, () =>
    readdirSync(first.applications).join() === "YourTerms.app"
      ? true
      : undefined,
  ).catch(async (error) => {
    // What is left, and what the app that came up says of itself, to tell why.
    log(
      run("ls", ["-laR", first.applications])
        .split("\n")
        .slice(0, 40)
        .join("\n"),
    );
    log(
      run("ps", ["-axo", "pid,args"])
        .split("\n")
        .filter((line) => line.includes(work))
        .join("\n"),
    );
    log(
      JSON.stringify(
        await settledStatus(windowB, ["current", "failed", "available"]),
      ),
    );
    log(
      JSON.stringify(
        await evaluate(
          windowB,
          "new Promise((resolve) => window.updates.onChange(resolve))",
        ),
      ),
    );
    throw error;
  });
  // B confirms it is the version A installed: nothing failed, nothing newer on offer.
  const statusB = await settledStatus(windowB, ["current", "failed"]);
  if (JSON.stringify(statusB) !== JSON.stringify({ state: "current" })) {
    log(`B's first status: ${JSON.stringify(statusB)}`);
    const text = readFileSync(`${first.profile}.netlog.json`, "utf8").trimEnd();
    const netlog = JSON.parse(
      text.endsWith("]}") ? text : `${text.replace(/,$/, "")}]}`,
    ) as {
      constants: {
        logEventTypes: Record<string, number>;
        logSourceType: Record<string, number>;
      };
      events: {
        type: number;
        phase: number;
        time: string;
        source: { id: number; type: number };
        params?: unknown;
      }[];
    };
    const typeName = Object.fromEntries(
      Object.entries(netlog.constants.logEventTypes).map(([k, v]) => [v, k]),
    );
    const sourceName = Object.fromEntries(
      Object.entries(netlog.constants.logSourceType).map(([k, v]) => [v, k]),
    );
    const start = netlog.events.find((event) =>
      JSON.stringify(event.params ?? "").includes("releases/latest"),
    );
    for (const event of netlog.events
      .filter((each) => Number(each.time) >= Number(start?.time ?? 0))
      .slice(0, 80))
      log(
        `${event.time} ${sourceName[event.source.type]}#${event.source.id} ${typeName[event.type]} ${event.phase} ${JSON.stringify(event.params ?? "").slice(0, 200)}`,
      );
    log(
      `the stand-in answers the script: ${(await fetch(`${base}/releases/latest`)).status}`,
    );
    log(run("lsof", ["-nP", `-iTCP:${new URL(base).port}`]));
    await evaluate(windowB, "window.updates.check()");
    log(
      `B's status after another check: ${JSON.stringify(await settledStatus(windowB, ["current", "failed"]))}`,
    );
  }
  expect(statusB, { state: "current" });

  // A refuses a B whose bundle was changed after signing, and keeps running as A.
  const damaged = path.join(work, "damaged");
  run("ditto", [
    path.join(work, "B/YourTerms.app"),
    path.join(damaged, "YourTerms.app"),
  ]);
  writeFileSync(
    path.join(damaged, "YourTerms.app/Contents/Resources/added"),
    "not signed",
  );
  run("ditto", [
    "-c",
    "-k",
    "--keepParent",
    path.join(damaged, "YourTerms.app"),
    `${damaged}.zip`,
  ]);
  offer(readFileSync(`${damaged}.zip`));
  const second = installA("damaged");
  const kept = await updateA(second.applications, second.profile);
  started.push(kept);
  const windowA = await windowOf(second.profile, A);
  expect(await settledStatus(windowA, ["failed"]), {
    state: "failed",
    version: B,
    reason: "install",
  });
  expect(kept.exitCode, null);
  expect(
    info(
      path.join(second.applications, "YourTerms.app"),
      "CFBundleShortVersionString",
    ),
    A,
  );
  expect(readdirSync(second.applications), ["YourTerms.app"]);
  log("A refused the damaged B and kept running");
} finally {
  for (const [file, bytes] of saved)
    writeFileSync(path.join(root, file), bytes);
  for (const app of started) app.kill();
  // B was started by Electron's relauncher, not by this script: found by its own profile.
  try {
    for (const pid of run("pgrep", ["-f", work]).split("\n").filter(Boolean))
      process.kill(Number(pid));
  } catch {
    // pgrep exits 1 when nothing matches
  }
  server.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
