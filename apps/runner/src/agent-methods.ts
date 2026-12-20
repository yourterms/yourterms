// The protocol's methods for the runner, its models, the agents and what each has: memory, skills,
// MCP servers, routines and files; and the Activity tab.

import { randomUUID } from "node:crypto";
import {
  MAX_FILE_BYTES,
  MAX_MODEL_ALIASES,
  MAX_TEXT_LENGTH,
  MIN_PROTOCOL_VERSION,
  type ModelSelection,
  PROTOCOL_VERSION,
  selectionOf,
} from "@yourterms/protocol";
import packageJson from "../package.json" with { type: "json" };
import { agentName } from "./agents.ts";
import type { Meters } from "./background-work.ts";
import type { Broadcasting, Handlers } from "./clients.ts";
import { appKeyEndpoints, config } from "./config.ts";
import { oneAtATime } from "./home.ts";
import { undoLearning } from "./learning.ts";
import { readMemory, writeMemory } from "./memory.ts";
import {
  inheritedSelection,
  type ModelRules,
  sameSelection,
} from "./model-rules.ts";
import { keyedQueue } from "./queue.ts";
import { RequestError } from "./request-error.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import { attachmentFile } from "./sends.ts";
import { addSkill, InvalidSkill, listSkills, removeSkill } from "./skills.ts";
import { mediaTypeOf } from "./tools.ts";
import type { TurnWakes } from "./turns.ts";
import { Secret } from "./vault.ts";

/** What this host can do that an older host lacks (the protocol's Versions). */
const CAPABILITIES: string[] = [];

/**
 * Whether the app release `version` is older than `minimum`, both `YYYY.M.N`. A checkout's app
 * says `0.0.0`, which is no release, so no minimum applies to it.
 */
function olderThanMinimum(version: string, minimum: string): boolean {
  if (version === "0.0.0") return false;
  const parts = version.split(".").map(Number);
  const floor = minimum.split(".").map(Number);
  const differs = parts.findIndex((part, index) => part !== floor[index]);
  return differs !== -1 && (parts[differs] ?? 0) < (floor[differs] ?? 0);
}

type ModelList = Pick<Core, "store" | "models"> &
  Pick<ModelRules, "listedModels">;

function modelList({ store, models, listedModels }: ModelList) {
  return {
    models: listedModels(models.list),
    defaultModelId: models.defaultModelId,
    providers: models.providers,
    aliases: store.modelAliases(),
  };
}

export function notifyModelList(
  host: ModelList & Pick<Broadcasting, "notifyAll">,
): void {
  host.notifyAll({
    method: "model/listChanged",
    params: { ...modelList(host), modelReady: host.models.ready },
  });
}

export function checkAliasName(
  store: Core["store"],
  name: string,
  id?: string,
): void {
  const aliases = store.modelAliases();
  if (id === undefined && aliases.length >= MAX_MODEL_ALIASES)
    throw new RequestError(
      "alias_limit",
      "Remove an alias before adding another.",
    );
  const key = name.normalize().toLowerCase();
  if (
    aliases.some(
      (alias) =>
        alias.id !== id && alias.name.normalize().toLowerCase() === key,
    )
  )
    throw new RequestError(
      "alias_name_taken",
      "An alias already has that name.",
    );
}

function aliasMethods(
  catalogue: ModelList & Pick<Broadcasting, "notifyAll">,
  requireSelection: ModelRules["requireSelection"],
) {
  const { store } = catalogue;
  function requireAlias(id: string) {
    if (store.pendingAliasUpgrade()?.alias.id === id)
      throw new RequestError(
        "submission_conflict",
        "This alias is being upgraded. Try again when it finishes.",
      );
    const alias = store.modelAlias(id);
    if (alias === undefined)
      throw new RequestError("not_found", "No model alias with that ID.");
    return alias;
  }
  return {
    "model/createAlias": (params) => {
      requireSelection(params);
      checkAliasName(store, params.name);
      const alias = { ...params, id: randomUUID() };
      store.saveModelAlias(alias);
      notifyModelList(catalogue);
      return { alias };
    },
    "model/updateAlias": ({ id, name, description }) => {
      const alias = { ...requireAlias(id), name, description };
      checkAliasName(store, name, id);
      store.saveModelAlias(alias);
      notifyModelList(catalogue);
      return { alias };
    },
    "model/deleteAlias": ({ id }) => {
      requireAlias(id);
      if (store.modelAliasInUse(id))
        throw new RequestError(
          "alias_in_use",
          "Change the agents, threads and routines using this alias before removing it.",
        );
      store.deleteModelAlias(id);
      notifyModelList(catalogue);
      return {};
    },
  } satisfies Partial<Handlers>;
}

