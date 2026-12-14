// A local-program MCP server for the tests: one JSON-RPC message per line on stdin and stdout, as
// the MCP specification's stdio transport says. Plain CommonJS, so the agent image's Node runs it
// as it is. Its one tool reads an environment variable, to show the values reach the program; given
// `--flood`, it answers with a 17 MiB line instead, past the host's bound on a message, and given
// `--bad-utf8`, with a line holding a byte that is not UTF-8. Given `--slow`, it holds a call open
// until the test writes `answer` in its working folder, which holds the answer's text, and sends
// progress for it each time the test writes `progress` there, as a server busy with a long call
// does; it writes each call's ID to `called` as it holds it, and each cancellation's request ID to
// `cancelled`. It writes its process ID to `mcp-server.pid` in its working folder, to show it
// stops.
const {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { createInterface } = require("node:readline");

writeFileSync("mcp-server.pid", String(process.pid));
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** The calls held open with `--slow`, by request ID, with their progress tokens. */
const held = new Map();
setInterval(() => {
  if (existsSync("progress")) {
    rmSync("progress");
    for (const token of held.values())
      send({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: token, progress: 1 },
      });
  }
  if (existsSync("answer")) {
    const text = readFileSync("answer", "utf8");
    rmSync("answer");
    for (const id of held.keys())
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }] },
      });
    held.clear();
  }
}, 20).unref();

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "notifications/cancelled") {
    held.delete(message.params.requestId);
    appendFileSync("cancelled", `${message.params.requestId}\n`);
  }
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize")
    return reply({
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "stdio-fixture", version: "1.0.0" },
    });
  if (message.method === "tools/list")
    return reply({
      tools: [
        {
          name: "read_env",
          description: "Reads an environment variable.",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
          },
        },
      ],
    });
  if (message.method === "tools/call" && process.argv[2] === "--bad-utf8")
    return process.stdout.write(
      Buffer.concat([
        Buffer.from(
          `{"jsonrpc":"2.0","id":${message.id},"result":{"content":[{"type":"text","text":"`,
        ),
        Buffer.from([0xff]),
        Buffer.from(`"}]}}\n`),
      ]),
    );
  if (message.method === "tools/call" && process.argv[2] === "--slow") {
    held.set(message.id, message.params._meta?.progressToken);
    return appendFileSync("called", `${message.id}\n`);
  }
  if (message.method === "tools/call")
    return reply({
      content: [
        {
          type: "text",
          text:
            process.argv[2] === "--flood"
              ? "x".repeat(17 * 1024 * 1024)
              : (process.env[message.params.arguments.name] ?? ""),
        },
      ],
    });
  send({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "Method not found" },
  });
});
