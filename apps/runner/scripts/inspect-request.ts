// Print a synthetic request exactly as the selected adapter encodes it. Only the
// local stand-in receives it. No access to a runner profile or environment keys.
//   node apps/runner/scripts/inspect-request.ts [model-id]
import { streamText } from "ai";
import { catalogue } from "../src/catalogue.ts";
import { config, configuredModels } from "../src/config.ts";
import { callSettings } from "../src/counting.ts";
import { startModelServer } from "../src/fixtures/model-server.ts";
import {
  loadPrompts,
  outsideContent,
  requestPrefix,
  systemText,
} from "../src/prompt.ts";
import { hostTools, sdkTools } from "../src/tools.ts";

const model = catalogue.find(
  ({ id }) => id === (process.argv[2] ?? config.defaultModelId),
);
if (!model || process.argv.length > 3)
  throw new Error("Expected one catalogue model ID.");
const server = await startModelServer();
try {
  const models = configuredModels({
    [config.baseURLVariable]: server.url,
    [config.endpoints[model.endpoint].apiKeyVariable]: "local-stand-in",
  });
  const result = streamText({
    model: models.languageModel(model.id, "example-chat"),
    ...callSettings(model),
    instructions: requestPrefix({
      base: systemText(loadPrompts(config.promptSlots), null),
      memoryAndSkills: "",
      connectors: "",
      startedAt: Date.UTC(2026, 0, 1, 12),
      locale: "en-GB",
    }),
    messages: [
      { role: "user", content: "Summarise the agenda." },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolName: "read_file",
            toolCallId: "call_1",
            input: { path: "agenda.txt" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "read_file",
            toolCallId: "call_1",
            output: {
              type: "text",
              value: outsideContent(
                "read_file",
                "First topic: office supplies.",
              ),
            },
          },
        ],
      },
    ],
    tools: sdkTools(hostTools),
    maxRetries: 0,
    onError: () => {},
  });
  await result.consumeStream();
  if (server.bodies.length !== 1)
    throw new Error("The adapter did not send one request.");
  process.stdout.write(`${server.bodies[0]}\n`);
} finally {
  await server.close();
}