function knowledgeMethods({
  store,
  requireAgent,
  computerOf,
}: Pick<Core, "store"> & Pick<Lookups, "requireAgent" | "computerOf">) {
  return {
    "instructions/read": ({ agentId }) => ({
      text: store.instructions(requireAgent(agentId).id),
    }),

    "memory/read": async ({ agentId }) => ({
      text: (await readMemory(await computerOf(agentId))).slice(
        0,
        MAX_TEXT_LENGTH,
      ),
    }),

    "memory/write": async ({ agentId, text }) => {
      await oneAtATime(agentId, async () => {
        requireAgent(agentId);
        await writeMemory(await computerOf(agentId), text);
        store.transaction(() => store.fenceLearning(agentId));
      });
      return {};
    },

    "learning/list": ({ agentId, before }) => {
      requireAgent(agentId);
      return store.learningPage(agentId, before);
    },

    "learning/undo": async ({ agentId, id }) => {
      await oneAtATime(agentId, async () => {
        requireAgent(agentId);
        await undoLearning(store, agentId, await computerOf(agentId), id);
      });
      return {};
    },

    "skill/list": async ({ agentId, after, name }) =>
      listSkills(await computerOf(agentId), after, name),

    "skill/add": async ({ agentId, data }) => {
      try {
        const added = await oneAtATime(agentId, async () => {
          requireAgent(agentId);
          const computer = await computerOf(agentId);
          const result = await addSkill(computer, Buffer.from(data, "base64"));
          store.transaction(() => store.fenceLearning(agentId));
          return result;
        });
        return { skill: added.skill };
      } catch (error) {
        if (error instanceof InvalidSkill)
          throw new RequestError("invalid_params", error.message);
        throw error;
      }
    },

    "skill/remove": async ({ agentId, name }) => {
      await oneAtATime(agentId, async () => {
        requireAgent(agentId);
        if (!(await removeSkill(await computerOf(agentId), name)))
          throw new RequestError("not_found", "No skill with that name.");
        store.transaction(() => store.fenceLearning(agentId));
      });
      return {};
    },
  } satisfies Partial<Handlers>;
}

