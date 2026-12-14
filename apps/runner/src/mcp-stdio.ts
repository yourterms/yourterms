// A local-program MCP server (stdio) as the official MCP client talks to it: the program runs in
// the agent's own computer, as Grok Bot runs command servers, started through `Computer.spawn`, and
// the messages are its stdin and stdout, one JSON-RPC message per line as the MCP stdio transport
// defines. The SDK's own stdio transport starts the program on the machine the runner runs on,
// which is why this one exists.
import {
  deserializeMessage,
  type Transport,
} from "@modelcontextprotocol/client";
import { LineSplitter } from "@yourterms/protocol";
import type { ComputerProcess } from "./computer-types.ts";

export function computerTransport(
  start: () => Promise<ComputerProcess>,
): Transport {
  let program: ComputerProcess | undefined;
  let closed = false;
  const transport: Transport = {
    async start() {
      const started = await start();
      // Closed while it was starting, as when connecting ran out of time: it stops at once.
      if (closed) {
        await started.kill();
        throw new Error("The transport was closed while the program started.");
      }
      program = started;
      // The protocol's own line reader, with its bound of 16 MiB, as for a message over HTTP.
      const splitter = new LineSplitter();
      const onData = (chunk: Buffer) => {
        let lines: string[];
        try {
          lines = splitter.push(chunk);
        } catch {
          // A line past the bound, or one that is not UTF-8: a broken program, which is ended.
          started.stdout.off("data", onData);
          transport.onerror?.(
            new Error(
              "The program sent a line longer than 16 MiB, or one that is not UTF-8.",
            ),
          );
          void started.kill();
          return;
        }
        for (const line of lines) receive(line);
      };
      started.stdout.on("data", onData);
      void started.exited.then(() => transport.onclose?.());
    },
    async send(message) {
      if (program === undefined) throw new Error("The program is not running.");
      const line = `${JSON.stringify(message)}\n`;
      const { stdin } = program;
      await new Promise<void>((resolve, reject) =>
        stdin.write(line, (error) => (error ? reject(error) : resolve())),
      );
    },
    async close() {
      closed = true;
      await program?.kill();
    },
  };
  function receive(line: string) {
    if (line.trim() === "") return;
    try {
      transport.onmessage?.(deserializeMessage(line));
    } catch (error) {
      transport.onerror?.(error as Error);
    }
  }
  return transport;
}
