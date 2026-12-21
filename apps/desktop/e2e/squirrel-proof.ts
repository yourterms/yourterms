// Temporary: facts about Squirrel.Windows as electron-winstaller 5.4.4 vendors it, on a real
// Windows runner. `build <folder>` makes versions A and B with `just desktop-installer`; `prove
// <folder>` installs A and calls Update.exe the way Electron's autoUpdater does, printing what it
// finds. Removed before the pull request leaves draft.
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const [A, B] = ["2027.1.1", "2027.1.2"];
const [command, given] = process.argv.slice(2);
const folder = path.resolve(given ?? "");
const out = path.join(root, "apps/desktop/out/make/squirrel.windows/x64");
const log = (line: string) => console.log(`proof: ${line}`);
const sh = (program: string, args: string[], shell = false) =>
  execFileSync(program, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell,
  });
const ps = (script: string) =>
  sh("powershell", [
    "-NoProfile",
    "-Command",
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`,
  ]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function build(): void {
  mkdirSync(folder, { recursive: true });
  for (const version of [A, B]) {
    const since = Date.now();
    sh("python", ["scripts/version.py", "stamp", version]);
    execFileSync(
      "pnpm --filter @yourterms/desktop exec electron-forge make --platform=win32 --arch=x64",
      { cwd: root, stdio: "inherit", shell: true },
    );
    log(`built ${version} in ${((Date.now() - since) / 1000).toFixed(0)} s`);
    const to = path.join(folder, version);
    mkdirSync(to, { recursive: true });
    for (const file of readdirSync(out)) {
      log(`  ${version}: ${file}`);
      copyFileSync(path.join(out, file), path.join(to, file));
    }
    rmSync(path.join(root, "apps/desktop/out"), {
      recursive: true,
      force: true,
    });
  }
}

const home = path.join(process.env.LOCALAPPDATA ?? "", "YourTerms");
const update = path.join(home, "Update.exe");
const stub = path.join(home, "YourTerms.exe");

/** The YourTerms processes: path and command line. */
const processes = () =>
  ps(
    "Get-CimInstance Win32_Process -Filter \"Name='YourTerms.exe'\" | ForEach-Object { $_.ProcessId.ToString() + ' ' + $_.CommandLine }",
  ).trim();
const killAll = () => {
  try {
    sh("taskkill", ["/F", "/T", "/IM", "YourTerms.exe"]);
  } catch {}
};

/** The version of the app whose window opened on `profile`, within `limit` seconds, or null. */
async function versionOn(profile: string, limit = 60): Promise<string | null> {
  for (const end = Date.now() + limit * 1000; Date.now() < end; ) {
    try {
      const port = readFileSync(
        path.join(profile, "DevToolsActivePort"),
        "utf8",
      ).split("\n")[0];
      const about = await (
        await fetch(`http://127.0.0.1:${port}/json/version`)
      ).text();
      const match = / YourTerms\/(\S+) /.exec(about);
      if (match) return match[1];
    } catch {}
    await sleep(500);
  }
  return null;
}

function tree(): string {
  return ps(
    `Get-ChildItem -LiteralPath '${home}' -Force | ForEach-Object { $_.Name + $(if ($_.PSIsContainer) { '\\' } else { ' ' + $_.Length }) }`,
  );
}

const shortcuts = () =>
  ps(`$sh = New-Object -ComObject WScript.Shell
  foreach ($dir in @([Environment]::GetFolderPath('StartMenu') + '\\Programs', [Environment]::GetFolderPath('Desktop'))) {
    Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | Where-Object Name -like '*YourTerms*' | ForEach-Object {
      $l = $sh.CreateShortcut($_.FullName); $_.FullName + ' -> ' + $l.TargetPath + ' ' + $l.Arguments + ' (in ' + $l.WorkingDirectory + ')'
    }
  }`);

const uninstallEntry = () =>
  ps(
    "Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\YourTerms' -ErrorAction SilentlyContinue | Format-List | Out-String",
  );

const squirrelLog = () =>
  [path.join(home, "SquirrelSetup.log"), path.join(home, "packages", "SquirrelSetup.log")]
    .filter(existsSync)
    .map((file) => `--- ${file}\n${readFileSync(file, "utf8")}`)
    .join("\n");

