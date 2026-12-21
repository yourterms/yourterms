// The Windows app's update on a real Windows machine (docs/releasing.md#installing-an-update), which
// only Windows' rules for processes and files, the real installer and the app's own hand-off can
// show. In two parts, because the installer is built on Linux, as a release builds it:
//
// - `build <folder>`, on Linux: builds the installer twice from this checkout, as version A and
//   version B, with a throwaway Stable key built in for the real one and a local stand-in for
//   GitHub's release list, as the updater's tests put theirs, and signs B's list with that key. The
//   checkout's files it changes for the builds are put back when it ends.
// - `run <folder>`, on Windows, in CI only: installs A and drives its Restart to update, against the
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
  const app = spawn(exe, [...LONG, `--user-data-dir=${profile}`], {
    cwd: path.dirname(exe),
    detached: true,
    stdio: "ignore",
  });
  app.unref();
  return app;
}

/**
 * Arguments before the profile, which comes last, as the relaunch must keep them whole: a switch
 * Chromium ignores makes the command line long, near what the app hands over (runInstaller).
 */
const LONG = [
  "--remote-debugging-port=0",
  `--yourterms-test=${"x".repeat(600)}`,
];

/** The arguments of the app's main process on `profile`, as Windows has them. */
function commandLine(profile: string): string {
  const lines = run("powershell", [
    "-NoProfile",
    "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"Name='YourTerms.exe'\" | ForEach-Object CommandLine",
  ]).split(/\r?\n/);
  const main = lines.find(
    (line) => line.includes(profile) && !line.includes("--type="),
  );
  if (!main) throw new Error(`no YourTerms runs on ${profile}`);
  // The installer adds a space at the end, which Windows passes as no argument.
  return main.slice(main.indexOf(" --")).trimEnd();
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
  async function updateA(
    name: string,
    beforeClick: () => Promise<void> = async () => {},
  ) {
    const profile = path.join(work, name);
    profiles.push(profile);
    const app = launch(exe, profile);
    const window = await windowOf(profile, A);
    const args = commandLine(profile);
    // A downloads B by itself, and waits for the member's Restart to update.
    const offer = await settledStatus(window, ["ready"]);
    expect([offer.state, offer.version], ["ready", B]);
    await beforeClick();
    const consented = Date.now();
    await evaluate(
      window,
      `window.updates.install(${JSON.stringify(B)}, ${offer.action})`,
    );
    return { app, consented, profile, args };
  }

  /** The lines of the record on `profile`, kept, with the times and attempt ids taken off. */
  function record(profile: string): string[] {
    const file =
      [
        path.join(profile, "Updates", "update.log"),
        path.join(profile, "update.log"),
      ].find((each) => existsSync(each)) ?? "";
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

  /**
   * Fails unless the lines `writer` wrote hold each of `wanted`, in that order. Only per writer:
   * the app that starts and the installer that started it write at the same time.
   */
  function wrote(
    lines: string[],
    writer: "app" | "installer",
    wanted: string[],
  ) {
    inOrder(
      lines.filter((line) => line.startsWith(writer)),
      wanted,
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

  /**
   * A's update to B fails, and A comes back by itself, in its place, on its profile and arguments,
   * saying the update failed. `meanwhile` runs once Restart to update was given.
   */
  async function failsAndComesBack(
    name: string,
    why: string[],
    meanwhile: (profile: string) => Promise<void> = async () => {},
  ) {
    const { app, consented, profile, args } = await updateA(name);
    await meanwhile(profile);
    await until("A closing", 60, () =>
      app.exitCode === null ? undefined : true,
    );
    const windowA = await windowOf(profile, A);
    log(`${name}: A came back ${seconds(consented)} after Restart to update`);
    expect(commandLine(profile), args);
    const failed = await settledStatus(windowA, ["failed"]);
    expect(
      [failed.state, failed.version, failed.reason],
      ["failed", B, "unfinished"],
    );
    expect([registered(), completeIn(installed)], [A, A]);
    const lines = record(profile);
    wrote(lines, "app", [
      `app: starting ${installerOf(B)} /S --attempt --updated --remote-debugging-port --yourterms-test --user-data-dir`,
      "app: the installer took over",
      `app ${A}: started`,
    ]);
    wrote(lines, "installer", [
      `installer ${B}: started for attempt <id>`,
      `installer ${B}: YourTerms had closed`,
      `installer ${B}: moved the version there aside`,
      ...why,
      `installer ${B}: not installed; started the version that was there, exit code 2`,
    ]);
  }

  /** Runs B's installer as an update with no app behind it, from `<work>/<name>/handover`. */
  function updateByHand(
    name: string,
    env: NodeJS.ProcessEnv = process.env,
  ): {
    run: () => number;
    record: () => string[];
  } {
    const handover = path.join(work, name, "handover");
    mkdirSync(handover, { recursive: true });
    const copy = path.join(handover, installerOf(B));
    copyFileSync(path.join(folder, installerOf(B)), copy);
    profiles.push(path.join(work, name));
    return {
      run: () => {
        try {
          execFileSync(copy, ["/S", `--attempt=${name}`, "--updated"], {
            env,
            stdio: "ignore",
          });
          return 0;
        } catch (error) {
          return (error as { status: number }).status;
        }
      },
      record: () => record(path.join(work, name)),
    };
  }

  /** Each case, run in turn from a fresh install of A; every failure is reported, then the run fails. */
  const cases: [string, () => Promise<void>][] = [
    [
      // A updates itself to B: B comes up in A's place, on A's profile and its long arguments,
      // and once it runs it removes A, which the installer kept beside it until then.
      "an update",
      async () => {
        const good = await updateA("good");
        const windowB = await windowOf(good.profile, B);
        log(
          `A gave its place to B, which opened its window, ${seconds(good.consented)} after Restart to update`,
        );
        expect(good.app.exitCode !== null, true);
        expect(commandLine(good.profile), good.args);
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
        wrote(lines, "app", [
          `app: starting ${installerOf(B)} /S --attempt --updated --remote-debugging-port --yourterms-test --user-data-dir`,
          "app: the installer took over",
          `app ${B}: started`,
          `app ${B}: removed the version it replaced`,
        ]);
        wrote(lines, "installer", [
          `installer ${B}: started for attempt <id>`,
          `installer ${B}: YourTerms had closed`,
          `installer ${B}: moved the version there aside`,
          `installer ${B}: installed and started it, exit code 0`,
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
      // unfinished copy, which the shortcut still starts. The next installer puts A back first,
      // as only its own record can show, and then installs B in its place.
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
        const byHand = updateByHand("cutoff");
        expect(byHand.run(), 0);
        wrote(byHand.record(), "installer", [
          `installer ${B}: started for attempt <id>`,
          `installer ${B}: YourTerms had closed`,
          `installer ${B}: found YourTerms.old beside an unfinished install; putting it back`,
          `installer ${B}: moved the version there aside`,
          `installer ${B}: installed and started it, exit code 0`,
        ]);
        expect([registered(), completeIn(installed)], [B, B]);
      },
    ],
    [
      // A second installer while one writes B stops at once and touches nothing, which its own
      // record shows: the first one held the mutex then. A stays beside B.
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
        // With another USERNAME, which named the mutex once: the folder names it now. (Node puts
        // a missing USERNAME back from its own environment, so it is changed, not left out.)
        const env = { ...process.env, USERNAME: "someone else" };
        const second = updateByHand("second", env);
        expect(second.run(), 2);
        expect(second.record(), [
          `installer ${B}: another YourTerms installer is running (error 183); stopping, exit code 2`,
        ]);
        expect(await firstEnded, 0);
        expect(
          [registered(), completeIn(installed), completeIn(earlier)],
          [B, B, A],
        );
      },
    ],
    [
      // A runs from the copy the installer kept, under one profile, while B starts under another:
      // B leaves that copy, which a process runs, and removes it at a start once A has closed.
      "B starting while A runs from the copy kept",
      async () => {
        run(path.join(folder, installerOf(B)), ["/S"]);
        expect(
          [registered(), completeIn(installed), completeIn(earlier)],
          [B, B, A],
        );
        const first = path.join(work, "kept A");
        const second = path.join(work, "beside B");
        profiles.push(first, second);
        launch(path.join(earlier, "YourTerms.exe"), first);
        await windowOf(first, A);
        launch(exe, second);
        await windowOf(second, B);
        await until("B leaving the copy A runs from", 30, () =>
          record(second).some((line) =>
            line.startsWith(
              `app ${B}: left the version it replaced, which a process runs`,
            ),
          )
            ? true
            : undefined,
        );
        expect([completeIn(earlier)], [A]);
        await windowOf(first, A);
        stopAll();
        launch(exe, second);
        await until("B removing the copy once A has closed", 60, () =>
          existsSync(earlier) ? undefined : true,
        );
      },
    ],
    [
      // Windows refuses to start B and A alike: the record says so, and nothing claims A started.
      "Windows starting neither",
      async () => {
        // Once A runs: its files, as B's, may no longer be started.
        const { app, profile } = await updateA("neither", async () => {
          run("icacls", [programs, "/deny", `${user}:(OI)(IO)(X)`]);
        });
        try {
          await until("A closing", 60, () =>
            app.exitCode === null ? undefined : true,
          );
          await until("the installer ending", 120, () =>
            record(profile).some((line) => line.endsWith("exit code 2"))
              ? true
              : undefined,
          );
          wrote(record(profile), "installer", [
            `installer ${B}: Windows did not start the new version; putting the earlier one back`,
            `installer ${B}: not installed; Windows did not start the version that was there either, exit code 2`,
          ]);
          expect([registered(), completeIn(installed)], [A, A]);
        } finally {
          run("icacls", [programs, "/remove:d", user]);
        }
      },
    ],
    [
      // The mark of the copy kept is held when the next installer would remove that copy: it
      // removes nothing, as the mark goes first, and stops; both copies stay complete.
      "a held mark",
      async () => {
        run(path.join(folder, installerOf(B)), ["/S"]);
        const mark = path.join(earlier, "Uninstall YourTerms.exe");
        const release = path.join(work, "release mark");
        const held = path.join(work, "held mark");
        const holder = spawn(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `$h = [IO.File]::Open('${mark}', 'Open', 'Read', 'None'); Set-Content -LiteralPath '${held}' held
            while (-not (Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 20 }
            $h.Close()`,
          ],
          { stdio: "ignore" },
        );
        try {
          await until("the mark held", 30, () =>
            existsSync(held) ? true : undefined,
          );
          const byHand = updateByHand("heldmark");
          expect(byHand.run(), 2);
          wrote(byHand.record(), "installer", [
            `installer ${B}: started for attempt <id>`,
            `installer ${B}: YourTerms had closed`,
            `installer ${B}: could not remove YourTerms.old (its mark is held)`,
          ]);
          expect(
            [
              completeIn(installed),
              completeIn(earlier),
              existsSync(path.join(earlier, "resources", "app.asar")),
            ],
            [B, A, true],
          );
        } finally {
          writeFileSync(release, "");
          holder.kill();
        }
      },
    ],
    [
      // The disk fills while B is written, and a file of B is held while the installer puts A
      // back, until the record shows it waiting for that file: B goes once it can, A comes back.
      // The Programs folder moves to a small disk of its own for this, with room for A and part
      // of B.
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
        const held = path.join(work, "held");
        const release = path.join(work, "release");
        try {
          run(path.join(folder, installerOf(A)), ["/S"]);
          expect([registered(), completeIn(installed)], [A, A]);
          // Once A has moved aside, holds the first of B's files it can open alone, says which,
          // and lets it go only when told.
          const holder = spawn(
            "powershell",
            [
              "-NoProfile",
              "-Command",
              `while (-not (Test-Path -LiteralPath '${earlier}')) { Start-Sleep -Milliseconds 20 }
              while ($true) {
                foreach ($f in Get-ChildItem -LiteralPath '${installed}' -File -ErrorAction SilentlyContinue) {
                  try { $h = [IO.File]::Open($f.FullName, 'Open', 'Read', 'None') } catch { continue }
                  Set-Content -LiteralPath '${held}' $f.Name
                  while (-not (Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 20 }
                  $h.Close(); exit 0
                }
                Start-Sleep -Milliseconds 20
              }`,
            ],
            { stdio: "ignore" },
          );
          const holderEnded = new Promise((resolve) =>
            holder.once("exit", resolve),
          );
          try {
            await failsAndComesBack(
              "disk full",
              [
                `installer ${B}: the install stopped while writing its files; putting the earlier version back`,
              ],
              async (profile) => {
                await until("a file of B held", 60, () =>
                  existsSync(held) ? true : undefined,
                );
                log(`held ${readFileSync(held, "utf8").trim()} of B`);
                await until(
                  "the installer waiting for the held file",
                  60,
                  () =>
                    record(profile).some((line) =>
                      line.startsWith(
                        `installer ${B}: could not remove YourTerms yet`,
                      ),
                    )
                      ? true
                      : undefined,
                );
                writeFileSync(release, "");
                expect(await holderEnded, 0);
              },
            );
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
    for (const profile of profiles)
      for (const file of [
        path.join(profile, "Updates", "update.log"),
        path.join(profile, "update.log"),
      ])
        if (existsSync(file))
          copyFileSync(
            file,
            path.join(records, `${path.basename(profile)}.log`),
          );
    server.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (command === "build" && given) build();
else if (command === "run" && given) await check();
else throw new Error("usage: windows-update.ts build|run <folder>");
