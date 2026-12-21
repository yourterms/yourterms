// The Mac app's update on a real Mac (docs/releasing.md#the-macos-app), which only macOS's code
// signing and Electron's built-in updater, Squirrel.Mac, can show. It builds the app twice from this
// checkout, as version A and version B, with a throwaway Stable key built in for the real one and
// a local stand-in for GitHub, and signs both as a release is signed, hardened runtime and all,
// with one throwaway code-signing certificate made here, not Apple's; C is B signed with another.
// Each case starts from A in an Applications folder of its own, on the app's own profile:
//
// 0. A copy that cannot update says why: from its read-only disk image, in a folder this account
//    cannot write, and signed ad hoc.
// 1. A downloads B by itself and stays open a minute: no feed and no ShipIt job appear, as nothing
//    of the built-in updater runs before the member's click; quit and opened again, it is still A.
// 2. The member clicks the rail's Restart to update: B comes up in A's place, on A's profile.
// 3. A downloads C, which another certificate signed: the click fails with Squirrel.Mac's code
//    signature error, A stays, and quit and opened again, it is still A.
// 4. A gets B ready, but a file attached meanwhile stops the restart; ShipIt's request is then
//    removed, so Squirrel.Mac refuses the restart on a later turn: the app hears that refusal, and
//    A, whose windows Electron closed for the restart, shows the failure once opened again.
//
// `just desktop-mac-update` runs it, on an Apple silicon Mac in CI only, where CI is "true",
// because it adds a keychain to the user's search list and replaces the user's own app profile;
// it refuses an account that already holds that profile. The full tier's macos-app job runs it
// (docs/testing.md#tiers-and-time-limits). The checkout's files it changes for the builds are put
// back when it ends.
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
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
import { homedir, tmpdir } from "node:os";
import path from "node:path";

if (process.env.CI !== "true")
  throw new Error("mac-update runs in CI only, where CI is true");
const root = path.resolve(import.meta.dirname, "../../..");
const out = path.join(root, "apps/desktop/out");
const [A, B] = ["2027.1.1", "2027.1.2"];
const zipName = `YourTerms-${B}-mac-arm64.zip`;
const work = mkdtempSync(path.join(tmpdir(), "mac-update-"));
/** The app's own profile, where a relaunched app finds its data: Squirrel.Mac starts it with no arguments. */
const profile = path.join(homedir(), "Library/Application Support/YourTerms");
/** Where Squirrel.Mac unpacks an update and leaves ShipIt's request, and the name of ShipIt's job. */
const shipItJob = "be.yourterms.desktop.ShipIt";
const shipIt = path.join(homedir(), "Library/Caches", shipItJob);
for (const left of [profile, shipIt])
  if (existsSync(left))
    throw new Error(
      `${left} exists: mac-update replaces it, so it runs only on an account that holds none`,
    );

const run = (command: string, args: string[], cwd = root) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const log = (line: string) => console.log(`mac-update: ${line}`);
const build = (args: string[]) =>
  execFileSync("just", args, { cwd: root, stdio: "inherit" });
const seconds = (since: number) =>
  `${((Date.now() - since) / 1000).toFixed(1)} s`;

function expect(actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted))
    throw new Error(
      `got ${JSON.stringify(actual)}, wanted ${JSON.stringify(wanted)}`,
    );
}

/** Waits until `ready` returns a value, trying every `every` ms for `limit` seconds. */
async function until<T>(
  what: string,
  limit: number,
  ready: () => Promise<T | undefined> | T | undefined,
  every = 500,
): Promise<T> {
  for (const end = Date.now() + limit * 1000; Date.now() < end; ) {
    const value = await ready();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, every));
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
  release = {
    json: {
      tag_name: `v${B}`,
      draft: false,
      prerelease: false,
      body: `A test release.\n\n### Stable signature\n\n\`\`\`\n${signature}\`\`\`\n`,
      assets: [
        { name: zipName, size: zip.length },
        { name: "SHA256SUMS", size: readFileSync(sums).length },
      ].map((asset) => ({
        ...asset,
        browser_download_url: `${base}/files/${asset.name}`,
      })),
    },
    files: new Map([
      [`/files/${zipName}`, zip],
      ["/files/SHA256SUMS", readFileSync(sums)],
    ]),
  };
}

