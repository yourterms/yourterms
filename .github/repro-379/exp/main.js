// Starts probes the ways an app can start a helper, then quits, to see which outlive it.
const { app } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");
const out = process.argv[process.argv.length - 1];
const probe = path.join(__dirname, "probe.ps1");
const ps = (name, mode, detached) =>
  spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", probe, name, out, mode],
    { detached, stdio: "ignore", windowsHide: true }).unref();
app.whenReady().then(() => {
  require("node:fs").writeFileSync(path.join(out, "main.txt"), `pid ${process.pid} electron ${process.versions.electron}\n`);
  ps("detached", "direct", true);
  ps("attached", "direct", false);
  ps("breakaway", "breakaway", true);
  ps("wmi", "wmi", true);
  setTimeout(() => {
    require("node:fs").appendFileSync(path.join(out, "main.txt"), `quit ${new Date().toISOString()}\n`);
    app.quit();
  }, 6000);
});
