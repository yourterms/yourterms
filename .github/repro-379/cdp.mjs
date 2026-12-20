// Drives the installed app over DevTools: switch to Latest, wait for the offer, click Update now
// (window.updates.install), then log every state until the window goes away.
const [port, target] = process.argv.slice(2);
const t = () => new Date().toISOString().slice(11, 23);
const log = (s) => console.log(`${t()} cdp: ${s}`);

async function until(what, secs, f) {
  for (const end = Date.now() + secs * 1000; Date.now() < end; ) {
    const v = await f();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what} not within ${secs} s`);
}

const ws = await until("window", 120, async () => {
  try {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return pages.find((p) => p.url.includes("main_window"))?.webSocketDebuggerUrl;
  } catch {}
});
const about = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
log(`window up: ${about["User-Agent"]}`);
const socket = new WebSocket(ws);
await new Promise((res, rej) => { socket.onopen = res; socket.onerror = rej; });
let id = 0;
const pending = new Map();
socket.onmessage = (e) => {
  const m = JSON.parse(String(e.data));
  pending.get(m.id)?.(m);
  pending.delete(m.id);
};
let closed = false;
socket.onclose = () => { closed = true; log("socket closed (the window went away)"); };
const evaluate = (expression) =>
  new Promise((resolve) => {
    const n = ++id;
    pending.set(n, (m) => resolve(m.result?.result?.value ?? m));
    socket.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
const state = () =>
  evaluate(`new Promise((r) => { let off; off = window.updates.onChange((u) => { setTimeout(() => off(), 0); r(JSON.stringify(u)); }); })`);

log(`state ${await state()}`);
await evaluate(`window.updates.setChannel("latest")`);
const offered = await until("the offer", 120, async () => {
  const s = JSON.parse(await state());
  if (!s.checking && s.status.state !== "current") return s;
});
log(`offered ${JSON.stringify(offered)}`);
if (offered.status.version !== target) throw new Error(`offered ${offered.status.version}, wanted ${target}`);
await evaluate(`window.updates.install(${JSON.stringify(target)})`);
log("clicked Update now");
let last = "";
while (!closed) {
  const s = await Promise.race([state(), new Promise((r) => setTimeout(() => r(null), 2000))]);
  if (s && s !== last) log(`state ${(last = s)}`);
  await new Promise((r) => setTimeout(r, 250));
}
