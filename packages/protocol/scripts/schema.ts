// Writes schema.json, the protocol as JSON Schema for a runner or client not written in
// TypeScript. With --check it writes nothing and fails when schema.json is not current, which
// the package's typecheck script (and so `just check`) runs.
import { readFileSync, writeFileSync } from "node:fs";
import * as z from "zod";
import {
  agent,
  clientRequests,
  empty,
  file,
  item,
  mcpServer,
  mcpServerProposal,
  model,
  PROTOCOL_VERSION,
  project,
  requestAnswer,
  requestContent,
  requestItem,
  runnerNotifications,
  runnerStatus,
  skill,
  stopOutcome,
  submissionAccepted,
  thread,
  threadEvent,
  threadSnapshot,
  turn,
  turnError,
} from "../src/protocol.ts";

const target = new URL("../schema.json", import.meta.url);

// "thread/start" becomes "ThreadStart", so names stay valid in a JSON Pointer.
const pascal = (method: string) =>
  method
    .split("/")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

const registry = z.registry<{ id: string }>();
// Named first, so a method whose params or result is one of these refers to it by this name.
const shared = {
  Empty: empty,
  SubmissionAccepted: submissionAccepted,
  StopOutcome: stopOutcome,
  RunnerStatus: runnerStatus,
  Model: model,
  Project: project,
  Agent: agent,
  File: file,
  Thread: thread,
  Item: item,
  Turn: turn,
  TurnError: turnError,
  ThreadEvent: threadEvent,
  ThreadSnapshot: threadSnapshot,
  RequestContent: requestContent,
  RequestAnswer: requestAnswer,
  RequestItem: requestItem,
  Skill: skill,
  McpServer: mcpServer,
  McpServerProposal: mcpServerProposal,
};
const name = (schema: z.ZodType, fallback: string) => {
  if (!registry.has(schema)) registry.add(schema, { id: fallback });
  return { $ref: `#/$defs/${registry.get(schema)?.id}` };
};
for (const [id, schema] of Object.entries(shared)) name(schema, id);

const clientMethods = Object.fromEntries(
  Object.entries(clientRequests).map(([method, request]) => [
    method,
    {
      params: name(request.params, `${pascal(method)}Params`),
      result: name(request.result, `${pascal(method)}Result`),
      ...("mode" in request && { mode: request.mode }),
    },
  ]),
);
const notifications = Object.fromEntries(
  Object.entries(runnerNotifications).map(([method, params]) => [
    method,
    { params: name(params, `${pascal(method)}Params`) },
  ]),
);

const { schemas } = z.toJSONSchema(registry, { uri: (id) => `#/$defs/${id}` });
const defs = Object.fromEntries(
  Object.entries(schemas).map(([name, { $schema, $id, ...schema }]) => [
    name,
    schema,
  ]),
);
const document = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "YourTerms desktop-runner protocol",
  description:
    "JSON-RPC 2.0 messages, one per line. x-clientRequests and x-runnerNotifications map each method to the $defs entries of its params and result; a client request only one mode of runner answers names that `mode` (`local` or `host`), and the other mode answers it with method_not_found. Generated from packages/protocol/src/protocol.ts by `pnpm --filter @yourterms/protocol schema`.",
  "x-protocolVersion": PROTOCOL_VERSION,
  "x-clientRequests": clientMethods,
  "x-runnerNotifications": notifications,
  $defs: defs,
};
const text = `${JSON.stringify(document, null, 2)}\n`;

if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== text) {
    console.error(
      "packages/protocol/schema.json is out of date: run `pnpm --filter @yourterms/protocol schema`",
    );
    process.exit(1);
  }
} else {
  writeFileSync(target, text);
}