/**
 * A keychain holding a throwaway code-signing identity named `name`, in the user's search list;
 * returns its SHA-1, by which codesign takes it though nothing trusts it.
 */
function identity(name: string): string {
  const folder = path.join(work, `identity-${name.replace(/\W/g, "")}`);
  mkdirSync(folder);
  writeFileSync(
    path.join(folder, "openssl.cnf"),
    `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=${name}\n[ext]\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\nbasicConstraints=critical,CA:false\n`,
  );
  const inFolder = (command: string, args: string[]) =>
    run(command, args, folder);
  inFolder("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-keyout",
    "key.pem",
    "-out",
    "cert.pem",
    "-config",
    "openssl.cnf",
  ]);
  inFolder("openssl", [
    "pkcs12",
    "-export",
    "-out",
    "id.p12",
    "-inkey",
    "key.pem",
    "-in",
    "cert.pem",
    "-passout",
    "pass:test",
    "-keypbe",
    "PBE-SHA1-3DES",
    "-certpbe",
    "PBE-SHA1-3DES",
    "-macalg",
    "sha1",
  ]);
  const keychain = path.join(folder, "test.keychain-db");
  inFolder("security", ["create-keychain", "-p", "test", keychain]);
  inFolder("security", ["set-keychain-settings", keychain]);
  inFolder("security", ["unlock-keychain", "-p", "test", keychain]);
  inFolder("security", [
    "import",
    "id.p12",
    "-k",
    keychain,
    "-P",
    "test",
    "-T",
    "/usr/bin/codesign",
  ]);
  inFolder("security", [
    "set-key-partition-list",
    "-S",
    "apple-tool:,apple:",
    "-s",
    "-k",
    "test",
    keychain,
  ]);
  const listed = inFolder("security", ["list-keychains", "-d", "user"])
    .split("\n")
    .map((each) => each.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  inFolder("security", [
    "list-keychains",
    "-d",
    "user",
    "-s",
    keychain,
    ...listed,
  ]);
  return (
    inFolder("openssl", [
      "x509",
      "-in",
      "cert.pem",
      "-noout",
      "-fingerprint",
      "-sha1",
    ])
      .split("=")[1]
      ?.replace(/:/g, "")
      .trim() ?? ""
  );
}

/** The app as signed now in `out`, copied to `as`, with its zip. */
function keep(as: string, version: string) {
  const folder = path.join(work, as);
  run("ditto", [
    path.join(out, "YourTerms-darwin-arm64/YourTerms.app"),
    path.join(folder, "YourTerms.app"),
  ]);
  return {
    bundle: path.join(folder, "YourTerms.app"),
    zip: readFileSync(path.join(out, `YourTerms-${version}-mac-arm64.zip`)),
  };
}

/** The version installed at `bundle`, or undefined while ShipIt has moved one app out and not yet the other in. */
function versionAt(bundle: string): string | undefined {
  try {
    return info(bundle, "CFBundleShortVersionString");
  } catch {
    return undefined;
  }
}

/**
 * Watches, every 200 ms until `stop`, for any sign of the built-in updater's work: a feed folder in
 * the app's Updates folder, which the app makes before it gives Squirrel.Mac the feed's address;
 * something Squirrel.Mac unpacked or ShipIt's request in its cache; or ShipIt's job. `stop` says
 * what it saw, or null.
 */
