// A start of the store in its own process, for the test of two starts on one home: run as
// `node start.ts <database path>`; it prints "starting", opens the store, prints its agents' names
// as JSON and closes.
import { Store } from "../store.ts";

const [path] = process.argv.slice(2);
if (path === undefined) throw new Error("usage: start.ts <database path>");
process.stdout.write("starting\n");
const store = new Store(
  path,
  () => {},
  () => {},
);
process.stdout.write(
  `${JSON.stringify({ agents: store.agents().map(({ name }) => name) })}\n`,
);
store.close();
