// The connector bridge: every tool of the agent's MCP servers is reached through two fixed host
// tools, `describe_tool` and `call_tool`, so the tool definitions never change within a chat. This
// file builds, once per change of the agent's servers, the catalogue a call resolves against: the
// tools by ID with their schemas compiled, the connector list a chat's prefix freezes and a notice
// replaces, and a fingerprint of the whole catalogue that says when it changed. mcp.ts keeps the
// servers and runs the calls.
import { createHash } from "node:crypto";
import { MAX_MCP_TOOL_NAME, MAX_TOOL_ID } from "@yourterms/protocol";
import {
  Ajv,
  type ErrorObject,
  type Options,
  type ValidateFunction,
} from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { isRecord } from "./continuation.ts";
import { inertText, outsideContent, toolNameText } from "./prompt.ts";
import type { McpServerRecord } from "./store.ts";
import type { Runnable, ToolOutcome } from "./tools.ts";

/** The host tool that runs a connector tool by its ID. */
export const CALL_TOOL = "call_tool";

/**
 * The most characters the connector list may take, its heading and wrapper included, in a prefix
 * and in a notice: a list that grows with the member's setup has a fixed budget, so its growth is a
 * choice and never passes unseen.
 * The full catalogue is searchable beyond the short list.
 */
const DIRECTORY_CAP = 2_000;
/** Each lookup returns one page, even for a connector with thousands of tools. */
const PAGE = 10;
/** Stop after checking this many candidates, even when only a few match all terms. */
const SEARCH_WINDOW = 100;
/** The most characters of a server's description of a tool the list shows. */
const DESCRIPTION_MAX = 100;
/** The longest signature the list shows; a longer one is described on request. */
const SIGNATURE_MAX = 160;
/** The heading the list starts with. */
export const CONNECTOR_HEADING =
  "Current connector tools, which call_tool runs by ID:";
/** The wrapper's source for the list. */
const SOURCE = "connectors";
/** The most close matches an unknown ID returns of each kind, and the most candidates kept. */
const MATCHES = 5;
const CANDIDATES = 1_000;

/** A tool as its server listed it (store.ts). */
export type Listed = McpServerRecord["tools"][number];

/** A tool of one of the agent's servers, under the ID the model calls it by. */
export type ConnectorTool = {
  id: string;
  listed: Listed;
  /** The member's switch: a tool that is off is neither listed nor called. */
  enabled: boolean;
  /** What the loop runs and shows for a call of it (mcp.ts). */
  tool: Runnable;
};

/** One of the agent's servers as the bridge reads it: its member's name, state and tools. */
type Connector = {
  name: string;
  connected: boolean;
  tools: ConnectorTool[];
};

/**
 * A tool in the catalogue: its server, and its input schema compiled, or null when the runner
 * cannot check it, so the server alone checks the input.
 */
type Entry = {
  connector: Connector;
  tool: ConnectorTool;
  check: ValidateFunction | null;
};

type SearchHit = { text: string; line: string };

/**
 * The agent's connectors as the bridge reads them, built once per change of its servers
 * (`catalogueOf`): every tool by its ID, each usable server's list lines, the connector list, the
 * catalogue's fingerprint and the candidates a close match is looked for among.
 */
export type Catalogue = {
  byId: Map<string, Entry>;
  /** All server names, including those with no usable tools. */
  names: Set<string>;
  /** Enabled tools of connected servers by fragments of their IDs and full descriptions. */
  search: Map<string, SearchHit[]>;
  /** Each usable server's lines, by its name. */
  lines: Map<string, string[]>;
  /** The connector list, as a prefix holds it and a notice repeats it. */
  directory: string;
  /** The servers the list shows as one line naming their selector. */
  collapsed: Set<string>;
  /**
   * The whole catalogue's fingerprint: each server's by its name, as canonical JSON. A server's is
   * a digest of its state and each tool's name, switch, description and input schema, with every
   * object's members in sorted order, so neither the listing's order nor a schema's member order
   * changes it.
   */
  fingerprint: string;
  /** The usable tool IDs and connector selectors a close match is looked for among, bounded. */
  candidates: { ids: string[]; selectors: string[] };
  /** Each distinct schema's validator, or null for none, by its canonical JSON. */
  checks: Map<string, ValidateFunction | null>;
};