function watchHandOver(): { stop: () => string | null } {
  let seen: string | null = null;
  const look = () => {
    const updates = path.join(profile, "Updates");
    const feed = existsSync(updates)
      ? readdirSync(updates).find((name) => name.startsWith("feed-"))
      : undefined;
    const cached = existsSync(shipIt) ? readdirSync(shipIt) : [];
    if (feed) seen ??= `the feed ${feed}`;
    else if (cached.length) seen ??= `${cached.join(", ")} in ShipIt's cache`;
    else if (spawnSync("launchctl", ["list", shipItJob]).status === 0)
      seen ??= `the job ${shipItJob}`;
  };
  look();
  const timer = setInterval(look, 200);
  return {
    stop: () => {
      clearInterval(timer);
      look();
      return seen;
    },
  };
}

/** The entitlements each piece of the app at `bundle` was signed with, by its path in the bundle. */
function entitlements(bundle: string): Record<string, string[]> {
  const pieces = [
    bundle,
    ...readdirSync(path.join(bundle, "Contents/Frameworks"))
      .filter((name) => name.endsWith(".app"))
      .map((name) => path.join(bundle, "Contents/Frameworks", name)),
  ];
  return Object.fromEntries(
    pieces.map((piece) => [
      path.relative(bundle, piece) || ".",
      [
        ...run("codesign", [
          "-d",
          "--entitlements",
          "-",
          "--xml",
          piece,
        ]).matchAll(/<key>([^<]+)<\/key>/g),
      ].map((match) => match[1] ?? ""),
    ]),
  );
}

const info = (bundle: string, key: string) =>
  run("plutil", [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    path.join(bundle, "Contents/Info.plist"),
  ]).trim();

/** The debugging address of the app's window, once it runs `version`. */
function windowOf(version: string): Promise<string> {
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
      return undefined; // not started yet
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
      () => reject(new Error(`no answer in 400 s to ${expression}`)),
      400_000,
    );
  });
  const { result } = JSON.parse(await Promise.race([answer, timeout]));
  clearTimeout(timer);
  socket.close();
  if (result.exceptionDetails)
    throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

/** The update's status, once the window reports a settled one in `states`; says the last one when not. */
async function settledStatus(window: string, states: string[]) {
  let last: unknown = null;
  return until(
    `a status in ${states.join(" or ")}`,
    400,
    async () => {
      const updates = (await evaluate(
        window,
        "new Promise((resolve) => { const stop = window.updates.onChange((updates) => { stop(); resolve(updates); }); })",
      )) as {
        checking: boolean;
        status: { state: string; version?: string; reason?: string };
      };
      last = updates;
      return !updates.checking && states.includes(updates.status.state)
        ? updates.status
        : undefined;
    },
    2000,
  ).catch((error: Error) => {
    throw new Error(
      `${error.message}; the window last showed ${JSON.stringify(last)}`,
    );
  });
}

/** Clicks the rail's Restart to update to B, as the member does; returns the time. */
async function restartToUpdate(window: string): Promise<number> {
  const name = `Restart to update to ${B}`;
  const clicked = await evaluate(
    window,
    `(() => {
      const rail = document.querySelector('nav[aria-label="Main"]');
      const button = rail && [...rail.querySelectorAll("button")].find(
        (each) => each.getAttribute("aria-label") === ${JSON.stringify(name)});
      button?.click();
      return Boolean(button);
    })()`,
  );
  if (!clicked) throw new Error(`no "${name}" on the rail`);
  return Date.now();
}

/** The process IDs of the app at `bundle` that run now. */
function running(bundle: string): number[] {
  const executable = path.join(bundle, "Contents/MacOS/YourTerms");
  return run("ps", ["-axo", "pid=,comm="])
    .split("\n")
    .map((line) => line.trim().split(/\s+(.*)/))
    .filter(
      ([, command]) => command === executable || command?.endsWith(executable),
    )
    .map(([pid]) => Number(pid));
}

