// The Windows app's update on a real Windows machine (docs/releasing.md#installing-an-update), which
// only Windows' rules for processes and files, the real installer and the app's own hand-off can
// show. In two parts, because the installer is built on Linux, as a release builds it:
//
// - `build <folder>`, on Linux: builds the installer twice from this checkout, as version A and
//   version B, with a throwaway Stable key built in for the real one and a local stand-in for
//   GitHub's release list, as the updater's tests put theirs, and signs B's list with that key. The
//   checkout's files it changes for the builds are put back when it ends.
// - `run <folder>`, on Windows: installs A, lets it update itself to B, served by the stand-in, and
//   checks that B then runs in A's place with no one involved; then installs A again and lets it try
//   B while Windows refuses B's files, as a full disk or a program in the way would, and checks that
//   A comes back by itself and shows the update failed. Each update's record of attempts is printed,
//   and left in `<folder>/records`.
//
// The full tier's windows-installer job runs the first, its windows-update job the second.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const [A, B] = ["2027.1.1", "2027.1.2"];
const installerOf = (version: string) => `YourTerms-Setup-${version}-x64.exe`;
/** Where the stand-in for GitHub listens; built into both versions. */
const base = "http://127.0.0.1:47613";
const [command, given] = process.argv.slice(2);
const folder = path.resolve(given ?? "");

