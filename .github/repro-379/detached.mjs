// Starts PowerShell as the 2026.12.1 updater did, and variants, from plain Node, and reports
// whether each ran its first statement and how it ended.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const dir = mkdtempSync(path.join(tmpdir(), "detached-"));
const variants = {
  released: { detached: true, args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"] },
  noHidden: { detached: true, args: ["-NoProfile", "-NonInteractive", "-Command"] },
  attached: { detached: false, args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"] },
};
const results = await Promise.all(Object.entries(variants).map(([name, v]) => new Promise((resolve) => {
  const mark = path.join(dir, name);
  const started = Date.now();
  const child = spawn("powershell.exe", [...v.args, `New-Item -ItemType File -Path $env:MARK | Out-Null`],
    { detached: v.detached, stdio: "ignore", windowsHide: true, env: { ...process.env, MARK: mark } });
  child.on("exit", (code, signal) => resolve(`${name}: exit ${code} ${signal ?? ""} after ${Date.now() - started} ms, ran its first statement: ${existsSync(mark)}`));
})));
console.log(results.join("\n"));