/** A fresh Applications folder with A installed, a fresh profile, and A started on it. */
function startA(name: string, a: string) {
  const applications = path.join(work, name, "Applications");
  mkdirSync(applications, { recursive: true });
  const bundle = path.join(applications, "YourTerms.app");
  run("ditto", [a, bundle]);
  rmSync(profile, { recursive: true, force: true });
  return { bundle, app: launch(bundle) };
}

/** What the apps started here wrote to standard error, which they also pass on to this one's. */
let appErrors = "";

/**
 * Starts the app at `bundle` on its own profile, with Chromium's debugging endpoint and an agent
 * host's address that no host answers, so the window shows its agents view and the rail.
 */
function launch(bundle: string): ChildProcess {
  const app = spawn(
    path.join(bundle, "Contents/MacOS/YourTerms"),
    ["--remote-debugging-port=0", "--host=127.0.0.1:9"],
    { stdio: ["ignore", "inherit", "pipe"] },
  );
  app.stderr?.on("data", (chunk: Buffer) => {
    appErrors += chunk.toString();
    process.stderr.write(chunk);
  });
  return app;
}

/** Why the app in `window` says it does not update itself, or null. */
const unsupportedIn = (window: string) =>
  evaluate(
    window,
    "new Promise((resolve) => { const stop = window.updates.onChange((updates) => { stop(); resolve(updates.unsupported); }); })",
  );

/** Quits `app` as the system asks an app to, and waits until it has ended. */
async function quit(app: ChildProcess): Promise<void> {
  app.kill("SIGTERM");
  await ended(app);
}

