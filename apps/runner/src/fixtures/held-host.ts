// An agent host in its own process, for the tests that kill one while a tool call runs: its model
// asks for a call that fails at once, then for a command that runs for a while; or, given `ask`,
// asks the user a question and runs a command for a while in the same model call. Its computers
// are plain processes under `<home>/computers`. Run as `node held-host.ts <home> [ask]`; it prints
// "ready" once it listens.
import { join } from "node:path";
import { config } from "../config.ts";
import { startRunner } from "../runner.ts";
import { localComputers } from "./local-computers.ts";
import { scriptedModel, scriptedModels } from "./scripted-model.ts";

const [home, script] = process.argv.slice(2);
if (home === undefined) throw new Error("usage: held-host.ts <home> [ask]");
const { model, nextCall } = scriptedModel();
await startRunner({
  home,
  models: scriptedModels(model),
  promptSlots: config.promptSlots,
  idleTimeoutMs: null,
  locale: "en-GB",
  host: {
    listen: { port: 0, addresses: ["127.0.0.1"] },
    computers: localComputers(join(home, "computers")),
    searchUrl: "http://127.0.0.1:9/unused",
  },
});
process.stdout.write("ready\n");
const first = await nextCall();
if (script === "ask") {
  first.toolCall("ask_user", {
    questions: [
      { header: "Question", question: "Which year?", options: ["2025"] },
    ],
  });
  first.toolCall("shell", { command: "sleep 10", description: "Wait" });
  first.finish("tool-calls");
} else {
  first.toolCall("read_file", { path: "missing.txt" });
  first.finish("tool-calls");
}
const second = await nextCall();
second.toolCall("shell", { command: "sleep 10", description: "Wait" });
second.finish("tool-calls");
