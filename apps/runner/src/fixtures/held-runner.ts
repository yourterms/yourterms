// A runner in its own process, for the test that kills one mid-turn: its model sends some text when
// a line arrives on stdin, and never finishes. Run as `node held-runner.ts <home>`; it prints
// "ready" once it listens.
import { once } from "node:events";
import { config } from "../config.ts";
import { startRunner } from "../runner.ts";
import { scriptedModel, scriptedModels } from "./scripted-model.ts";

const home = process.argv[2];
if (home === undefined) throw new Error("usage: held-runner.ts <home>");
const { model, nextCall } = scriptedModel();
await startRunner({
  home,
  models: scriptedModels(model),
  promptSlots: config.promptSlots,
  idleTimeoutMs: null,
  locale: "en-GB",
});
process.stdout.write("ready\n");
const call = await nextCall();
await once(process.stdin, "data");
call.text("Partial reply");
