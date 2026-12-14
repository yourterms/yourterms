// The stdio transport into the agent's computer, on a plain-process computer.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import type { ComputerProcess } from "./computer-types.ts";
import { localComputers } from "./fixtures/local-computers.ts";
import { computerTransport } from "./mcp-stdio.ts";

const root = mkdtempSync(join(tmpdir(), "mcp-stdio-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Connecting that runs out of time closes the transport while the program may still be starting.
test("a program that starts after the transport closed is stopped", async () => {
  const computer = await localComputers(root).forAgent("agent");
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let program: ComputerProcess | undefined;
  const transport = computerTransport(async () => {
    await held;
    program = computer.spawn("node", ["-e", "setInterval(() => {}, 1000)"], {});
    return program;
  });
  const starting = transport.start();
  await transport.close();
  release();
  await expect(starting).rejects.toThrow(
    "The transport was closed while the program started.",
  );
  expect(program).toBeDefined();
  // Settles only once the program was stopped; it would otherwise run for good.
  await program?.exited;
});
