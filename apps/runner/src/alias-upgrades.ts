// Review and change one workspace alias. Each reference keeps its resolved choice, so a
// running turn, an excluded thread or a direct choice never starts following the new target.
import { createHash } from "node:crypto";
import {
  type AliasImpact,
  type ClientParams,
  type ClientResult,
  MAX_ALIAS_IMPACT,
  type ModelAlias,
  selectionOf,
} from "@yourterms/protocol";
import { checkAliasName, notifyModelList } from "./agent-methods.ts";
import type { Meters } from "./background-work.ts";
import type { Broadcasting, Handlers } from "./clients.ts";
import {
  type ConfiguredModel,
  contextLimit,
  stepAllowance,
} from "./counting.ts";
import type { ModelRules } from "./model-rules.ts";
import { RequestError } from "./request-error.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import type { TurnWakes } from "./turns.ts";

type Cursor = NonNullable<ClientParams<"model/previewAlias">["after"]>;
type Page = ClientResult<"model/previewAlias">;
type Assignment = ReturnType<Core["store"]["aliasUses"]>[number];

const assignmentId = ({ main, agentId, id }: Assignment) =>
  main ? agentId : id;

export function aliasUpgrades(
  host: Pick<Core, "store" | "models"> &
    Pick<
      ModelRules,
      "modelOf" | "listedModels" | "requireSelection" | "queueFits"
    > &
    Pick<Meters, "withModel"> &
    Pick<TurnWakes, "wake"> &
    Pick<Lookups, "requireAgent" | "requireThread" | "notifyAgent"> &
    Pick<Parts, "routines"> &
    Pick<Broadcasting, "notifyAll">,
) {
  const { store, routines, requireAgent, requireThread, withModel } = host;

  function impactGroup(
    row: Assignment,
    source: Cursor["source"],
    model: ConfiguredModel,
  ) {
    const impact: AliasImpact = {
      kind: row.main ? "agent" : source,
      id: assignmentId(row),
      name: row.main ? row.agentName : row.name,
      agentId: row.agentId,
      agentName: row.agentName,
      archived: Boolean(row.archived),
      inherited: false,
      adaptAnswer:
        source === "thread" &&
        store.longestUnsentAnswer(row.id) > stepAllowance(model),
      blocked: source === "thread" && !host.queueFits(row.id, model),
    };
    const group = [impact];
    if (row.main)
      for (const routine of store.inheritedRoutines(row.agentId))
        group.push({
          ...impact,
          ...routine,
          kind: "routine",
          inherited: true,
          adaptAnswer: false,
        });

    return group;
  }

  /** Resume on the first untouched assignment. An upgrade can remove earlier rows from the index. */
  function* assignments(id: string, after?: Cursor) {
    const sources: Cursor["source"][] =
      after?.source === "routine" ? ["routine"] : ["thread", "routine"];
    for (const source of sources) {
      let first = source === after?.source ? after.id : "";
      for (;;) {
        const rows = store.aliasUses(id, source, first, MAX_ALIAS_IMPACT + 1);
        yield* rows.slice(0, MAX_ALIAS_IMPACT).map((row) => ({ source, row }));
        const next = rows[MAX_ALIAS_IMPACT];
        if (!next) break;
        first = next.id;
      }
    }
  }

  function impactPage(aliasId: string, model: ConfiguredModel, after?: Cursor) {
    const items: AliasImpact[] = [];
    for (const { source, row } of assignments(aliasId, after)) {
      const group = impactGroup(row, source, model);
      const skip =
        after?.source === source && row.id === after.id ? after.skip : 0;
      const end = skip + MAX_ALIAS_IMPACT - items.length;
      items.push(...group.slice(skip, end));
      if (end < group.length)
        return { items, next: { source, id: row.id, skip: end } };
    }
    return { items, next: null };
  }

  /** The cursor may land among the routines inheriting a single agent's default. */
  function preview({ alias, after }: ClientParams<"model/previewAlias">): Page {
    const current = store.modelAlias(alias.id);
    if (!current)
      throw new RequestError("not_found", "No model alias with that ID.");
    checkAliasName(store, alias.name, alias.id);
    const model = host.requireSelection(alias);
    const before = host.modelOf(current.modelId);
    // If the old route disappeared, show the potential loss instead of assuming parity.
    const warnings = {
      providerChange: before?.provider.id !== model.provider.id,
      smallerContext: !before || contextLimit(model) < contextLimit(before),
      losesImages: !model.readsImages && before?.readsImages !== false,
    };
    const { items, next } = impactPage(alias.id, model, after);
    // A chain of page digests binds confirmation to both selections, warnings and affected
    // work. No preview state survives on the host. A change between pages fails at apply.
    const revision = createHash("sha256")
      .update(
        JSON.stringify([after?.revision, current, alias, warnings, items]),
      )
      .digest("hex");
    return {
      ...warnings,
      items,
      next: next && { ...next, revision },
      revision,
    };
  }

  /** Recheck every reviewed page before any switch can interrupt a background summary. */
  function verify(
    alias: ModelAlias,
    revision: string,
    includeThreads: boolean,
  ) {
    const excluded = new Set<string>();
    let after: Cursor | undefined;
    let page: Page;
    do {
      page = preview({ alias, after });
      for (const item of page.items)
        if (item.blocked || (item.kind === "thread" && !includeThreads))
          excluded.add(item.id);
      after = page.next ?? undefined;
    } while (after);
    if (page.revision !== revision)
      throw new RequestError(
        "submission_conflict",
        "The alias or affected work changed. Review the change again.",
      );
    return excluded;
  }

  function apply(alias: ModelAlias, revision: string, includeThreads: boolean) {
    const agents: string[] = [];
    const waiting: string[] = [];
    const changedRoutines = new Set<string>();
    const target = selectionOf({ ...alias, aliasId: alias.id });
    const excluded = verify(alias, revision, includeThreads);
    function moveThread(row: Assignment) {
      const { id, agentId, main } = row;
      const thread = requireThread(id);
      if (thread.routineId) changedRoutines.add(thread.routineId);
      const selection = excluded.has(assignmentId(row))
        ? selectionOf({ ...thread, aliasId: undefined })
        : target;
      if (main) {
        store.saveAgent({ ...requireAgent(agentId), ...selection });
        agents.push(agentId);
      }
      const moved = withModel(thread, selection);
      if (moved !== thread)
        store.append(id, { type: "thread/updated", thread: moved });
      return moved.modelId !== thread.modelId || moved.effort !== thread.effort;
    }
    for (const { source, row } of assignments(alias.id)) {
      if (source === "thread") {
        const switched = moveThread(row);
        if (switched && store.waitingDelivery(row.id)) waiting.push(row.id);
        continue;
      }
      const { id } = row;
      store.saveRoutine({
        ...routines.requireRoutine(id),
        selection: target,
      });
      changedRoutines.add(id);
    }
    store.saveModelAlias(alias);
    return { agents, changedRoutines, waiting };
  }

  return {
    "model/previewAlias": preview,
    "model/upgradeAlias": ({ alias, revision, includeThreads = true }) => {
      const { agents, changedRoutines, waiting } = store.transaction(() =>
        apply(alias, revision, includeThreads),
      );
      // The old model may have been unavailable. A wake starts its own transaction.
      for (const id of waiting) host.wake(id);
      for (const id of agents) {
        host.notifyAgent(id);
        for (const routine of store.inheritedRoutines(id))
          changedRoutines.add(routine.id);
      }
      for (const id of changedRoutines) routines.notify(id);
      notifyModelList(host);
      return { alias };
    },
  } satisfies Partial<Handlers>;
}
