// Prints the characters of the runner's fixed prefix on a host, as JSON: the longest system text a
// host sends (the base prompt, a language part and the computer text, assembled as the runner
// assembles them, for the automatic language and each one a member can fix) and the host's tool
// definitions as sent (each tool's name, description and input schema, as Anthropic's API takes
// them). scripts/checks/prefix_budget.py holds them to their budget, so a list that grows with the
// member's setup cannot grow every request unseen. Run from the repository root:
//
//   node apps/runner/scripts/prefix-size.ts
import { language } from "@yourterms/protocol";
import { asSchema } from "ai";
import { config } from "../src/config.ts";
import { loadPrompts, type Prompts, systemText } from "../src/prompt.ts";
import { hostTools, sdkTools } from "../src/tools.ts";

/** The prefix's parts in characters: the longest host system text, and the tools as sent. */
export function prefixSize(prompts: Prompts): {
  system: number;
  tools: number;
} {
  const system = Math.max(
    ...[null, ...language.options].map(
      (fixed) => systemText(prompts, fixed, true).length,
    ),
  );
  const tools = Object.entries(sdkTools(hostTools)).map(([name, tool]) => ({
    name,
    description: tool.description,
    input_schema: asSchema(tool.inputSchema).jsonSchema,
  }));
  return { system, tools: JSON.stringify(tools).length };
}

if (import.meta.main)
  console.log(JSON.stringify(prefixSize(loadPrompts(config.promptSlots))));
