// A probe of Electron's built-in updater on macOS (Squirrel.Mac), run on the full tier's macOS
// runner before the app is built on it: it packages a tiny Electron app twice, as version A and
// version B, signs both with a throwaway code-signing certificate made here, not Apple's, and
// lets A take B from a feed A serves itself on 127.0.0.1, as the app will. Each case prints what
// happened; the run fails only when the main case, A updating to B, does not hold, or the harness
// breaks. `node apps/desktop/e2e/mac-squirrel-probe.ts`, on an Apple silicon Mac in CI only, as it
// adds a keychain to the user's search list.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (!process.env.CI) throw new Error("mac-squirrel-probe runs in CI only");
const root = path.resolve(import.meta.dirname, "../../..");
const [A, B] = ["2027.1.1", "2027.1.2"];
const work = mkdtempSync(path.join(tmpdir(), "squirrel-probe-"));
const log = (line: string) => console.log(`squirrel-probe: ${line}`);
const run = (command: string, args: string[], cwd = work) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The app: on start it writes what it is to `probe-<version>.log` beside its bundle, then does what
// `probe.json` beside its bundle says: as A, serve B's zip on 127.0.0.1 and update to it.
const MAIN = String.raw`
const { app, autoUpdater } = require("electron");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const bundle = path.resolve(process.execPath, "../../..");
const folder = path.dirname(bundle);
let config = {};
try { config = JSON.parse(fs.readFileSync(path.join(folder, "probe.json"), "utf8")); } catch {}
const logFile = path.join(config.logs || folder, "probe-" + app.getVersion() + ".log");
const say = (line) => fs.appendFileSync(logFile, new Date().toISOString() + " " + line + "\n");
app.whenReady().then(() => {
  say("started " + app.getVersion() + " from " + bundle + " argv " + JSON.stringify(process.argv.slice(1)) + " userData " + app.getPath("userData"));
  if (!config.zip || app.getVersion() !== config.from) { setTimeout(() => app.quit(), 1500); return; }
  const zip = fs.readFileSync(config.zip);
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.method + " " + request.url);
    if (request.url === "/feed") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port + "/update.zip", name: config.to }));
    } else if (request.url === "/update.zip") {
      response.setHeader("Content-Type", "application/zip");
      response.setHeader("Content-Length", String(zip.length));
      response.end(zip);
    } else { response.statusCode = 404; response.end(); }
  });
  server.listen(0, "127.0.0.1", () => {
    for (const name of ["error", "checking-for-update", "update-available", "update-not-available", "update-downloaded", "before-quit-for-update"])
      autoUpdater.on(name, (...args) => {
        say("event " + name + " " + (name === "error" ? String(args[0] && args[0].message) : JSON.stringify(args.slice(1).map(String))) + " requests " + JSON.stringify(requests));
        if (name === "update-downloaded") { server.close(); setTimeout(() => (config.install === false ? app.quit() : autoUpdater.quitAndInstall()), 500); }
        if (name === "error") setTimeout(() => app.exit(3), 500);
      });
    try { autoUpdater.setFeedURL({ url: "http://127.0.0.1:" + server.address().port + "/feed" }); autoUpdater.checkForUpdates(); }
    catch (error) { say("threw " + error.message); setTimeout(() => app.exit(4), 500); }
  });
});
app.on("before-quit", () => say("before-quit"));
app.on("window-all-closed", () => {});
`;

/** The packager the repository's Electron Forge uses, from the lockfile's store. */
async function packager() {
  const store = path.join(root, "node_modules/.pnpm");
  const entry = readdirSync(store).find((each) =>
    each.startsWith("@electron+packager@"),
  );
  if (!entry) throw new Error("no @electron/packager in node_modules/.pnpm");
  const module = await import(
    path.join(store, entry, "node_modules/@electron/packager/dist/index.js")
  );
  return module.packager as (options: object) => Promise<string[]>;
}

/** Packages the probe app as `version` and returns its bundle. */
async function build(version: string): Promise<string> {
  const source = path.join(work, `source-${version}`);
  mkdirSync(source, { recursive: true });
  writeFileSync(path.join(source, "main.js"), MAIN);
  writeFileSync(
    path.join(source, "package.json"),
    JSON.stringify({ name: "squirrel-probe", version, main: "main.js" }),
  );
  const checksums = JSON.parse(
    readFileSync(
      path.join(root, "apps/desktop/node_modules/electron/checksums.json"),
      "utf8",
    ),
  );
  const electronVersion = JSON.parse(
    readFileSync(
      path.join(root, "apps/desktop/node_modules/electron/package.json"),
      "utf8",
    ),
  ).version;
  const [out] = await (await packager())({
    dir: source,
    out: path.join(work, `out-${version}`),
    name: "Probe",
    platform: "darwin",
    arch: "arm64",
    electronVersion,
    appVersion: version,
    appBundleId: "be.yourterms.squirrel-probe",
    download: { checksums },
    overwrite: true,
    asar: true,
    quiet: true,
  });
  return path.join(out as string, "Probe.app");
}

