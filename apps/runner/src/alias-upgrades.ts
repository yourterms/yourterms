// Review and change one workspace alias. Each reference keeps its resolved choice, so a
// running turn, an excluded thread or a direct choice never starts following the new target.
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import {
  type AliasImpact,
  type ClientParams,
  type ClientResult,
  MAX_ALIAS_IMPACT,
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
import { type ModelRules, sameSelection } from "./model-rules.ts";
import { RequestError } from "./request-error.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import type { AliasMove, AliasUpgrade } from "./store.ts";
import type { TurnWakes } from "./turns.ts";

type Cursor = NonNullable<ClientParams<"model/previewAlias">["after"]>;
type Page = ClientResult<"model/previewAlias">;
type Assignment = ReturnType<Core["store"]["aliasUses"]>[number];

const assignmentId = ({ main, agentId, id }: Assignment) =>
  main ? agentId : id;

export function aliasUpgrades(
  host: Pick<Core, "store" | "models" | "closing"> &
    Pick<
      ModelRules,
      "modelOf" | "listedModels" | "requireSelection" | "queueFits"
    > &
    Pick<Meters, "withModel"> &
    Pick<TurnWakes, "wake"> &
    Pick<Lookups, "notifyAgent"> &
    Pick<Parts, "routines"> &
    Pick<Broadcasting, "notifyAll">,
) {
  const { store, routines, withModel } = host;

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
      blocked:
        source === "thread" && !host.queueFits(row.id, stepAllowance(model)),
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

  /** Resume on the first untouched assignment. */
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

  function conflict(): never {
    throw new RequestError(
      "submission_conflict",
      "The alias or affected work changed. Review the change again.",
    );
  }

  /** Stage only the reviewed IDs and exclusions, never a copy of a header we might overwrite. */
  function moves(page: Page, includeThreads: boolean): AliasMove[] {
    return page.items
      .filter((item) => !item.inherited)
      .map(({ kind, id, blocked }) => ({
        kind,
        id,
        detach: blocked || (kind === "thread" && !includeThreads),
      }));
  }

  async function discardUnconfirmed() {
    while (!host.closing() && store.takeAliasPage()) await setImmediate();
  }

  function moveThread(
    { alias, allowance, from }: AliasUpgrade,
    { kind, id, detach }: AliasMove,
    changedRoutines: Set<string>,
  ) {
    // A reset may have replaced the main chat. A direct choice or deletion wins.
    const agent = kind === "agent" ? store.agent(id) : undefined;
    const thread = store.thread(agent?.chatId ?? id);
    if (!thread || !sameSelection(thread, from)) return;
    if (thread.routineId) changedRoutines.add(thread.routineId);
    const selection =
      detach || !host.queueFits(thread.id, allowance)
        ? selectionOf({ ...thread, aliasId: undefined })
        : selectionOf({ ...alias, aliasId: alias.id });
    if (agent) store.saveAgent({ ...agent, ...selection });
    const moved = withModel(thread, selection);
    if (moved === thread) return;
    store.append(thread.id, { type: "thread/updated", thread: moved });
    return { agent, thread: moved };
  }

  function movePage(upgrade: AliasUpgrade, choices: AliasMove[]) {
    const { alias } = upgrade;
    const threads = [];
    const changedRoutines = new Set<string>();
    for (const choice of choices) {
      if (choice.kind === "routine") {
        const routine = store.routine(choice.id);
        if (routine?.selection?.aliasId !== alias.id) continue;
        store.saveRoutine({
          ...routine,
          selection: selectionOf({ ...alias, aliasId: alias.id }),
        });
        changedRoutines.add(choice.id);
      } else {
        const moved = moveThread(upgrade, choice, changedRoutines);
        if (moved) threads.push(moved);
      }
    }
    return { threads, changedRoutines };
  }

  function notify({ threads, changedRoutines }: ReturnType<typeof movePage>) {
    for (const { agent, thread } of threads) {
      // The old model may have been unavailable. A wake starts its own transaction.
      if (thread.aliasId && store.waitingDelivery(thread.id))
        host.wake(thread.id);
      if (!agent) continue;
      host.notifyAgent(agent.id);
      for (const routine of store.inheritedRoutines(agent.id))
        changedRoutines.add(routine.id);
    }
    for (const id of changedRoutines) routines.notify(id);
  }

  /** Each page and its removal commit together. Only the first publishes the new target. */
  async function apply(upgrade: AliasUpgrade, first?: AliasMove[]) {
    while (!host.closing()) {
      const { pending, updates } = store.transaction(() => {
        const choices = first ?? store.takeAliasPage();
        if (!choices) throw new Error("Missing alias upgrade page");
        const updates = movePage(upgrade, choices);
        const pending = store.hasAliasPages();
        if (first || !pending) {
          const { alias, ...progress } = upgrade;
          store.saveModelAlias(alias, pending ? progress : undefined);
        }
        return { updates, pending };
      });
      if (first) notifyModelList(host);
      notify(updates);
      if (!pending) return;
      first = undefined;
      await setImmediate();
    }
  }

  let busy = true;

  async function resume() {
    const pending = store.pendingAliasUpgrade();
    if (pending) await apply(pending);
    else await discardUnconfirmed();
    busy = false;
  }

  async function verifyAndApply({
    alias,
    revision,
    includeThreads = true,
  }: ClientParams<"model/upgradeAlias">) {
    let page = preview({ alias });
    const allowance = stepAllowance(host.requireSelection(alias));
    const first = moves(page, includeThreads);
    if (page.next) {
      const review = store.watchAlias(alias.id, allowance);
      try {
        while (page.next) {
          review.watchOwners(page.items);
          await setImmediate();
          if (host.closing() || review.changed()) conflict();
          page = preview({ alias, after: page.next });
          store.stageAliasPage(moves(page, includeThreads));
        }
      } finally {
        review.close();
      }
    }
    if (page.revision !== revision) conflict();
    // No await between the last check and the first commit, even for an empty alias.
    const current = store.modelAlias(alias.id);
    if (!current) conflict();
    await apply(
      {
        alias,
        from: selectionOf({ ...current, aliasId: alias.id }),
        allowance,
      },
      first,
    );
  }

  async function upgrade(params: ClientParams<"model/upgradeAlias">) {
    if (busy || store.hasAliasPages())
      throw new RequestError(
        "alias_busy",
        "The host is busy. Try changing the alias again in a moment.",
      );
    busy = true;
    try {
      await verifyAndApply(params);
      return { alias: params.alias };
    } catch (error) {
      if (!store.pendingAliasUpgrade()) await discardUnconfirmed();
      throw error;
    } finally {
      busy = false;
    }
  }

  return {
    resume,
    methods: {
      "model/previewAlias": preview,
      "model/upgradeAlias": upgrade,
    } satisfies Partial<Handlers>,
  };
}