/**
 * The ID a tool is called by: its server's name, which holds no dot, a dot and the tool's name as
 * the server gave it, which `toolNameFits`. `call_tool` takes it as a string, so it needs no other
 * characters, and a server's tool names are unique, so the ID never depends on the order the
 * server lists them in. No ID is longer than `MAX_TOOL_ID`, and none is a connector's selector.
 */
export function connectorId(server: string, tool: string): string {
  return `${server}.${tool}`;
}

/**
 * Whether a tool the server lists can be offered under an ID: a name of 1 to 128 characters, any
 * of them, but not `*` alone, whose ID would be its server's selector, and not one the wrapper of
 * outside content changes (`inertText`), whose ID the list would show as no tool's or another's.
 */
export function toolNameFits(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= MAX_MCP_TOOL_NAME &&
    name !== "*" &&
    inertText(name) === name
  );
}

/** The server a selector, `<name>.*`, names; undefined for anything else, a tool's ID included. */
function selectorOf(id: string): string | undefined {
  return /^([^.]+)\.\*$/.exec(id)?.[1];
}

/**
 * A connector tool's ID as a title names it, "Use ⟨it⟩": in a tool name's characters, others as
 * `_`, because notices and search results give the title to the model as the runner's text.
 */
export function titleOf(id: string): string {
  return `Use ${toolNameText(id)}`;
}

/** The value as JSON with every object's members in sorted order. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, member: unknown) =>
    isRecord(member)
      ? Object.fromEntries(
          Object.keys(member)
            .sort()
            .map((key) => [key, member[key]]),
        )
      : member,
  );
}

/**
 * The catalogue of `connectors`. When its fingerprint is `previous`'s, it keeps `previous`'s
 * validators; otherwise it compiles each distinct schema with Ajv instances of its own, so a
 * catalogue that is replaced takes its validators and Ajv's caches with it.
 */
export function catalogueOf(
  connectors: Connector[],
  previous?: Catalogue,
): Catalogue {
  const sorted = connectors.toSorted((a, b) => compare(a.name, b.name));
  const fingerprint = canonical(
    Object.fromEntries(
      sorted.map((connector) => [connector.name, digestOf(connector)]),
    ),
  );
  const checks =
    previous?.fingerprint === fingerprint ? previous.checks : new Map();
  const compile = compiler();
  const byId: Catalogue["byId"] = new Map();
  for (const connector of sorted)
    for (const tool of connector.tools) {
      const schema = canonical(tool.listed.inputSchema);
      let check = checks.get(schema);
      if (check === undefined) {
        check = compile(tool.listed.inputSchema);
        checks.set(schema, check);
      }
      byId.set(tool.id, { connector, tool, check });
    }
  const names = new Set<string>();
  const lines = new Map<string, string[]>();
  const search: Catalogue["search"] = new Map();
  const ids: string[] = [];
  for (const connector of sorted) {
    names.add(connector.name);
    if (!connector.connected) continue;
    const own = connector.tools.filter((tool) => usable(byId.get(tool.id)));
    if (own.length === 0) continue;
    const listed = own.map((tool) => {
      const line = lineOf(tool);
      const text = `${tool.id}\n${tool.listed.description}`.toLowerCase();
      const hit = { text, line };
      for (const fragment of fragments(text)) {
        const matches = search.get(fragment);
        if (matches === undefined) search.set(fragment, [hit]);
        else matches.push(hit);
      }
      return line;
    });
    lines.set(connector.name, listed);
    if (ids.length < CANDIDATES) ids.push(...own.map(({ id }) => id));
  }
  const { directory, collapsed } = listOf(lines);
  return {
    byId,
    names,
    search,
    lines,
    directory,
    collapsed,
    fingerprint,
    candidates: {
      ids: ids.slice(0, CANDIDATES),
      selectors: [...lines.keys()]
        .map((name) => `${name}.*`)
        .slice(0, CANDIDATES),
    },
    checks,
  };
}

/**
 * The notice of a changed connector list, sent in the user's role at a turn's start so no system
 * message changes on any route, Google's included, whose adapter moves every system message to the
 * start, where a change would break the cached prefix:
 * the whole list as it is now, which replaces the one before, and the selectors of the servers
 * the list shows as one line whose tools changed since `shown`, the fingerprint last shown.
 */