const ended = (app: ChildProcess) =>
  app.exitCode !== null || app.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => app.once("exit", () => resolve()));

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

  const one = identity("YourTerms Test One");
  const other = identity("YourTerms Test Two");
  const built: Record<string, { bundle: string; zip: Buffer }> = {};
  for (const version of [A, B]) {
    const since = Date.now();
    run("python3", ["scripts/version.py", "stamp", version]);
    build(["desktop-mac-package"]);
    build(["desktop-mac-sign", one, "none"]);
    built[version] = keep(version, version);
    log(`built and signed ${version} in ${seconds(since)}`);
  }
  // C: B's version signed with the other certificate.
  build(["desktop-mac-sign", other, "none"]);
  const c = keep("C", B);
  const a = built[A] as { bundle: string; zip: Buffer };
  const b = built[B] as { bundle: string; zip: Buffer };
  log(
    `A's designated requirement: ${run("codesign", ["-d", "-r-", a.bundle]).trim()}`,
  );
  log(
    `signature of A: ${run("bash", [
      "-c",
      `codesign -dvv "${a.bundle}" 2>&1 | grep -E "Authority|TeamIdentifier|flags|Timestamp"`,
    ])
      .trim()
      .replace(/\n/g, "; ")}`,
  );
  // B meets A's requirement, C does not: the check Squirrel.Mac makes.
  const requirement = run("codesign", ["-d", "-r-", a.bundle])
    .replace(/^.*designated => /s, "")
    .trim();
  run("codesign", [
    "--verify",
    "--deep",
    "--strict",
    "-R",
    `=${requirement}`,
    b.bundle,
  ]);
  let refused = false;
  try {
    run("codesign", [
      "--verify",
      "--deep",
      "--strict",
      "-R",
      `=${requirement}`,
      c.bundle,
    ]);
  } catch {
    refused = true;
  }
  expect(refused, true);
  log(
    "B meets A's designated requirement; C, signed with another certificate, does not",
  );
  // The hardened runtime with JIT alone, for the app and each of its helpers.
  const granted = entitlements(b.bundle);
  for (const [piece, keys] of Object.entries(granted))
    if (JSON.stringify(keys) !== '["com.apple.security.cs.allow-jit"]')
      throw new Error(`${piece} is signed with ${JSON.stringify(keys)}`);
  log(`signed with JIT alone: ${Object.keys(granted).join(", ")}`);

  // 0. Each copy that cannot update says why.
  const image = path.join(out, `YourTerms-${A}-arm64.dmg`);
  const volume = path.join(work, "volume");
  run("hdiutil", [
    "attach",
    "-nobrowse",
    "-readonly",
    "-mountpoint",
    volume,
    image,
  ]);
  const locked = path.join(work, "locked", "Applications");
  mkdirSync(locked, { recursive: true });
  run("ditto", [a.bundle, path.join(locked, "YourTerms.app")]);
  run("chmod", ["0555", locked]);
  const adHoc = path.join(work, "adhoc", "YourTerms.app");
  run("ditto", [a.bundle, adHoc]);
  run("codesign", ["--force", "--deep", "--sign", "-", adHoc]);
  for (const [bundle, reason] of [
    [path.join(volume, "YourTerms.app"), "readOnly"],
    [path.join(locked, "YourTerms.app"), "notWritable"],
    [adHoc, "unsigned"],
  ] as const) {
    rmSync(profile, { recursive: true, force: true });
    const app = launch(bundle);
    started.push(app);
    expect(await unsupportedIn(await windowOf(A)), reason);
    await quit(app);
    log(`A ${path.relative(work, bundle)} does not update itself: ${reason}`);
  }
  run("hdiutil", ["detach", volume]);

  // 1. A downloads B by itself and stays open; nothing of the built-in updater runs before the
  // member's click, the half-minute looks for an automatic restart included, and quit and opened
  // again it is still A.
  offer(b.zip);
  const quiet = startA("quit", a.bundle);
  started.push(quiet.app);
  let window = await windowOf(A);
  const watched = watchHandOver();
  const ready = await settledStatus(window, ["ready", "failed"]);
  expect([ready.state, ready.version], ["ready", B]);
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  expect(quiet.app.exitCode, null);
  await quit(quiet.app);
  expect(watched.stop(), null);
  expect(info(quiet.bundle, "CFBundleShortVersionString"), A);
  const again = launch(quiet.bundle);
  started.push(again);
  window = await windowOf(A);
  expect(info(quiet.bundle, "CFBundleShortVersionString"), A);
  log(
    "A, open a minute with B ready, made no feed and no ShipIt job, and quit and opened again as A",
  );
  await quit(again);

  // 2. The member's click: B comes up in A's place, on A's profile, as macOS starts it.
  const good = startA("update", a.bundle);
  started.push(good.app);
  window = await windowOf(A);
  expect((await settledStatus(window, ["ready", "failed"])).state, "ready");
  // What case 1 watches for does show here, after the click.
  const handing = watchHandOver();
  const clicked = await restartToUpdate(window);
  await until("A quitting for the update", 120, () =>
    good.app.exitCode !== null || good.app.signalCode !== null
      ? true
      : undefined,
  );
  await until("B in A's place", 120, () =>
    versionAt(good.bundle) === B ? true : undefined,
  );
  const handed = handing.stop();
  if (!handed) throw new Error("the hand-over to B showed nothing to watch");
  log(`the hand-over showed ${handed}`);
  await until("B running", 120, () =>
    running(good.bundle).length ? true : undefined,
  );
  log(`B came up in A's place ${seconds(clicked)} after Restart to update`);
  run("codesign", [
    "--verify",
    "--deep",
    "--strict",
    "-R",
    `=${requirement}`,
    good.bundle,
  ]);
  // B's start, on A's profile, cleared the version A recorded as it handed over.
  await until("B clearing the version A recorded", 60, () =>
    JSON.parse(readFileSync(path.join(profile, "updates.json"), "utf8"))
      .unresolved.length === 0
      ? true
      : undefined,
  );
  for (const pid of running(good.bundle)) process.kill(pid, "SIGKILL");
  await until("B quitting", 30, () =>
    running(good.bundle).length ? undefined : true,
  );

  // 3. C, which another certificate signed: A downloads it, the click fails, and A stays.
  offer(c.zip);
  const refusing = startA("other", a.bundle);
  started.push(refusing.app);
  window = await windowOf(A);
  expect((await settledStatus(window, ["ready", "failed"])).state, "ready");
  const errorsBefore = appErrors.length;
  await restartToUpdate(window);
  const failed = await settledStatus(window, ["failed"]);
  expect([failed.state, failed.version], ["failed", B]);
  expect(refusing.app.exitCode, null);
  expect(info(refusing.bundle, "CFBundleShortVersionString"), A);
  // Squirrel.Mac's own refusal: C does not meet A's designated requirement.
  const refusal = appErrors
    .slice(errorsBefore)
    .match(
      /could not get it ready[^\n]*did not pass validation[^\n]*\n\s*code: (-?\d+),\n\s*domain: '(\w+)'/,
    );
  expect([refusal?.[1], refusal?.[2]], ["-1", "SQRLCodeSignatureErrorDomain"]);
  await quit(refusing.app);
  const reopened = launch(refusing.bundle);
  started.push(reopened);
  await windowOf(A);
  expect(info(refusing.bundle, "CFBundleShortVersionString"), A);
  log(
    `A refused C with SQRLCodeSignatureErrorDomain -1: ${JSON.stringify(failed)}; quit and opened again as A`,
  );
  await quit(reopened);

  // 4. A refusal that Squirrel.Mac sends after quitAndInstall has returned, as when it cannot
  // read or save ShipIt's request: the update fails with Try again, and A keeps running.
  offer(b.zip);
  const late = startA("late", a.bundle);
  started.push(late.app);
  window = await windowOf(A);
  expect((await settledStatus(window, ["ready", "failed"])).state, "ready");
  await restartToUpdate(window);
  // As a file attached while the update gets ready: the restart waits and asks.
  await evaluate(window, "window.updates.setFilesHeld(true)");
  await until("the question before the restart", 120, () =>
    evaluate(
      window,
      `[...document.querySelectorAll('[role="dialog"]')].some((each) => each.textContent.includes("Restart to update?"))`,
    ).then((asked) => (asked ? true : undefined)),
  );
  const request = path.join(shipIt, "ShipItState.plist");
  await until("ShipIt's request", 60, () =>
    existsSync(request) ? true : undefined,
  );
  rmSync(request);
  const errorsAt = appErrors.length;
  const confirmed = await evaluate(
    window,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].find((each) => each.textContent.includes("Restart to update?"));
      const button = dialog && [...dialog.querySelectorAll("button")].find((each) => each.textContent.trim() === "Restart");
      button?.click();
      return Boolean(button);
    })()`,
  );
  if (!confirmed) throw new Error("no Restart in the question");
  // Squirrel.Mac's own refusal, heard after quitAndInstall returned; not the app's own limit on
  // a restart that does not quit, which would say so instead.
  const said = await until(
    "the app hearing the late refusal",
    60,
    () =>
      appErrors
        .slice(errorsAt)
        .match(
          /did not restart \[Error: ([^\]]*)\][^\n]*\n\s*code: -?\d+,\n\s*domain: 'SQRLShipItRequestErrorDomain'/,
        )?.[1],
  );
  expect(late.app.exitCode, null);
  expect(info(late.bundle, "CFBundleShortVersionString"), A);
  // Electron closed the windows before Squirrel.Mac refused; opening the app shows one again.
  run("open", [late.bundle]);
  const lateFailure = await settledStatus(await windowOf(A), ["failed"]);
  expect([lateFailure.state, lateFailure.version], ["failed", B]);
  expect(running(late.bundle).length > 0, true);
  log(
    `A heard Squirrel.Mac's late refusal (${said}), stays A, and opened again shows ${JSON.stringify(lateFailure)}`,
  );
} finally {
  for (const [file, bytes] of saved)
    writeFileSync(path.join(root, file), bytes);
  for (const app of started) app.kill();
  server.close();
}