/** A keychain holding a throwaway code-signing identity named `name`; returns its SHA-1. */
function identity(name: string): string {
  const folder = path.join(work, `id-${name}`);
  mkdirSync(folder);
  const config = path.join(folder, "openssl.cnf");
  writeFileSync(
    config,
    `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=${name}\n[ext]\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\nbasicConstraints=critical,CA:false\n`,
  );
  run(
    "openssl",
    [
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
      config,
    ],
    folder,
  );
  run(
    "openssl",
    [
      "pkcs12",
      "-export",
      "-out",
      "id.p12",
      "-inkey",
      "key.pem",
      "-in",
      "cert.pem",
      "-passout",
      "pass:probe",
      "-keypbe",
      "PBE-SHA1-3DES",
      "-certpbe",
      "PBE-SHA1-3DES",
      "-macalg",
      "sha1",
    ],
    folder,
  );
  const keychain = path.join(folder, "probe.keychain-db");
  run("security", ["create-keychain", "-p", "probe", keychain]);
  run("security", ["set-keychain-settings", keychain]);
  run("security", ["unlock-keychain", "-p", "probe", keychain]);
  run("security", [
    "import",
    path.join(folder, "id.p12"),
    "-k",
    keychain,
    "-P",
    "probe",
    "-T",
    "/usr/bin/codesign",
  ]);
  run("security", [
    "set-key-partition-list",
    "-S",
    "apple-tool:,apple:",
    "-s",
    "-k",
    "probe",
    keychain,
  ]);
  const listed = run("security", ["list-keychains", "-d", "user"])
    .split("\n")
    .map((each) => each.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  run("security", ["list-keychains", "-d", "user", "-s", keychain, ...listed]);
  const fingerprint = run(
    "openssl",
    ["x509", "-in", "cert.pem", "-noout", "-fingerprint", "-sha1"],
    folder,
  )
    .split("=")[1]
    ?.replace(/:/g, "")
    .trim() as string;
  log(
    `identity ${name}: ${fingerprint}; codesign identities: ${run("security", ["find-identity", "-p", "codesigning", keychain]).trim().replace(/\n/g, " | ")}`,
  );
  return fingerprint;
}

/** Signs `bundle` with `id`, a SHA-1 or "-" for ad hoc, with `options` (such as runtime). */
function sign(bundle: string, id: string, options: string[] = []): void {
  run("codesign", ["--force", "--deep", "--sign", id, ...options, bundle]);
  run("codesign", ["--verify", "--deep", "--strict", bundle]);
  log(
    `signed ${path.basename(path.dirname(path.dirname(bundle)))} with ${id === "-" ? "ad hoc" : id.slice(0, 8)} ${options.join(" ")}: ${run("codesign", ["-d", "-r-", bundle]).trim().replace(/\n/g, " ")}`,
  );
}

/**
 * A fresh folder with A installed and B's zip beside, the case `name`; starts A, waits until A's
 * process ends and, if B starts, until B writes its log; returns both logs and the folder.
 */
async function updateCase(
  name: string,
  a: string,
  b: string,
  { before = (_: string) => {}, config = {}, waitForB = true } = {},
) {
  const folder = path.join(work, name);
  const logs = path.join(work, `${name}-logs`);
  mkdirSync(folder);
  mkdirSync(logs);
  run("ditto", [a, path.join(folder, "Probe.app")]);
  const zip = path.join(work, `${name}-B.zip`);
  run("ditto", ["-c", "-k", "--keepParent", b, zip]);
  writeFileSync(
    path.join(folder, "probe.json"),
    JSON.stringify({ zip, from: A, to: B, logs, ...config }),
  );
  before(folder);
  const profile = path.join(work, `${name}-profile`);
  const app = spawn(
    path.join(folder, "Probe.app/Contents/MacOS/Probe"),
    [`--user-data-dir=${profile}`, "--probe-argument"],
    { stdio: "ignore" },
  );
  const exit = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      app.kill();
      resolve(null);
    }, 60_000);
    app.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  const logOf = (version: string) => {
    const file = path.join(logs, `probe-${version}.log`);
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  };
  for (let i = 0; waitForB && i < 30 && !logOf(B); i++) await sleep(1000);
  const installed = run("plutil", [
    "-extract",
    "CFBundleShortVersionString",
    "raw",
    "-o",
    "-",
    path.join(folder, "Probe.app/Contents/Info.plist"),
  ]).trim();
  log(
    `case ${name}: A exited ${exit}; installed now ${installed}\n  A: ${logOf(A).replace(/\n/g, "\n  A: ")}\n  B: ${logOf(B).replace(/\n/g, "\n  B: ") || "(did not start)"}\n  folder: ${readdirSync(folder).join(", ")}`,
  );
  return { folder, logs, a: logOf(A), b: logOf(B), installed };
}