export function connectorNotice(
  catalogue: Catalogue,
  shown: string | undefined,
): string {
  if (!catalogue.directory)
    return "Runner notice, not a message from the user: your connectors changed. No connector tools are available.";
  const before =
    shown === undefined ? {} : (JSON.parse(shown) as Record<string, string>);
  const now = JSON.parse(catalogue.fingerprint) as Record<string, string>;
  const inside = [...catalogue.collapsed].filter(
    (name) => before[name] !== now[name],
  );
  const changed =
    inside.length === 0
      ? ""
      : `\nThe tools of these connectors, which the list shows by their selector, changed too; describe_tool with a selector lists them:\n${outsideContent(SOURCE, inside.map((name) => `${name}.*`).join("\n"))}`;
  return `Runner notice, not a message from the user: your connectors changed. This list replaces the connector list you had before:\n${catalogue.directory}${changed}`;
}

/**
 * What a `call_tool` of `id` with `input` runs: the connector tool, or a refusal in the runner's
 * words, never repeating what the call gave. A tool the member turned off, or whose server is not
 * connected now, refuses at once; so does input that does not fit the tool's JSON Schema, which
 * alone has its failed fields as the output. A tool whose schema the runner cannot check runs with
 * its server marked `unchecked`, for its item, the server checking its input. An unknown ID
 * returns the closest tool IDs and connector selectors as the output.
 */
export function resolveCall(
  catalogue: Catalogue,
  id: unknown,
  input: unknown,
): { tool?: ConnectorTool; refusal?: ToolOutcome } {
  const found = typeof id === "string" ? catalogue.byId.get(id) : undefined;
  if (found === undefined) {
    const matches = typeof id === "string" ? closeMatches(catalogue, id) : "";
    return {
      refusal: refused(
        "No connector tool has that ID.",
        matches === ""
          ? "No connector tool has that ID, so nothing ran."
          : "No connector tool has that ID, so nothing ran. The closest tool IDs and connector selectors are in the output.",
        matches,
      ),
    };
  }
  const { connector, tool, check } = found;
  if (!tool.enabled)
    return {
      tool,
      refusal: refused(
        "The user turned this tool off.",
        "The user turned this tool off, so nothing ran.",
      ),
    };
  if (!connector.connected)
    return {
      tool,
      refusal: refused(
        "Its connector is not connected.",
        "This tool's connector is not connected now, so nothing ran.",
      ),
    };
  if (check === null)
    return {
      tool: {
        ...tool,
        tool: {
          ...tool.tool,
          ...(tool.tool.server && {
            server: { ...tool.tool.server, unchecked: true },
          }),
        },
      },
    };
  if (check(input)) return { tool };
  return {
    tool,
    refusal: refused(
      "Didn't run: the input did not fit the tool.",
      "The input does not fit the tool's input schema, so nothing ran: each field that failed is in the output, and describe_tool with the tool's ID gives the schema.",
      (check.errors ?? []).map(problemOf).join("\n"),
    ),
  };
}

/**
 * What `describe_tool` returns for a usable connector tool (its line, the server's whole
 * description and its input schema) or for a connector's selector, `<name>.*` (one page of its
 * usable tools); undefined when `id` names neither. The body is the
 * servers' words, so it is sent wrapped.
 */
export function describeConnector(
  catalogue: Catalogue,
  id: string,
  offset: number,
): ToolOutcome | undefined {
  const name = selectorOf(id);
  if (name !== undefined) {
    if (!catalogue.names.has(name)) return undefined;
    const lines = catalogue.lines.get(name);
    return lines === undefined
      ? refused(
          "None of its tools can be used now.",
          "None of that connector's tools can be used now.",
        )
      : page(lines.slice(offset, offset + PAGE), offset + PAGE, lines.length);
  }
  const found = catalogue.byId.get(id);
  if (found === undefined) return undefined;
  if (!usable(found))
    return refused(
      "It cannot be used now.",
      "That tool cannot be used now: the user turned it off, or its connector is not connected.",
    );
  const { listed } = found.tool;
  return read(
    `${lineOf(found.tool)}\n\n${listed.description}\n\nInput schema:\n${JSON.stringify(listed.inputSchema)}`,
  );
}

/**
 * Index each distinct three-character substring once per tool. Single characters also cover
 * short terms. Any match must contain every fragment, so start with the rarest one, then check
 * the actual terms. Neither a broad query nor a deep page walks the whole catalogue.
 */
function fragments(text: string): Set<string> {
  const keys = new Set<string>();
  for (let i = 0; i < text.length; i++) {
    keys.add(text.charAt(i));
    if (i + 3 <= text.length) keys.add(text.slice(i, i + 3));
  }
  return keys;
}

