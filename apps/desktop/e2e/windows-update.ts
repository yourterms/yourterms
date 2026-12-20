// The Windows app's update on a real Windows machine (docs/releasing.md#installing-an-update), which
// only Windows' rules for processes and files, the real installer and the app's own hand-off can
// show. In two parts, because the installer is built on Linux, as a release builds it:
//
// - `build <folder>`, on Linux: builds the installer twice from this checkout, as version A and
//   version B, with a throwaway Stable key built in for the real one and a local stand-in for
//   GitHub's release list, as the updater's tests put theirs, and signs B's list with that key. The
//   checkout's files it changes for the builds are put back when it ends.
// - `run <folder>`, on Windows, in CI only: installs A and drives its Update now, against the
//   stand-in serving B, and checks that B then runs in A's place with no one involved; that A comes
//   back by itself, showing the update failed, when Windows will not start B or the disk fills while
//   B is written; that an installer run after one was cut off puts A back first; and that a second
//   installer while one writes stops at once. It refuses to run outside CI or where YourTerms is
//   installed, as it replaces the installed app. Each update's record of attempts is printed, and
//   left in `<folder>/records`.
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
  renameSync,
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
  const programs = path.join(process.env.LOCALAPPDATA ?? "", "Programs");
  const installed = path.join(programs, "YourTerms");
  const earlier = `${installed}.old`;
  const exe = path.join(installed, "YourTerms.exe");
  const uninstallKey =
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\YourTerms";
  /** The version Windows lists as installed, from the entry the installer registers. */
  const registered = () => {
    try {
      return run("reg", ["query", uninstallKey, "/v", "DisplayVersion"]).match(
        /DisplayVersion\s+REG_SZ\s+(\S+)/,
      )?.[1];
    } catch {
      return undefined; // no entry
    }
  };
  // It kills every YourTerms, replaces the installed app with test builds and changes the
  // permissions of the Programs folder, so it runs only where nothing of a person's is at stake.
  if (process.env.CI !== "true" || registered() || existsSync(installed))
    throw new Error(
      "windows-update.ts run refuses to run outside CI or where YourTerms is installed (docs/testing.md#tiers-and-time-limits)",
    );

  // A profile path with a space and a letter outside ASCII, which the relaunch must keep whole.
  const work = mkdtempSync(path.join(tmpdir(), "windows-update Ü "));
  const records = path.join(folder, "records");
  mkdirSync(records, { recursive: true });
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  /** The profiles the steps used, whose records are kept whatever happens. */
  const profiles: string[] = [];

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

  const stopAll = () => {
    try {
      run("taskkill", ["/F", "/T", "/IM", "YourTerms.exe"]);
    } catch {
      // taskkill fails when no YourTerms runs
    }
  };
  /** The version of the app in `folder` when its copy is complete (it holds the uninstaller). */
  const completeIn = (dir: string) =>
    existsSync(path.join(dir, "Uninstall YourTerms.exe"))
      ? run("powershell", [
          "-NoProfile",
          "-Command",
          `(Get-Item -LiteralPath '${path.join(dir, "YourTerms.exe")}').VersionInfo.ProductVersion`,
        ]).trim()
      : undefined;
  // The processes taskkill ended can hold their files for a moment.
  const removeInstall = () =>
    until("the earlier step's install to go", 30, () => {
      try {
        for (const dir of [installed, earlier])
          rmSync(dir, { recursive: true, force: true });
      } catch {
        return undefined;
      }
      return existsSync(installed) || existsSync(earlier) ? undefined : true;
    });
  /** A fresh install of A, as a person's silent install makes it, with nothing beside it. */
  async function installA(): Promise<void> {
    stopAll();
    await removeInstall();
    run(path.join(folder, installerOf(A)), ["/S"]);
    expect([registered(), completeIn(installed)], [A, A]);
  }

  /** Lets A on a fresh profile update itself to B by the member's click; returns A and the time. */
  async function updateA(name: string) {
    const profile = path.join(work, name);
    profiles.push(profile);
    const app = launch(exe, profile);
    const window = await windowOf(profile, A);
    const offer = await settledStatus(window, ["available"]);
    expect([offer.state, offer.version], ["available", B]);
    const consented = Date.now();
    await evaluate(
      window,
      `window.updates.install(${JSON.stringify(B)}, ${offer.action})`,
    );
    return { app, consented, profile };
  }

  /** The lines of the record on `profile`, kept, with the times and attempt ids taken off. */
  function record(profile: string): string[] {
    const file = path.join(profile, "Updates", "update.log");
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    log(`the record of ${path.basename(profile)}:\n${text}`);
    return text
      .split("\r\n")
      .filter(Boolean)
      .map((line) =>
        line
          .replace(/^\S+ \S+Z /, "")
          .replace(/(attempt )\w+/, "$1<id>")
          .replace(/^app: attempt <id>: /, "app: ")
          .replace(/ after \d+ ms$/, ""),
      );
  }

  /** Fails unless `lines` hold each of `wanted`, in that order. */
  function inOrder(lines: string[], wanted: string[]): void {
    let at = 0;
    for (const line of wanted) {
      const found = lines.indexOf(line, at);
      if (found < 0)
        throw new Error(`the record has no "${line}" after line ${at}`);
      at = found + 1;
    }
  }

  /** A's update to B fails, and A comes back by itself, in its place, saying the update failed. */
  async function failsAndComesBack(name: string, why: string[]) {
    const { app, consented, profile } = await updateA(name);
    await until("A closing", 60, () =>
      app.exitCode === null ? undefined : true,
    );
    const windowA = await windowOf(profile, A);
    log(`${name}: A came back ${seconds(consented)} after Update now`);
    const failed = await settledStatus(windowA, ["failed"]);
    expect(
      [failed.state, failed.version, failed.reason],
      ["failed", B, "unfinished"],
    );
    expect([registered(), completeIn(installed)], [A, A]);
    inOrder(record(profile), [
      `app: starting ${installerOf(B)} /S --attempt --updated --user-data-dir --remote-debugging-port`,
      `installer ${B}: started for attempt <id>`,
      "app: the installer took over",
      `installer ${B}: YourTerms had closed; moved the version there aside`,
      ...why,
      `installer ${B}: not installed; started the version that was there, exit code 2`,
      `app ${A}: started`,
    ]);
  }

  /** Each case, run in turn from a fresh install of A; every failure is reported, then the run fails. */
  const cases: [string, () => Promise<void>][] = [
    [
      // A updates itself to B: B comes up in A's place, on A's profile and arguments, and once it
      // runs it removes A, which the installer kept beside it until then.
      "an update",
      async () => {
        const good = await updateA("good");
        const windowB = await windowOf(good.profile, B);
        log(
          `A gave its place to B, which opened its window, ${seconds(good.consented)} after Update now`,
        );
        expect(good.app.exitCode !== null, true);
        expect([registered(), completeIn(installed)], [B, B]);
        await until("B removing the version it replaced", 30, () =>
          existsSync(earlier) ? undefined : true,
        );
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
        const lines = record(good.profile);
        inOrder(lines, [
          `app: starting ${installerOf(B)} /S --attempt --updated --user-data-dir --remote-debugging-port`,
          `installer ${B}: started for attempt <id>`,
          "app: the installer took over",
          `installer ${B}: YourTerms had closed; moved the version there aside`,
          `installer ${B}: installed and started it, exit code 0`,
          `app ${B}: started`,
          `app ${B}: removed the version it replaced`,
        ]);
        if (lines.join("\n").includes(work))
          throw new Error("the record names the profile's path");
      },
    ],
    [
      // Windows refuses to start B, here because the new files may not be run: B goes, A comes
      // back in its place and starts. A's own files keep what they were given.
      "Windows not starting B",
      async () => {
        run("icacls", [installed, "/inheritance:d"]);
        run("icacls", [programs, "/deny", `${user}:(OI)(IO)(X)`]);
        try {
          await failsAndComesBack("not started", [
            `installer ${B}: Windows did not start the new version; putting the earlier one back`,
          ]);
        } finally {
          run("icacls", [programs, "/remove:d", user]);
        }
      },
    ],
    [
      // An install cut off after it moved A aside and wrote part of B leaves A beside the
      // unfinished copy. The next installer puts A back before anything else, and keeps it
      // beside B.
      "an installer after one was cut off",
      async () => {
        // The folder an install just wrote can be held for a moment, as by Windows' indexer.
        await until("A moving aside", 30, () => {
          try {
            renameSync(installed, earlier);
            return true;
          } catch {
            return undefined;
          }
        });
        mkdirSync(installed);
        copyFileSync(path.join(earlier, "YourTerms.exe"), exe);
        run(path.join(folder, installerOf(B)), ["/S"]);
        expect(
          [registered(), completeIn(installed), completeIn(earlier)],
          [B, B, A],
        );
      },
    ],
    [
      // A second installer while one writes B stops at once and touches nothing: A stays beside B.
      "a second installer while one writes",
      async () => {
        const first = spawn(path.join(folder, installerOf(B)), ["/S"], {
          stdio: "ignore",
        });
        const firstEnded = new Promise((resolve) =>
          first.once("exit", resolve),
        );
        await until(
          "the first installer moving A aside",
          60,
          () => (existsSync(earlier) ? true : undefined),
          20,
        );
        let second = 0;
        try {
          run(path.join(folder, installerOf(B)), ["/S"]);
        } catch (error) {
          second = (error as { status: number }).status;
        }
        try {
          process.kill(first.pid ?? 0, 0);
        } catch {
          throw new Error("the first installer ended before the second ran");
        }
        expect(second, 2);
        expect(await firstEnded, 0);
        expect(
          [registered(), completeIn(installed), completeIn(earlier)],
          [B, B, A],
        );
      },
    ],
    [
      // The disk fills while B is written, and a scanner holds one of B's new files for a few
      // seconds: B goes once it can, A comes back. The Programs folder moves to a small disk of
      // its own for this, with room for A and part of B.
      "a full disk, and a file of B held",
      async () => {
        stopAll();
        const unpacked = Number(
          run("powershell", [
            "-NoProfile",
            "-Command",
            `(Get-ChildItem -LiteralPath '${installed}' -Recurse -File | Measure-Object Length -Sum).Sum`,
          ]),
        );
        await removeInstall();
        // Room for A and half of B.
        const megabytes = Math.ceil((unpacked * 1.5) / 1e6) + 32;
        const disk = path.join(tmpdir(), "windows-update-small.vhdx");
        const script = path.join(tmpdir(), "windows-update-small.txt");
        writeFileSync(
          script,
          [
            `create vdisk file="${disk}" maximum=${megabytes} type=expandable`,
            `select vdisk file="${disk}"`,
            "attach vdisk",
            "create partition primary",
            "format fs=ntfs quick",
            "assign letter=R",
            "",
          ].join("\r\n"),
        );
        run("diskpart", ["/s", script]);
        renameSync(programs, `${programs}.real`);
        mkdirSync("R:\\Programs");
        run("cmd", ["/c", "mklink", "/J", programs, "R:\\Programs"]);
        try {
          run(path.join(folder, installerOf(A)), ["/S"]);
          expect([registered(), completeIn(installed)], [A, A]);
          // Once A has moved aside, holds the first of B's files it can open alone, for 5 s.
          const holder = spawn(
            "powershell",
            [
              "-NoProfile",
              "-Command",
              `while (-not (Test-Path -LiteralPath '${earlier}')) { Start-Sleep -Milliseconds 20 }
              while ($true) {
                foreach ($f in Get-ChildItem -LiteralPath '${installed}' -File -ErrorAction SilentlyContinue) {
                  try { $held = [IO.File]::Open($f.FullName, 'Open', 'Read', 'None'); Start-Sleep 5; $held.Close(); exit 0 } catch {}
                }
                Start-Sleep -Milliseconds 20
              }`,
            ],
            { stdio: "ignore" },
          );
          try {
            await failsAndComesBack("disk full", [
              `installer ${B}: the install stopped while writing its files; putting the earlier version back`,
            ]);
          } finally {
            holder.kill();
          }
        } finally {
          stopAll();
          run("cmd", ["/c", "rmdir", programs]);
          renameSync(`${programs}.real`, programs);
        }
      },
    ],
  ];

  const started = Date.now();
  const failed: string[] = [];
  try {
    for (const [name, steps] of cases) {
      const since = Date.now();
      try {
        await installA();
        await steps();
        log(`${name}: passed in ${seconds(since)}`);
      } catch (error) {
        log(`${name}: FAILED in ${seconds(since)}: ${error}`);
        failed.push(name);
      }
    }
    log(`all cases ran in ${seconds(started)}`);
    if (failed.length > 0) throw new Error(`failed: ${failed.join(", ")}`);
  } finally {
    stopAll();
    // Every profile's record is kept, whatever failed.
    for (const profile of profiles) {
      const file = path.join(profile, "Updates", "update.log");
      if (existsSync(file))
        copyFileSync(file, path.join(records, `${path.basename(profile)}.log`));
    }
    server.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (command === "build" && given) build();
else if (command === "run" && given) await check();
else throw new Error("usage: windows-update.ts build|run <folder>");