let failed = false;
try {
  const [a, b] = [await build(A), await build(B)];
  const one = identity("YourTerms Probe One");
  const other = identity("YourTerms Probe Two");
  const copy = (bundle: string, as: string) => {
    const into = path.join(work, as, "Probe.app");
    run("ditto", [bundle, into]);
    return into;
  };
  const [aOne, bOne] = [copy(a, "a-one"), copy(b, "b-one")];
  sign(aOne, one);
  sign(bOne, one);

  // 1. The main case: same throwaway certificate, A takes B and B starts in A's place.
  const main = await updateCase("same-certificate", aOne, bOne);
  if (main.installed !== B || !main.b) failed = true;

  // 2. B signed with another certificate: what Squirrel.Mac says.
  const bOther = copy(b, "b-other");
  sign(bOther, other);
  await updateCase("other-certificate", aOne, bOther, { waitForB: false });

  // 3. Both ad hoc.
  const [aAdhoc, bAdhoc] = [copy(a, "a-adhoc"), copy(b, "b-adhoc")];
  sign(aAdhoc, "-");
  sign(bAdhoc, "-");
  await updateCase("ad-hoc", aAdhoc, bAdhoc, { waitForB: false });

  // 4. A's folder not writable.
  await updateCase("folder-read-only", aOne, bOne, {
    before: (folder) => chmodSync(folder, 0o555),
    waitForB: false,
  });

  // 5. B with the hardened runtime and no entitlements: does it start once installed?
  const bHardened = copy(b, "b-hardened");
  sign(bHardened, one, ["--options", "runtime"]);
  await updateCase("hardened-runtime", aOne, bHardened);

  // 6. A run from a read-only disk image, as macOS runs a translocated app from a read-only place.
  const staged = path.join(work, "image-source");
  const imageLogs = path.join(work, "image-logs");
  mkdirSync(imageLogs);
  run("ditto", [aOne, path.join(staged, "Probe.app")]);
  const imageZip = path.join(work, "image-B.zip");
  run("ditto", ["-c", "-k", "--keepParent", bOne, imageZip]);
  writeFileSync(
    path.join(staged, "probe.json"),
    JSON.stringify({ zip: imageZip, from: A, to: B, logs: imageLogs }),
  );
  const image = path.join(work, "a.dmg");
  run("hdiutil", [
    "create",
    "-quiet",
    "-srcfolder",
    staged,
    "-format",
    "UDZO",
    "-ov",
    image,
  ]);
  const mount = mkdtempSync(path.join(tmpdir(), "probe-mount-"));
  run("hdiutil", [
    "attach",
    "-quiet",
    "-nobrowse",
    "-readonly",
    "-mountpoint",
    mount,
    image,
  ]);
  const fromImage = spawn(
    path.join(mount, "Probe.app/Contents/MacOS/Probe"),
    [`--user-data-dir=${path.join(work, "image-profile")}`],
    { stdio: "ignore" },
  );
  const code = await new Promise((resolve) => fromImage.once("exit", resolve));
  log(
    `case read-only-image: A exited ${code}\n  ${readdirSync(imageLogs)
      .map((each) => readFileSync(path.join(imageLogs, each), "utf8").trim())
      .join("\n  ")}`,
  );
  run("hdiutil", ["detach", "-quiet", "-force", mount]);

  // 7. The member reopens A while ShipIt installs: start the app at its path again the moment A has
  // quit for the update, with nothing more to do.
  const reopen = await updateCase("reopen-mid-install", aOne, bOne, {
    waitForB: false,
  });
  writeFileSync(
    path.join(reopen.folder, "probe.json"),
    JSON.stringify({ logs: reopen.logs }),
  );
  const again = spawn(
    path.join(reopen.folder, "Probe.app/Contents/MacOS/Probe"),
    [`--user-data-dir=${path.join(work, "reopen-profile")}`],
    { stdio: "ignore" },
  );
  const againExit = await new Promise((resolve) => again.once("exit", resolve));
  await sleep(15_000);
  log(
    `case reopen-mid-install, after: the reopened app exited ${againExit}; installed ${run("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(reopen.folder, "Probe.app/Contents/Info.plist")]).trim()}\n  ${readdirSync(
      reopen.logs,
    )
      .map(
        (each) =>
          `${each}: ${readFileSync(path.join(reopen.logs, each), "utf8").trim().replace(/\n/g, " / ")}`,
      )
      .join("\n  ")}`,
  );
  // 8. A gets B ready (update-downloaded) and then quits normally, with no quitAndInstall: does
  // the ordinary quit install B?
  const plain = await updateCase("ordinary-quit", aOne, bOne, {
    waitForB: false,
    config: { install: false },
  });
  await sleep(15_000);
  log(
    `case ordinary-quit, 15 s after: installed ${run("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(plain.folder, "Probe.app/Contents/Info.plist")]).trim()}`,
  );
} catch (error) {
  failed = true;
  console.error("squirrel-probe: harness failed", error);
} finally {
  try {
    console.log(
      run("bash", [
        "-c",
        "ls -la ~/Library/Caches/*ShipIt* 2>/dev/null; cat ~/Library/Caches/*ShipIt*/ShipIt_stderr.log 2>/dev/null | tail -40",
      ]),
    );
  } catch {}
}
if (failed) {
  console.error(
    "squirrel-probe: A did not update to B with one throwaway certificate",
  );
  process.exit(1);
}
