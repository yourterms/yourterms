// The Windows app's update on a real Windows machine (docs/releasing.md#installing-an-update), which
// only Windows' rules for processes and files, the real Setup and Squirrel.Windows can show. In two
// parts, run by the full tier's windows-update job:
//
// - `build <folder>`: builds the app twice from this checkout with Electron Forge's Squirrel maker,
//   as version A and version B, with a throwaway Stable key built in for the real one and a local
//   stand-in for GitHub's release list, as the updater's tests put theirs, and signs B's list with
//   that key. The checkout's files it changes for the builds are put back when it ends.
// - `run <folder>`: installs A with its Setup and checks, against the stand-in serving B, that a
//   download alone changes nothing a start opens, that A's Restart to update opens B, what a
//   restart held back or tried from a second profile does, and what Squirrel leaves when B's folder
//   is cut off, damaged or will not start, and that running Setup again repairs it; and that a member
//   on one of the two releases installed by NSIS moves over by uninstalling it and running Setup. It
//   refuses to run outside CI or where YourTerms is installed, as it replaces the installed app.
//   Each `fact:` line it prints is something it saw, which docs/releasing.md reports.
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
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const [A, B] = ["2027.1.1", "2027.1.2"];
const setupOf = (version: string) => `YourTerms-Setup-${version}-x64.exe`;
const packageOf = (version: string) => `YourTerms-${version}-full.nupkg`;
const listOf = (version: string) => `YourTerms-${version}-x64-RELEASES`;
/** Where the stand-in for GitHub listens; built into both versions. */
const base = "http://127.0.0.1:47613";
/** The two releases NSIS installed, which members move from by hand. */
const NSIS = ["2026.12.1", "2026.12.2"];
const [command, given] = process.argv.slice(2);
const folder = path.resolve(given ?? "");