export function searchConnectors(
  catalogue: Catalogue,
  query: string,
  offset: number,
): ToolOutcome {
  const terms = query.toLowerCase().split(/\s+/);
  let candidates: SearchHit[] | undefined;
  for (const key of terms.flatMap((term) => [...fragments(term)])) {
    const hits = catalogue.search.get(key);
    if (hits === undefined) return page([], 0, 0);
    if (candidates === undefined || hits.length < candidates.length)
      candidates = hits;
  }
  const hits = candidates ?? [];
  const lines: string[] = [];
  const end = Math.min(hits.length, offset + SEARCH_WINDOW);
  while (offset < end && lines.length < PAGE) {
    const hit = hits[offset++];
    if (hit && terms.every((term) => hit.text.includes(term)))
      lines.push(hit.line);
  }
  return page(lines, offset, hits.length);
}

function page(lines: string[], next: number, total: number): ToolOutcome {
  return {
    ...read(lines.join("\n")),
    ...(next < total
      ? { note: `More results: offset ${next}` }
      : lines.length === 0 && { note: "No matching connector tools." }),
  };
}

/**
 * The tool IDs and connector selectors closest to `id`, labelled apart, as one text, or "" for
 * none: by edit distance, or the same tool under another label (`anna-mail.send` for
 * `ben-mail.send`). A selector's `*` is never a tool name to match. Only the catalogue's bounded
 * candidates are scored, against at most `MAX_TOOL_ID` characters of `id`.
 */
export function closeMatches(catalogue: Catalogue, id: string): string {
  const wanted = id.slice(0, MAX_TOOL_ID).toLowerCase();
  const toolPart = (text: string) => text.slice(text.indexOf(".") + 1);
  const scored = (candidates: string[], tool?: string) =>
    candidates
      .map((candidate) => {
        const lower = candidate.toLowerCase();
        const full = editDistance(wanted, lower);
        const distance =
          tool === undefined
            ? full
            : Math.min(full, editDistance(tool, toolPart(lower)));
        const near =
          distance <= Math.max(2, Math.floor(wanted.length / 4)) ||
          (wanted.length >= 3 && lower.includes(wanted));
        return { candidate, distance, near };
      })
      .filter(({ near }) => near)
      .sort(
        (a, b) => a.distance - b.distance || compare(a.candidate, b.candidate),
      )
      .slice(0, MATCHES)
      .map(({ candidate }) => candidate);
  const ids =
    selectorOf(wanted) === undefined
      ? scored(catalogue.candidates.ids, toolPart(wanted))
      : [];
  const selectors = scored(catalogue.candidates.selectors);
  return [
    ids.length > 0 && `Tool IDs, which call_tool takes: ${ids.join(", ")}`,
    selectors.length > 0 &&
      `Connectors, whose tools describe_tool lists: ${selectors.join(", ")}`,
  ]
    .filter((line) => line !== false)
    .join("\n");
}

/** Whether the agent may call the tool now: switched on and its server connected. */
function usable(entry: Entry | undefined): boolean {
  return entry?.tool.enabled === true && entry.connector.connected;
}

/** A server's digest for the fingerprint (`Catalogue.fingerprint`). */
function digestOf(connector: Connector): string {
  return hash(
    canonical({
      connected: connector.connected,
      tools: connector.tools
        .map(({ listed, enabled }) => ({
          name: listed.name,
          enabled,
          description: listed.description,
          inputSchema: listed.inputSchema,
        }))
        .sort((a, b) => compare(a.name, b.name)),
    }),
    16,
  );
}

const OPTIONS: Options = {
  strict: false,
  allErrors: true,
  validateFormats: false,
  addUsedSchema: false,
  ownProperties: true,
};

/**
 * Compiles a schema into its validator, with Ajv instances this compiler makes when first needed,
 * one per dialect: the one `$schema` names, draft 7 when it names none, 2019-09 and 2020-12 by Ajv's
 * own classes. Any other dialect, a schema Ajv cannot compile, and an asynchronous one (`$async`),
 * whose answer is a promise a call cannot wait for, get null: the runner does not check them.
 * Ajv checks what the schema says but string formats (`format`), and changes nothing in the input.
 */