function run(program: string, args: string[]): string {
  const since = Date.now();
  try {
    const output = execFileSync(program, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return `exit 0 in ${Date.now() - since} ms: ${output.trim().split("\n").slice(-3).join(" | ")}`;
  } catch (error) {
    const e = error as { status: number; stdout: string; stderr: string };
    return `exit ${e.status} in ${Date.now() - since} ms: ${String(e.stdout).trim().split("\n").slice(-3).join(" | ")} ${String(e.stderr).trim().slice(-400)}`;
  }
}

/** Starts the root stub on `profile` and returns which version opened, if any. */
async function viaStub(profile: string, extra: string[] = []) {
  const child = spawn(
    stub,
    ["--remote-debugging-port=0", `--user-data-dir=${profile}`, ...extra],
    { detached: true, stdio: "ignore" },
  );
  const code = await new Promise((r) => child.once("exit", r));
  return { stubExit: code, version: await versionOn(profile, 30) };
}

async function prove(): Promise<void> {
  if (process.env.CI !== "true") throw new Error("CI only");
  const work = path.join(process.env.RUNNER_TEMP ?? "", "proof Ü dir");
  mkdirSync(work, { recursive: true });
  const nupkg = (v: string) => path.join(folder, v, `YourTerms-${v}-full.nupkg`);
  log(`A's files: ${readdirSync(path.join(folder, A)).join(", ")}`);
  log(`A's RELEASES: ${readFileSync(path.join(folder, A, "RELEASES"), "utf8")}`);

  // 1. Setup.exe of A.
  let since = Date.now();
  log(`Setup A: ${run(path.join(folder, A, `YourTerms-Setup-${A}-x64.exe`), [])}`);
  log(`Setup A returned after ${Date.now() - since} ms`);
  await sleep(8000);
  log(`processes after Setup A:\n${processes()}`);
  log(`install folder:\n${tree()}`);
  log(`app-${A}: ${readdirSync(path.join(home, `app-${A}`)).join(", ")}`);
  log(`shortcuts:\n${shortcuts()}`);
  log(`uninstall entry:\n${uninstallEntry()}`);
  log(`Squirrel's log after install:\n${squirrelLog()}`);
  killAll();
  await sleep(2000);

  // 2. A local folder holding only B's package: does --checkForUpdate take it, and write RELEASES?
  const bare = path.join(work, "feed bare");
  mkdirSync(bare, { recursive: true });
  copyFileSync(nupkg(B), path.join(bare, path.basename(nupkg(B))));
  log(`--checkForUpdate on a folder with only the package: ${run(update, ["--checkForUpdate", bare])}`);
  log(`that folder now: ${readdirSync(bare).join(", ")}`);
  if (existsSync(path.join(bare, "RELEASES")))
    log(`its RELEASES: ${readFileSync(path.join(bare, "RELEASES"), "utf8")} (built: ${readFileSync(path.join(folder, B, "RELEASES"), "utf8")})`);

  // 3. A runs; B applied from a local folder with RELEASES and the package, as Electron does it.
  const feed = path.join(work, "feed");
  mkdirSync(feed, { recursive: true });
  copyFileSync(nupkg(B), path.join(feed, path.basename(nupkg(B))));
  copyFileSync(path.join(folder, B, "RELEASES"), path.join(feed, "RELEASES"));
  const p1 = path.join(work, "profile one");
  log(`A by the stub: ${JSON.stringify(await viaStub(p1))}`);
  log(`--checkForUpdate: ${run(update, ["--checkForUpdate", feed])}`);
  since = Date.now();
  log(`--update while A runs: ${run(update, ["--update", feed])}`);
  log(`install folder after --update:\n${tree()}`);
  log(`packages: ${readdirSync(path.join(home, "packages")).join(", ")}; RELEASES: ${readFileSync(path.join(home, "packages", "RELEASES"), "utf8")}`);
  log(`processes after --update:\n${processes()}`);
  log(`shortcuts after --update:\n${shortcuts()}`);
  log(`uninstall entry after --update:\n${uninstallEntry()}`);
  log(`A on profile one still: ${await versionOn(p1, 5)}`);

  // 4. A second profile started now: which version?
  const p2 = path.join(work, "profile two");
  log(`second profile by the stub while A runs: ${JSON.stringify(await viaStub(p2))}`);
  // 5. A second --update while B is installed: what does it say?
  log(`--checkForUpdate again: ${run(update, ["--checkForUpdate", feed])}`);
  killAll();
  await sleep(2000);

  // 6. --processStartAndWait from a parent that ends at once, as quitAndInstall: what starts?
  ps(`Start-Process -FilePath '${update}' -ArgumentList '--processStartAndWait','YourTerms.exe'`);
  await sleep(10000);
  log(`after --processStartAndWait:\n${processes()}`);
  killAll();
  await sleep(2000);

  // 7. A damaged B: an unfinished mark, a missing exe, a missing app.asar.
  const appB = path.join(home, `app-${B}`);
  writeFileSync(path.join(appB, ".not-finished"), "");
  log(`B marked unfinished, stub: ${JSON.stringify(await viaStub(path.join(work, "p7a")))}`);
  killAll();
  ps(`Start-Process -FilePath '${update}' -ArgumentList '--processStart','YourTerms.exe'`);
  await sleep(10000);
  log(`B marked unfinished, --processStart:\n${processes()}`);
  killAll();
  rmSync(path.join(appB, ".not-finished"));
  await sleep(2000);

  renameSync(path.join(appB, "YourTerms.exe"), path.join(appB, "YourTerms.exe.gone"));
  log(`B without its exe, stub: ${JSON.stringify(await viaStub(path.join(work, "p7b")))}`);
  log(`B without its exe, --processStart: ${run(update, ["--processStart", "YourTerms.exe"])}`);
  await sleep(5000);
  log(`processes:\n${processes()}`);
  killAll();
  renameSync(path.join(appB, "YourTerms.exe.gone"), path.join(appB, "YourTerms.exe"));
  await sleep(2000);

  const asar = path.join(appB, "resources", "app.asar");
  renameSync(asar, `${asar}.gone`);
  log(`B without app.asar, stub: ${JSON.stringify(await viaStub(path.join(work, "p7c")))}`);
  log(`processes:\n${processes()}`);
  killAll();
  renameSync(`${asar}.gone`, asar);
  await sleep(2000);

  // 8. B that Windows will not start.
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  sh("icacls", [appB, "/deny", `${user}:(OI)(CI)(X)`]);
  log(`B not startable, stub: ${JSON.stringify(await viaStub(path.join(work, "p8")))}`);
  log(`processes:\n${processes()}`);
  killAll();
  sh("icacls", [appB, "/remove:d", user]);

  log(`Squirrel's log after the update:\n${squirrelLog()}`);

  // 9. Uninstall.
  log(`--uninstall: ${run(update, ["--uninstall"])}`);
  await sleep(5000);
  log(`after uninstall, folder: ${existsSync(home) ? tree() : "gone"}`);
  log(`shortcuts:\n${shortcuts()}`);
  log(`uninstall entry:\n${uninstallEntry()}`);
}

if (command === "build" && given) build();
else if (command === "prove" && given) await prove();
else throw new Error("usage: squirrel-proof.ts build|prove <folder>");