const run = (program: string, args: string[]) =>
  execFileSync(program, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const log = (line: string) => console.log(`windows-update: ${line}`);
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

function build(): void {
  mkdirSync(folder, { recursive: true });
  const work = mkdtempSync(path.join(tmpdir(), "windows-update-"));
  const key = path.join(work, "stable");
  run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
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
      // As `just desktop-installer` builds it, but compressed with zlib in place of solid LZMA,
      // which takes some two minutes a build; the install it runs is the same.
      const shown = { cwd: root, stdio: "inherit" } as const;
      execFileSync(
        "pnpm",
        [
          "--filter",
          "@yourterms/desktop",
          "exec",
          "electron-forge",
          "package",
          "--platform=win32",
          "--arch=x64",
        ],
        shown,
      );
      execFileSync(
        "makensis",
        [
          "-V2",
          "-XSetCompressor /FINAL zlib",
          `-DVERSION=${version}`,
          "apps/desktop/installer.nsi",
        ],
        shown,
      );
      copyFileSync(
        path.join(root, "apps/desktop/out", installerOf(version)),
        path.join(folder, installerOf(version)),
      );
      log(`built ${version} in ${seconds(since)}`);
    }
    const sums = path.join(folder, "SHA256SUMS");
    const sum = createHash("sha256")
      .update(readFileSync(path.join(folder, installerOf(B))))
      .digest("hex");
    writeFileSync(sums, `${sum}  ${installerOf(B)}\n`);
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
  } finally {
    for (const [file, bytes] of saved)
      writeFileSync(path.join(root, file), bytes);
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Starts the installed app on `profile`, with Chromium's debugging endpoint, as its Start menu
 * shortcut does: working in its own folder, which then no helper of its may keep working in.
 */
function launch(exe: string, profile: string): ChildProcess {
  const app = spawn(
    exe,
    [`--user-data-dir=${profile}`, "--remote-debugging-port=0"],
    { cwd: path.dirname(exe), detached: true, stdio: "ignore" },
  );
  app.unref();
  return app;
}

/** The debugging address of the window of the app on `profile`, once it runs `version`. */
function windowOf(profile: string, version: string): Promise<string> {
  return until(`YourTerms ${version} opening its window`, 120, async () => {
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
      ).json()) as { url: string; webSocketDebuggerUrl: string }[];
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

type Status = {
  state: string;
  version?: string;
  reason?: string;
  action?: number;
};

/** The update's status, once the window's `window.updates` reports a settled one in `states`. */
const settledStatus = (window: string, states: string[]) =>
  evaluate(
    window,
    `new Promise((resolve) => window.updates.onChange((updates) => {
      if (!updates.checking && ${JSON.stringify(states)}.includes(updates.status.state))
        resolve(updates.status);
    }))`,
  ) as Promise<Status>;

async function check(): Promise<void> {
  const work = mkdtempSync(path.join(tmpdir(), "windows-update-"));
  const records = path.join(folder, "records");
  mkdirSync(records, { recursive: true });
  const programs = path.join(process.env.LOCALAPPDATA ?? "", "Programs");
  const installed = path.join(programs, "YourTerms");
  const exe = path.join(installed, "YourTerms.exe");
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;

  // The stand-in for GitHub: Stable's request for the release GitHub marks latest, and its files.
  const signature = readFileSync(path.join(folder, "SHA256SUMS.sig"), "utf8");
  const files = [installerOf(B), "SHA256SUMS"];
  const release = {
    tag_name: `v${B}`,
    draft: false,
    prerelease: false,
    body: `A test release.\n\n### Stable signature\n\n\`\`\`\n${signature}\`\`\`\n`,
    assets: files.map((name) => ({
      name,
      browser_download_url: `${base}/files/${name}`,
    })),
  };
  /** Every path the stand-in was asked for, in order. */
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    asked.push(url);
    if (url === "/releases/latest") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(release));
    } else if (files.some((name) => url === `/files/${name}`)) {
      createReadStream(path.join(folder, url.slice("/files/".length))).pipe(
        response,
      );
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((resolve) =>
    server.listen(Number(new URL(base).port), "127.0.0.1", resolve),
  );

  /** The version Windows lists as installed, from the entry the installer registers. */
  const registered = () =>
    run("reg", [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\YourTerms",
      "/v",
      "DisplayVersion",
    ]).match(/DisplayVersion\s+REG_SZ\s+(\S+)/)?.[1];

  /** Installs A as a person's silent install does, once no app of an earlier step still runs. */
  async function installA(): Promise<void> {
    try {
      run("taskkill", ["/F", "/T", "/IM", "YourTerms.exe"]);
    } catch {
      // taskkill fails when no YourTerms runs
    }
    await until("A installing", 60, () => {
      try {
        run(path.join(folder, installerOf(A)), ["/S"]);
        return true;
      } catch {
        return undefined; // exit code 2: the app's last processes still hold its files
      }
    });
    expect(registered(), A);
  }

  /** Lets A on a fresh profile update itself to B by the member's consent; returns A and the time. */
  async function updateA(profile: string) {
    const app = launch(exe, profile);
    const window = await windowOf(profile, A);
    const offer = await settledStatus(window, ["available"]);
    expect([offer.state, offer.version], ["available", B]);
    const consented = Date.now();
    await evaluate(
      window,
      `window.updates.install(${JSON.stringify(B)}, ${offer.action})`,
    );
    return { app, consented };
  }

  /** The record of attempts on `profile`, printed and kept, with the times taken off. */
  function record(profile: string, name: string): string[] {
    const text = readFileSync(
      path.join(profile, "Updates", "update.log"),
      "utf8",
    );
    writeFileSync(path.join(records, `${name}.log`), text);
    log(`the record of ${name}:\n${text}`);
    return text
      .split("\r\n")
      .filter(Boolean)
      .map((line) => line.replace(/^\S+ \S+Z /, ""));
  }

  /** Fails unless `lines` hold a line starting with each of `starts`, in that order. */
  function inOrder(lines: string[], starts: string[]): void {
    let at = 0;
    for (const start of starts) {
      const found = lines.findIndex(
        (line, i) => i >= at && line.startsWith(start),
      );
      if (found < 0)
        throw new Error(`the record has no "${start}" after line ${at}`);
      at = found + 1;
    }
  }

  try {
    // A updates itself to B: the app that comes up is B, in A's place, on A's profile and arguments.
    await installA();
    const good = path.join(work, "good");
    const { app: appA, consented } = await updateA(good);
    const windowB = await windowOf(good, B);
    log(
      `A gave its place to B, which opened its window, ${seconds(consented)} after Update now`,
    );
    expect(appA.exitCode !== null, true);
    expect(registered(), B);
    expect(existsSync(`${installed}.old`), false);
    await until("B checking for updates", 60, () =>
      asked
        .slice(asked.lastIndexOf(`/files/${installerOf(B)}`))
        .includes("/releases/latest")
        ? true
        : undefined,
    );
    expect(
      (await settledStatus(windowB, ["current", "failed"])).state,
      "current",
    );
    inOrder(record(good, "update"), [
      "app: starting ",
      `installer ${B}: started with /S --updated --user-data-dir=`,
      "app: the installer took over; quitting",
      `installer ${B}: YourTerms had closed; moved the version there aside`,
      `installer ${B}: installed; starting it, exit code 0`,
      `app ${B}: started`,
    ]);

    // B's installer fails, here because Windows refuses to create files in the new version's
    // folders, and A comes back by itself, in its place, and says the update failed.
    await installA();
    run("icacls", [programs, "/deny", `${user}:(CI)(IO)(WD)`]);
    try {
      const failing = path.join(work, "failing");
      const { app: firstA, consented: tried } = await updateA(failing);
      await until("A closing", 60, () =>
        firstA.exitCode === null ? undefined : true,
      );
      const windowA = await windowOf(failing, A);
      log(`A came back ${seconds(tried)} after Update now`);
      const failed = await settledStatus(windowA, ["failed"]);
      expect(
        [failed.state, failed.version, failed.reason],
        ["failed", B, "unfinished"],
      );
      expect(registered(), A);
      expect(existsSync(`${installed}.old`), false);
      inOrder(record(failing, "failed-update"), [
        "app: starting ",
        `installer ${B}: started with /S --updated --user-data-dir=`,
        "app: the installer took over; quitting",
        `installer ${B}: YourTerms had closed; moved the version there aside`,
        `installer ${B}: could not write its files; putting the earlier version back`,
        `installer ${B}: not installed; starting the version that was there, exit code 2`,
        `app ${A}: started`,
      ]);
    } finally {
      run("icacls", [programs, "/remove:d", user]);
    }
  } finally {
    try {
      run("taskkill", ["/F", "/T", "/IM", "YourTerms.exe"]);
    } catch {
      // taskkill fails when no YourTerms runs
    }
    server.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (command === "build" && given) build();
else if (command === "run" && given) await check();
else throw new Error("usage: windows-update.ts build|run <folder>");