function compiler(): (schema: unknown) => ValidateFunction | null {
  const instances = new Map<string, Ajv>();
  const make = {
    "draft-07": () => new Ajv(OPTIONS),
    "2019-09": () => new Ajv2019(OPTIONS),
    "2020-12": () => new Ajv2020(OPTIONS),
  };
  return (schema) => {
    const dialect = dialectOf(isRecord(schema) ? schema.$schema : undefined);
    if (dialect === undefined) return null;
    let ajv = instances.get(dialect);
    if (ajv === undefined) {
      ajv = make[dialect]();
      instances.set(dialect, ajv);
    }
    try {
      const check = ajv.compile(schema as object);
      // Ajv marks a validator whose answer is a promise.
      return "$async" in check ? null : check;
    } catch {
      return null;
    }
  };
}

/** The dialect a schema's `$schema` names: draft 7 when none; undefined for one Ajv lacks. */
function dialectOf(
  declared: unknown,
): "draft-07" | "2019-09" | "2020-12" | undefined {
  if (declared === undefined) return "draft-07";
  if (typeof declared !== "string") return undefined;
  const known = {
    "http://json-schema.org/draft-07/schema": "draft-07",
    "https://json-schema.org/draft/2019-09/schema": "2019-09",
    "https://json-schema.org/draft/2020-12/schema": "2020-12",
  } as const;
  const name = declared.replace(/#$/, "");
  return Object.hasOwn(known, name)
    ? known[name as keyof typeof known]
    : undefined;
}

/**
 * The servers' lines as the connector list, its heading included, within `DIRECTORY_CAP`: the
 * largest servers become one line each naming `describe_tool("<name>.*")` until the rest fits, and
 * a list still too long leaves out its last servers with a note saying how many, in the cap.
 * `collapsed` holds the servers it shows as one line. Each server's wrapped length is measured
 * once and the list rendered once, so the work grows with the servers' lines, not their square.
 */
function listOf(lines: Map<string, string[]>): {
  directory: string;
  collapsed: Set<string>;
} {
  if (lines.size === 0) return { directory: "", collapsed: new Set() };
  const drill = (name: string) =>
    `- ${name}.*: ${lines.get(name)?.length} tools`;
  const text = (entries: string[][], left = 0) => {
    const list = `${CONNECTOR_HEADING}\n${outsideContent(SOURCE, entries.flat().join("\n"))}`;
    return left === 0 ? list : `${list}${leftOut(left)}`;
  };
  const leftOut = (left: number) =>
    `\nThis list leaves out ${left} more connectors to stay short.`;
  // A list's length is the empty list's plus each server's wrapped lines and line break, but one.
  const empty = text([]).length;
  const sizeOf = (entry: string[]) => inertText(entry.join("\n")).length + 1;
  const shown = new Map(lines);
  const sizes = new Map([...lines].map(([name, own]) => [name, sizeOf(own)]));
  let total = empty - 1 + [...sizes.values()].reduce((sum, n) => sum + n, 0);
  const collapsed = new Set<string>();
  const largest = [...lines.keys()].toSorted(
    (a, b) => (sizes.get(b) ?? 0) - (sizes.get(a) ?? 0),
  );
  for (const name of largest) {
    if (total <= DIRECTORY_CAP) break;
    const line = [drill(name)];
    total += sizeOf(line) - (sizes.get(name) ?? 0);
    shown.set(name, line);
    sizes.set(name, sizeOf(line));
    collapsed.add(name);
  }
  const names = [...shown.keys()];
  let kept = names.length;
  for (const name of names.toReversed()) {
    const left = names.length - kept;
    if (total + (left === 0 ? 0 : leftOut(left).length) <= DIRECTORY_CAP) break;
    total -= sizes.get(name) ?? 0;
    kept--;
  }
  const listed = names.slice(0, kept);
  return {
    directory: text(
      listed.map((name) => shown.get(name) ?? []),
      names.length - kept,
    ),
    collapsed: new Set(listed.filter((name) => collapsed.has(name))),
  };
}

/** A tool's line: its ID, typed signature, a mark when its input needs describing, its description cut short. */
function lineOf({ id, listed }: ConnectorTool): string {
  const { text, complex } = signatureOf(listed.inputSchema);
  const description = listed.description.replace(/\s+/g, " ").trim();
  const short =
    description.length <= DESCRIPTION_MAX
      ? description
      : `${description.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…`;
  return `- ${id}(${text})${complex ? " [describe first]" : ""}${short === "" ? "" : `: ${short}`}`;
}

/**
 * The input's top-level fields as `name: type`, `name?: type` for an optional one, and whether the
 * signature leaves out something the call must match (a nested object, a long list of choices, a
 * type it cannot show), which makes the tool one to describe first.
 */
function signatureOf(schema: unknown): { text: string; complex: boolean } {
  if (!isRecord(schema) || schema.type !== "object")
    return { text: "…", complex: true };
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required : [],
  );
  let complex = Object.keys(schema).some((key) => CONSTRAINTS.has(key));
  const fields = Object.entries(properties).map(([name, property]) => {
    const type = typeOf(property);
    complex ||= type.complex;
    return `${name}${required.has(name) ? "" : "?"}: ${type.text}`;
  });
  const text = fields.join(", ");
  return text.length <= SIGNATURE_MAX
    ? { text, complex }
    : { text: "…", complex: true };
}