const run = (program: string, args: string[]) =>
  execFileSync(program, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const ps = (script: string) =>
  run("powershell", [
    "-NoProfile",
    "-Command",
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`,
  ]).trim();
const log = (line: string) => console.log(`windows-update: ${line}`);
const fact = (line: string) => console.log(`windows-update: fact: ${line}`);
const seconds = (since: number) =>
  `${((Date.now() - since) / 1000).toFixed(1)} s`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    await sleep(every);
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
    const out = path.join(root, "apps/desktop/out/make/squirrel.windows/x64");
    for (const version of [A, B]) {
      const since = Date.now();
      run("python", ["scripts/version.py", "stamp", version]);
      rmSync(path.join(root, "apps/desktop/out/make"), {
        recursive: true,
        force: true,
      });
      // As `just desktop-installer` builds it.
      execFileSync(
        "pnpm --filter @yourterms/desktop exec electron-forge make --platform=win32 --arch=x64",
        { cwd: root, stdio: "inherit", shell: true },
      );
      fact(`Forge packaged and made ${version} in ${seconds(since)}`);
      for (const [from, to] of [
        [setupOf(version), setupOf(version)],
        [packageOf(version), packageOf(version)],
        [listOf(version), listOf(version)],
      ] as const)
        copyFileSync(path.join(out, from), path.join(folder, to));
    }
    const sums = path.join(folder, "SHA256SUMS");
    const sum = (name: string) =>
      createHash("sha256")
        .update(readFileSync(path.join(folder, name)))
        .digest("hex");
    writeFileSync(
      sums,
      [listOf(B), packageOf(B)]
        .sort()
        .map((name) => `${sum(name)}  ${name}\n`)
        .join(""),
    );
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
      return undefined; // not started yet, or an earlier app going away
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
  const reply = await Promise.race([answer, timeout]).finally(() =>
    clearTimeout(timer),
  );
  socket.close();
  const { result } = JSON.parse(reply);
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
  const local = process.env.LOCALAPPDATA ?? "";
  const home = path.join(local, "YourTerms");
  const stub = path.join(home, "YourTerms.exe");
  const updateExe = path.join(home, "Update.exe");
  const nsisHome = path.join(local, "Programs", "YourTerms");
  const profile = path.join(process.env.APPDATA ?? "", "YourTerms");
  const uninstallKey =
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\YourTerms";
  const registered = (value = "DisplayVersion") => {
    try {
      return run("reg", ["query", uninstallKey, "/v", value])
        .match(new RegExp(`${value}\\s+REG_SZ\\s+(.+)`))?.[1]
        ?.trim();
    } catch {
      return undefined; // no entry
    }
  };
  // It kills every YourTerms, replaces the installed app with test builds and deletes its
  // profile, so it runs only where nothing of a person's is at stake.
  if (
    process.env.CI !== "true" ||
    registered() ||
    existsSync(home) ||
    existsSync(nsisHome)
  )
    throw new Error(
      "windows-update.ts run refuses to run outside CI or where YourTerms is installed (docs/testing.md#tiers-and-time-limits)",
    );

  // A second profile's path, with a space and a letter outside ASCII.
  const work = mkdtempSync(path.join(tmpdir(), "windows-update Ü "));

  // The stand-in for GitHub: Stable's request for the release GitHub marks latest, with B, and
  // Latest's list, which offers nothing, so a switch to Latest withdraws B.
  const signature = readFileSync(path.join(folder, "SHA256SUMS.sig"), "utf8");
  const files = [listOf(B), packageOf(B), "SHA256SUMS"];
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
    } else if (url.startsWith("/releases?")) {
      response.setHeader("Content-Type", "application/json");
      response.end("[]");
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
  const downloads = () =>
    asked.filter((url) => url === `/files/${packageOf(B)}`).length;

  /** The main processes of YourTerms: their ids, programs and command lines. */
  const apps = () =>
    (
      JSON.parse(
        ps(
          "@(Get-CimInstance Win32_Process -Filter \"Name='YourTerms.exe'\" | Select-Object ProcessId, ExecutablePath, CommandLine) | ConvertTo-Json -Compress",
        ) || "[]",
      ) as {
        ProcessId: number;
        ExecutablePath: string | null;
        CommandLine: string | null;
      }[]
    )
      // A process that is ending can have neither.
      .flatMap(({ ProcessId, ExecutablePath, CommandLine }) =>
        ExecutablePath && CommandLine && !CommandLine.includes("--type=")
          ? [{ ProcessId, ExecutablePath, CommandLine }]
          : [],
      );
  /** The app on `on`, a profile's folder, or on the default profile when null. */
  const appOn = (on: string | null) =>
    apps().find((each) =>
      on === null
        ? !each.CommandLine.includes("--user-data-dir")
        : each.CommandLine.includes(on),
    );
  /** The version folder the app on `on` runs from, or undefined when none runs there. */
  const runningFrom = (on: string | null) =>
    appOn(on)?.ExecutablePath.split(path.sep).at(-2);
  const stopAll = () => {
    try {
      run("taskkill", ["/F", "/T", "/IM", "YourTerms.exe"]);
    } catch {
      // taskkill fails when no YourTerms runs
    }
  };
  const folders = () =>
    existsSync(home)
      ? readdirSync(home).filter((name) => name.startsWith("app-"))
      : [];

  /** Runs `setup` silently, as a member's second run of it does, after ending every app. */
  async function setup(version: string): Promise<void> {
    const since = Date.now();
    run(path.join(folder, setupOf(version)), ["--silent"]);
    log(`Setup of ${version} ran in ${seconds(since)}`);
  }

  /** A fresh install of A with a fresh profile, as a first install makes it. */
  async function installA(): Promise<void> {
    stopAll();
    // The processes taskkill ended can hold the profile for a moment.
    await until("the earlier profile to go", 30, () => {
      try {
        rmSync(profile, { recursive: true, force: true });
        return true;
      } catch {
        return undefined;
      }
    });
    await setup(A);
    stopAll();
    expect([folders(), registered()], [[`app-${A}`], A]);
  }

  /** Starts the app as its shortcut does, through Squirrel's stub, with `args`. */
  function launch(args: string[] = []): ChildProcess {
    const app = spawn(stub, ["--remote-debugging-port=0", ...args], {
      detached: true,
      stdio: "ignore",
    });
    app.unref();
    return app;
  }

  /** A on `on` (the default profile when null), once it has downloaded B and waits to restart. */
  async function readyOn(on: string | null) {
    const dir = on ?? profile;
    rmSync(path.join(dir, "DevToolsActivePort"), { force: true });
    launch(on ? [`--user-data-dir=${on}`] : []);
    const window = await windowOf(dir, A);
    const offer = await settledStatus(window, ["ready"]);
    expect([offer.state, offer.version], ["ready", B]);
    return { window, offer, pid: appOn(on)?.ProcessId };
  }

  const gone = (pid: number | undefined) =>
    until("the app closing", 120, () =>
      apps().some((each) => each.ProcessId === pid) ? undefined : true,
    );

  /** What the stub opens now: the version folder of the app that runs after it, or "nothing". */
  async function whatOpens(through: "stub" | "Update.exe"): Promise<string> {
    stopAll();
    await sleep(1000);
    if (through === "stub")
      spawn(stub, [], { detached: true, stdio: "ignore" }).unref();
    else
      ps(
        `Start-Process -FilePath '${updateExe}' -ArgumentList '--processStart','YourTerms.exe'`,
      );
    await sleep(15_000);
    const started = runningFrom(null) ?? "nothing";
    stopAll();
    return started;
  }

  /** B's package and list as a feed, as the app hands them to the built-in updater. */
  const feed = path.join(work, "feed");
  mkdirSync(feed);
  copyFileSync(path.join(folder, packageOf(B)), path.join(feed, packageOf(B)));
  copyFileSync(path.join(folder, listOf(B)), path.join(feed, "RELEASES"));

  /** After B's folder went wrong: Setup run again repairs it, and opens B. */
  async function repairs(): Promise<void> {
    await setup(B);
    expect(folders(), [`app-${B}`]);
    expect(await whatOpens("stub"), `app-${B}`);
  }

  /** Each case, run in turn; every failure is reported, then the run fails. */
  const cases: [string, () => Promise<void>][] = [
    [
      // Ready means only that our own checked files wait: no start opens B until the member's
      // Restart to update, and a switch of channel withdraws it.
      "a download alone changes nothing a start opens",
      async () => {
        await installA();
        const { window, pid } = await readyOn(null);
        expect(folders(), [`app-${A}`]);
        await evaluate(window, "window.close()");
        await gone(pid);
        const again = await readyOn(null);
        fact(
          `quit with B ready and opened again: ${runningFrom(null)}, B downloaded ${downloads()} times`,
        );
        expect([runningFrom(null), downloads()], [`app-${A}`, 1]);
        await evaluate(again.window, `window.updates.setChannel("latest")`);
        expect(
          (await settledStatus(again.window, ["current"])).state,
          "current",
        );
        await evaluate(again.window, "window.close()");
        await gone(again.pid);
        rmSync(path.join(profile, "DevToolsActivePort"), { force: true });
        launch();
        await windowOf(profile, A);
        fact(
          `switched to a channel without B, quit and opened again: ${runningFrom(null)}`,
        );
        expect([runningFrom(null), folders()], [`app-${A}`, [`app-${A}`]]);
      },
    ],
    [
      // A updates itself to B on the member's click: B opens on A's profile, from its own folder,
      // beside A's, and its start clears the version A recorded.
      "an update",
      async () => {
        await installA();
        const { window, offer, pid } = await readyOn(null);
        const clicked = Date.now();
        await evaluate(
          window,
          `window.updates.install(${JSON.stringify(B)}, ${offer.action})`,
        );
        await gone(pid);
        fact(
          `from Restart to update to A closed (the built-in updater getting B ready included): ${seconds(clicked)}`,
        );
        await until("B starting", 60, () => runningFrom(null) ?? undefined);
        fact(
          `from Restart to update to B running: ${seconds(clicked)}; B runs from ${runningFrom(null)} with ${JSON.stringify(apps().map((each) => each.CommandLine.split('" ').slice(1).join('" ')))}`,
        );
        expect(runningFrom(null), `app-${B}`);
        await until("B clearing the version A recorded", 60, () =>
          JSON.parse(readFileSync(path.join(profile, "updates.json"), "utf8"))
            .unresolved.length === 0
            ? true
            : undefined,
        );
        fact(
          `after the update: folders ${folders()}, entry ${registered()} with icon ${registered("DisplayIcon")}`,
        );
        expect([folders().sort(), registered()], [[`app-${A}`, `app-${B}`], B]);
      },
    ],
    [
      // Files attached while the built-in updater gets B ready hold the restart back: the window
      // asks, B is installed meanwhile, and the question's Restart then restarts at once. The
      // profile's path has a space and a letter outside ASCII, and the restart leaves it behind.
      "a restart held back, then given",
      async () => {
        await installA();
        const second = path.join(work, "held back");
        const { window, offer, pid } = await readyOn(second);
        await evaluate(
          window,
          `window.updates.install(${JSON.stringify(B)}, ${offer.action}); window.updates.setFilesHeld(true)`,
        );
        const asking = await settledStatus(window, ["asking", "failed"]);
        fact(
          `files attached during the native step: ${asking.state}, folders then ${folders()}`,
        );
        expect([asking.state, runningFrom(second)], ["asking", `app-${A}`]);
        const confirmed = Date.now();
        await evaluate(
          window,
          `window.updates.install(${JSON.stringify(B)}, ${asking.action})`,
        );
        await gone(pid);
        await until("B starting", 60, () => runningFrom(null) ?? undefined);
        fact(
          `the question's Restart to B running: ${seconds(confirmed)}; B on the second profile: ${runningFrom(second) ?? "no"}, on the default one: ${runningFrom(null)}`,
        );
        expect(runningFrom(null), `app-${B}`);
      },
    ],
    [
      // Two profiles run A; one updates to B. The other keeps running A from A's folder, and its
      // own Restart to update then finds B installed already.
      "an update while a second profile runs",
      async () => {
        await installA();
        const second = path.join(work, "second");
        const other = await readyOn(second);
        const { window, offer, pid } = await readyOn(null);
        await evaluate(
          window,
          `window.updates.install(${JSON.stringify(B)}, ${offer.action})`,
        );
        await gone(pid);
        await until("B starting", 60, () => runningFrom(null) ?? undefined);
        expect(
          [runningFrom(null), runningFrom(second)],
          [`app-${B}`, `app-${A}`],
        );
        await evaluate(
          other.window,
          `window.updates.install(${JSON.stringify(B)}, ${other.offer.action})`,
        );
        const then = await settledStatus(other.window, ["failed"]);
        fact(
          `the second profile's Restart to update with B installed by the first: ${then.state} (${then.reason}), still ${runningFrom(second)}`,
        );
      },
    ],
    [
      // Squirrel's --update cut off at a few points, then what a start opens.
      "an update cut off",
      async () => {
        for (const after of [300, 1500, 4000]) {
          await installA();
          const update = spawn(updateExe, ["--update", feed], {
            stdio: "ignore",
          });
          await sleep(after);
          try {
            run("taskkill", ["/F", "/T", "/PID", String(update.pid)]);
          } catch {}
          const releases = readFileSync(
            path.join(home, "packages", "RELEASES"),
            "utf8",
          );
          const left = folders().map(
            (name) =>
              `${name} (${readdirSync(path.join(home, name)).length} entries)`,
          );
          fact(
            `--update cut off after ${after} ms: ${left.join(", ")}; RELEASES names ${releases.match(/\S+\.nupkg/g)}; the stub opens ${await whatOpens("stub")}, Update.exe opens ${await whatOpens("Update.exe")}`,
          );
          await repairs();
        }
      },
    ],
    [
      // A higher folder with nothing in it, as an extraction cut off just after it began.
      "a higher empty folder",
      async () => {
        await installA();
        mkdirSync(path.join(home, "app-2099.1.1"));
        fact(
          `an empty app-2099.1.1 beside A: the stub opens ${await whatOpens("stub")}, Update.exe opens ${await whatOpens("Update.exe")}`,
        );
        await repairs();
      },
    ],
    [
      // B installed, then missing its program, as after an antivirus took it.
      "B without its program",
      async () => {
        await installA();
        run(updateExe, ["--update", feed]);
        rmSync(path.join(home, `app-${B}`, "YourTerms.exe"));
        fact(
          `B without YourTerms.exe: the stub opens ${await whatOpens("stub")}, Update.exe opens ${await whatOpens("Update.exe")}`,
        );
        await repairs();
      },
    ],
    [
      // B installed with its app.asar cut short: its fuses refuse it.
      "B damaged",
      async () => {
        await installA();
        run(updateExe, ["--update", feed]);
        truncateSync(
          path.join(home, `app-${B}`, "resources", "app.asar"),
          4096,
        );
        fact(
          `B with a damaged app.asar: the stub opens ${await whatOpens("stub")}`,
        );
        await repairs();
      },
    ],
    [
      // B installed where Windows will not start it.
      "B that will not start",
      async () => {
        await installA();
        run(updateExe, ["--update", feed]);
        const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
        const appB = path.join(home, `app-${B}`);
        run("icacls", [appB, "/deny", `${user}:(OI)(CI)(X)`]);
        try {
          fact(
            `B that Windows will not start: the stub opens ${await whatOpens("stub")}, Update.exe opens ${await whatOpens("Update.exe")}`,
          );
        } finally {
          run("icacls", [appB, "/remove:d", user]);
        }
        await repairs();
      },
    ],
    [
      // Setup run again while the app runs, with files attached to a message not sent.
      "Setup while the app runs",
      async () => {
        await installA();
        const { window, pid } = await readyOn(null);
        await evaluate(window, "window.updates.setFilesHeld(true)");
        writeFileSync(path.join(profile, "kept"), "");
        await setup(B);
        fact(
          `Setup of B while A ran with files held: A ${apps().some((each) => each.ProcessId === pid) ? "still runs" : "was ended"}; folders ${folders()}; profile kept: ${existsSync(path.join(profile, "kept"))}`,
        );
        expect(
          [folders(), existsSync(path.join(profile, "kept"))],
          [[`app-${B}`], true],
        );
      },
    ],
    [
      // Squirrel's uninstall: the program and its entry go, the profile stays.
      "an uninstall",
      async () => {
        await installA();
        launch();
        await windowOf(profile, A);
        run(updateExe, ["--uninstall"]);
        await sleep(5000);
        fact(
          `after --uninstall: the app ${apps().length ? "still runs" : "was ended"}; ${existsSync(home) ? `left ${readdirSync(home)}` : "its folder is gone"}; entry ${registered() ?? "gone"}; profile kept: ${existsSync(profile)}`,
        );
        expect([registered(), existsSync(profile)], [undefined, true]);
        stopAll();
        rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      },
    ],
    ...NSIS.map((version): [string, () => Promise<void>] => [
      // A member on a release NSIS installed closes it, uninstalls it and runs the new Setup:
      // their profile stays, and the new shortcuts open the new app.
      `moving from ${version}`,
      async () => {
        stopAll();
        rmSync(home, { recursive: true, force: true, maxRetries: 5 });
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
        const old = path.join(work, setupOf(version));
        const response = await fetch(
          `https://github.com/yourterms/yourterms/releases/download/v${version}/${setupOf(version)}`,
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        writeFileSync(old, Buffer.from(await response.arrayBuffer()));
        run(old, ["/S"]);
        expect(registered(), version);
        spawn(path.join(nsisHome, "YourTerms.exe"), [], {
          detached: true,
          stdio: "ignore",
        }).unref();
        await until("the old app writing its profile", 60, () =>
          existsSync(profile) ? true : undefined,
        );
        writeFileSync(
          path.join(profile, "updates.json"),
          `${JSON.stringify({ channel: "latest", automatic: true, unresolved: [] })}\n`,
        );
        stopAll();
        await sleep(1000);
        run(path.join(nsisHome, "Uninstall YourTerms.exe"), ["/S"]);
        await until("the old app's uninstall", 60, () =>
          existsSync(nsisHome) || registered() ? undefined : true,
        );
        await setup(A);
        const link = ps(
          "(Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('Programs')) -Recurse -Filter 'YourTerms.lnk' | Select-Object -First 1).FullName",
        );
        const shortcut = ps(
          `(New-Object -ComObject WScript.Shell).CreateShortcut('${link}').TargetPath`,
        );
        fact(`the Start menu shortcut: ${link}`);
        rmSync(path.join(profile, "DevToolsActivePort"), { force: true });
        spawn(shortcut, ["--remote-debugging-port=0"], {
          detached: true,
          stdio: "ignore",
        }).unref();
        const window = await windowOf(profile, A);
        const channel = await evaluate(
          window,
          "new Promise((resolve) => window.updates.onChange((updates) => resolve(updates.channel)))",
        );
        fact(
          `from ${version}: uninstalled, then Setup: entry ${registered()}, Start menu shortcut ${shortcut}, the profile's channel ${channel}`,
        );
        expect([registered(), shortcut, channel], [A, stub, "latest"]);
        stopAll();
      },
    ]),
  ];

  const started = Date.now();
  const failed: string[] = [];
  try {
    for (const [name, steps] of cases) {
      const since = Date.now();
      try {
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
    server.close();
    // Squirrel's own log, of every case.
    const squirrelLog = path.join(home, "SquirrelSetup.log");
    if (existsSync(squirrelLog))
      copyFileSync(squirrelLog, path.join(folder, "SquirrelSetup.log"));
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (command === "build" && given) build();
else if (command === "run" && given) await check();
else throw new Error("usage: windows-update.ts build|run <folder>");