export function agentMethods({
  store,
  models,
  agents,
  mcp,
  routines,
  requireAgent,
  requireThread,
  computerOf,
  notifyAll,
  requireQueueFits,
  withModel,
  wake,
  wakeWaiting,
  listedModels,
  requireSelection,
  requireModel,
  newAgentModel,
  processId,
  runnerId,
  firstAgent,
}: Pick<Core, "store" | "models"> &
  Pick<Parts, "agents" | "mcp" | "routines"> &
  Pick<Lookups, "requireAgent" | "requireThread" | "computerOf"> &
  Pick<Meters, "withModel"> &
  TurnWakes &
  Pick<Broadcasting, "notifyAll"> &
  Pick<
    ModelRules,
    | "requireQueueFits"
    | "listedModels"
    | "requireSelection"
    | "requireModel"
    | "newAgentModel"
  > & {
    processId: string;
    runnerId: string;
    /** Makes the host's first agent when it has none and a model for one (`prepareHost`). */
    firstAgent: () => Promise<void>;
  }) {
  // Key changes one at a time, each with its provider's check and any first agent, so they apply
  // in the order they were sent and two keys saved at once make one first agent.
  const keyChanges = keyedQueue();
  const catalogue = { store, models, listedModels, notifyAll };

  function modelChange(
    agentId: string,
    chosen: ModelSelection,
    archived?: boolean,
  ): ModelSelection | undefined {
    const agent = requireAgent(agentId);
    // Saving unchanged settings after an archive waits must not undo an alias upgrade.
    if (sameSelection(chosen, agent)) return;
    if (archived ?? agent.archived)
      throw new RequestError(
        "thread_archived",
        "The agent is archived. Restore the agent first, then change its model.",
      );
    requireQueueFits(agent.chatId, requireSelection(chosen));
    return selectionOf(chosen);
  }

  return {
    "runner/status": ({ appVersion, protocolVersion }) => {
      if (
        (protocolVersion !== undefined &&
          protocolVersion < MIN_PROTOCOL_VERSION) ||
        (appVersion !== undefined &&
          olderThanMinimum(appVersion, config.minAppVersion))
      )
        throw new RequestError(
          "app_outdated",
          "This app is older than the agent host accepts. Update the app.",
        );
      return {
        protocolVersion: PROTOCOL_VERSION,
        runnerVersion: packageJson.version,
        capabilities: CAPABILITIES,
        runnerId,
        processId,
        modelReady: models.ready,
      };
    },

    "runner/setLanguage": (params, connection) => {
      connection.language = params.language;
      return {};
    },

    "model/list": () => modelList(catalogue),
    "model/retirements": () =>
      store.retiringModels(
        models.list.flatMap(({ id, retiresOn }) => (retiresOn ? [id] : [])),
      ),

    ...aliasMethods(catalogue, requireSelection),

    "thread/setModel": ({ threadId, selection }) => {
      const current = requireThread(threadId);
      const agent = requireAgent(current.agentId);
      if (threadId === agent.chatId)
        throw new RequestError(
          "invalid_params",
          "Change the agent's default or start a thread to use another model.",
        );
      if (current.archived)
        throw new RequestError("thread_archived", "The thread is archived.");
      requireQueueFits(threadId, requireSelection(selection));
      const thread = withModel(current, selection);
      if (thread !== current) {
        store.transaction(() =>
          store.append(threadId, { type: "thread/updated", thread }),
        );
        wake(threadId);
        if (thread.routineId !== undefined) routines.notify(thread.routineId);
      }
      return { thread: requireThread(threadId) };
    },

    "routine/setModel": ({ routineId, selection }) => {
      const routine = routines.requireRoutine(routineId);
      const agent = requireAgent(routine.agentId);
      if (agent.archived)
        throw new RequestError("thread_archived", "The agent is archived.");
      const model =
        selection === null ? requireModel(agent) : requireSelection(selection);
      store.transaction(() => {
        if (routine.threadId !== null) {
          const current = requireThread(routine.threadId);
          requireQueueFits(current.id, model);
          const thread = withModel(
            current,
            selection ?? inheritedSelection(store, agent),
          );
          if (thread !== current)
            store.append(thread.id, { type: "thread/updated", thread });
        }
        store.saveRoutine({ ...routine, selection: selection ?? undefined });
      });
      if (routine.threadId !== null) wake(routine.threadId);
      routines.notify(routineId);
      return { routine: routines.requireRoutine(routineId) };
    },

    // The models follow the keys at once (`configuredModels`); a host that had no model for an
    // agent gets its first agent now, as it would at its next start. The key is saved whether or
    // not that agent's computer can be made: a failure is logged as a start's is, and the app
    // shows the host without an agent, as after such a start.
    "provider/setKey": ({ providerId, key }) =>
      keyChanges("keys", async () => {
        const endpoint = appKeyEndpoints.find((each) => each === providerId);
        if (endpoint === undefined)
          throw new RequestError(
            "invalid_params",
            "That provider's key cannot be set in the app.",
          );
        const sealed = key === null ? null : new Secret(key);
        // A key is saved only once its provider accepted it.
        if (sealed !== null)
          requireAccepted(await models.checkKey(endpoint, sealed));
        const wasAvailable = models.list.some(
          ({ provider }) => provider.id === endpoint,
        );
        store.saveModelKey(endpoint, sealed);
        notifyModelList(catalogue);
        if (sealed === null) return {};
        if (!wasAvailable) wakeWaiting(endpoint);
        await firstAgent().catch((error: unknown) => console.error(error));
        return {};
      }),

    "model/setShown": ({ modelIds, shown }) => {
      const named = new Set(modelIds);
      const listed = models.list.filter((model) => named.has(model.id));
      if (listed.length < named.size)
        throw new RequestError(
          "model_unavailable",
          "That model is not on this runner.",
        );
      store.saveShownModels([...named], shown);
      const changed = listedModels(listed);
      notifyAll({ method: "model/updated", params: { models: changed } });
      return { models: changed };
    },

    ...knowledgeMethods({ store, requireAgent, computerOf }),

    // The agent's MCP servers (mcp.ts). Listing still answers while the agent is being deleted.
    "mcpServer/list": ({ agentId }) => {
      if (store.agent(agentId) === undefined)
        throw new RequestError("not_found", "No agent with that ID.");
      return { servers: mcp.list(agentId) };
    },
    "mcpServer/add": async (params) => {
      requireAgent(params.agentId);
      return { server: await mcp.add(params) };
    },
    "mcpServer/remove": async ({ serverId }) => {
      requireAgent(mcp.agentOf(serverId));
      await mcp.remove(serverId);
      return {};
    },
    "mcpServer/setTool": ({ serverId, tool, enabled }) => {
      requireAgent(mcp.agentOf(serverId));
      return { server: mcp.setTool(serverId, tool, enabled) };
    },
    "mcpServer/signIn": async ({ serverId, redirectUri }) => {
      requireAgent(mcp.agentOf(serverId));
      return {
        authorizationUrl: await mcp.signIn(serverId, redirectUri),
      };
    },
    "mcpServer/signInCallback": async (params) => {
      requireAgent(mcp.agentOf(params.serverId));
      return { server: await mcp.signInCallback(params) };
    },

    "agent/list": () => ({ agents: store.agents() }),

    // The Activity tab: its rows by page, and read as the member opens their threads.
    "activity/list": ({ before, limit }) => {
      const page = store.activities(before ?? null, limit + 1);
      const activities = page.slice(0, limit);
      return {
        activities,
        next: page.length > limit ? (activities.at(-1)?.id ?? null) : null,
        unread: store.unreadActivity(),
      };
    },
    "activity/read": (read) => {
      const changed = store.transaction(() => store.readActivity(read));
      const unread = store.unreadActivity();
      if (changed)
        notifyAll({ method: "activity/updated", params: { unread, read } });
      return { unread };
    },

    "agent/create": async ({ name, color, selection, instructions }) => {
      if (selection === undefined) {
        // With no usable model, check the default to explain why it cannot be used.
        const modelId =
          newAgentModel() ?? models.defaultModelId ?? models.list[0]?.id;
        if (modelId !== undefined) selection = { modelId };
      }
      if (selection !== undefined) requireSelection(selection);
      return {
        agent: await agents.createAgent({
          name: agentName(name),
          ...(instructions !== undefined && { instructions }),
          ...(color !== undefined && { color }),
          ...(selection !== undefined && { selection }),
        }),
      };
    },

    // Archiving archives the agent's threads, which stops their background tasks, so it waits
    // for a restart's recovery of them (`stopAll`), as archiving a thread does. `primary` moves the
    // primary agent to this one from the one before it (`takePrimary`).
    "agent/update": async ({ agentId, name, unread, selection, ...change }) => {
      // Reading or marking unread touches this agent alone, as `agent/open` does, so the app's
      // read of a reply it showed does not settle every agent's primary flag.
      if (
        selection === undefined &&
        unread !== undefined &&
        name === undefined &&
        Object.keys(change).length === 0
      )
        return { agent: agents.readChat(agentId, unread) };
      const update = async () => {
        const model =
          selection && modelChange(agentId, selection, change.archived);
        // Every part is checked before any is written, so a refusal of one changes nothing: Mark as
        // unread first, which writes only once the rest is saved.
        if (unread === true) agents.requireMarkable(agentId);
        await agents.saveAgent(agentId, {
          ...change,
          ...model,
          ...(name !== undefined && { name: agentName(name) }),
        });
        if (unread !== undefined) agents.readChat(agentId, unread);
        return { agent: requireAgent(agentId) };
      };
      return change.archived === undefined
        ? update()
        : agents.archivingInTurn(agentId, update);
    },

    "agent/open": ({ agentId }) => ({ agent: agents.readChat(agentId) }),

    "agent/resetChat": ({ agentId }) => agents.resetChat(agentId),

    // Routines: the agent makes and changes them in chat; the member lists them,
    // pauses, tests and deletes them in the agent's details.
    "routine/list": ({ agentId }) => {
      requireAgent(agentId);
      return { routines: routines.list(agentId) };
    },
    "routine/runs": ({ routineId, before }) => routines.runs(routineId, before),
    "routine/update": ({ routineId, paused }) => ({
      routine: routines.pause(routineId, paused),
    }),
    "routine/run": ({ routineId, missedRunId }) => ({
      run: routines.runNow(routineId, missedRunId),
    }),
    "routine/delete": ({ routineId }) => {
      routines.remove(routineId);
      return {};
    },

    "agent/delete": ({ agentId }) => agents.deleteAgent(agentId),

    "file/upload": ({ agentId, name, mediaType, data }) => {
      requireAgent(agentId);
      if (name === "." || name === ".." || /[/\\\p{Cc}]/u.test(name))
        throw new RequestError("invalid_params", "That is not a file name.");
      const bytes = Buffer.from(data, "base64");
      if (bytes.length > MAX_FILE_BYTES)
        throw new RequestError(
          "invalid_params",
          "The file is larger than 10 MB.",
        );
      const file = attachmentFile(
        name,
        bytes.length,
        mediaType || mediaTypeOf(name),
      );
      store.transaction(() => store.saveFile(agentId, file, bytes, null));
      return { file };
    },

    "file/read": ({ fileId }) => {
      const stored = store.storedFile(fileId);
      if (stored === undefined)
        throw new RequestError("not_found", "No file with that ID.");
      return {
        file: stored.file,
        data: Buffer.from(stored.data).toString("base64"),
      };
    },
  } satisfies Partial<Handlers>;
}

/** Refuses a key its provider refused, or could not be asked about (`checkKey`). */
function requireAccepted(checked: "accepted" | "refused" | "unchecked"): void {
  if (checked === "refused")
    throw new RequestError("key_refused", "The provider refused this key.");
  if (checked === "unchecked")
    throw new RequestError(
      "key_unchecked",
      "The provider could not be asked whether it accepts this key.",
    );
}