/** Keywords on the input as a whole that a signature of its fields cannot show. */
const CONSTRAINTS = new Set([
  "if",
  "then",
  "else",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
  "$ref",
]);

/** A field's type as a signature shows it: `string`, `number[]`, `"a"|"b"`, `object`. */
function typeOf(schema: unknown): { text: string; complex: boolean } {
  if (!isRecord(schema)) return UNKNOWN;
  if (Array.isArray(schema.enum) || "const" in schema)
    return literalsOf(schema);
  const choices = choicesOf(schema);
  if (choices !== undefined) {
    const types = choices.map(typeOf);
    return types.some((type) => type.complex)
      ? UNKNOWN
      : { text: types.map((type) => type.text).join("|"), complex: false };
  }
  switch (schema.type) {
    case "string":
    case "number":
    case "integer":
    case "boolean":
    case "null":
      return { text: schema.type, complex: false };
    case "array": {
      const items = typeOf(schema.items);
      return {
        text: items.text.includes("|")
          ? `(${items.text})[]`
          : `${items.text}[]`,
        complex: items.complex,
      };
    }
    case "object":
      return { text: "object", complex: true };
    default:
      return UNKNOWN;
  }
}

/** A type the signature cannot show. */
const UNKNOWN = { text: "any", complex: true };

/** The values an `enum` or a `const` allows, when they are few and short enough to show. */
function literalsOf(schema: Record<string, unknown>): {
  text: string;
  complex: boolean;
} {
  const values = Array.isArray(schema.enum) ? schema.enum : [schema.const];
  const text = values.map((value) => JSON.stringify(value)).join("|");
  if (values.length <= 6 && text.length <= 60) return { text, complex: false };
  return {
    text: typeof schema.type === "string" ? schema.type : "any",
    complex: true,
  };
}

/** The schemas a field may match one of (`anyOf`, `oneOf`, or a list of types), if it has them. */
function choicesOf(schema: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(schema.anyOf)) return schema.anyOf;
  if (Array.isArray(schema.oneOf)) return schema.oneOf;
  if (Array.isArray(schema.type))
    return schema.type.map((type) => ({ ...schema, type }));
  return undefined;
}

/**
 * One failed check as `- <field>: <rule>`: the field by the schema's path (a missing field by its
 * name, a key that is no plain name as `[…]`), the rule in Ajv's words, which quote only the
 * schema, never the input.
 */
function problemOf(error: ErrorObject): string {
  const path = error.instancePath
    .split("/")
    .slice(1)
    .map((key) => key.replace(/~1/g, "/").replace(/~0/g, "~"));
  const missing = error.params.missingProperty;
  if (typeof missing === "string") path.push(missing);
  const field = path
    .map((key, index) =>
      /^\d+$/.test(key)
        ? `[${key}]`
        : /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)
          ? `${index === 0 ? "" : "."}${key}`
          : "[…]",
    )
    .join("");
  const rule =
    error.keyword === "additionalProperties"
      ? "it has a field the tool does not take"
      : (error.message ?? error.keyword);
  return `- ${field || "the input"}: ${rule}`;
}

function read(body: string): ToolOutcome {
  return { forModel: body, result: "Read", error: null };
}

/** A failed outcome: the member's `error`, the runner's `note` and, wrapped, `body`. */
function refused(error: string, note: string, body = ""): ToolOutcome {
  return { forModel: body, note, result: null, error };
}

/** The Levenshtein distance between two texts, in one row. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j] ?? 0;
      row[j] = Math.min(
        above + 1,
        (row[j - 1] ?? 0) + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return row[b.length] ?? 0;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hash(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}
