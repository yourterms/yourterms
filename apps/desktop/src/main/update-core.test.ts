// The updater's rules (docs/releasing.md#the-apps-updates), checked on every order of events up to
// a fixed length, on Windows and on macOS, whose install first prepares the download. A walk starts from each seed and applies every event the world can send next:
// the member's clicks and choices, the clock, the window's files, a restart, and the results of
// the requests, downloads and installs the updater started, an earlier one's included. Beside
// the updater's state it keeps its own record of what has been observed (which version and sum the
// live check verified, what the member consented to, which version was handed over), and it checks
// each step's effects and the window against that record, never against the updater's own
// reasoning. The first rule broken fails the test with the shortest sequence of events that
// breaks it.
import { expect, test } from "vitest";
import type { UpdateChannel, UpdateStatus } from "../preload/bridge.ts";
import {
  CHECK_EVERY_MS,
  checkDue,
  type Effect,
  type Event,
  initial,
  isNewer,
  type Platform,
  polls,
  type Saved,
  type State,
  step,
  view,
} from "./update-core.ts";

const RUNNING = "2027.1.1";
const A = "2027.1.2";
const B = "2027.2.1";
const AWAY = 600;
const MONTH = 30 * 24 * 60 * 60 * 1000;

/** An operation the updater started whose result has not come. */
type Pending =
  | { kind: "release"; g: number }
  | { kind: "list"; g: number; version: string }
  | { kind: "transfer"; job: number }
  /** `before` is what the profile held before the handover wrote it; `added` the version it added. */
  | { kind: "handedOver"; job: number; before: Saved; added: string | null }
  /** macOS: the download being unpacked and checked, as `version`. */
  | { kind: "prepare"; job: number; version: string }
  | { kind: "cleanedUp" }
  | { kind: "load" };

/** What the walk has observed, from events and effects only. */
type Ghost = {
  supported: State["supported"];
  platform: Platform;
  /** The newest version a preparing found installed in place of the app's bundle. */
  floor: string;
  /** macOS: the checked download being prepared, until its result or its discard. */
  preparing: { job: number; version: string; sum: string } | null;
  /** The updater has read the profile. */
  loaded: boolean;
  started: boolean;
  channel: UpdateChannel;
  automatic: boolean;
  filesHeld: boolean;
  /** The check under way: its generation, and the version its release list named. */
  live: { g: number; candidate: string | null } | null;
  /** What the live channel's last check verified, until something withdrew it. */
  verified: { version: string; sum: string; by: number } | null;
  /** A version a check found newer releases than. */
  superseded: string | null;
  /** The member's consent, for one attempt; `job` once a download carries it. */
  grant: { version: string; sum: string; job: number | null } | null;
  /** Try again, given for this version and sum, and the check it started. */
  retry: { version: string; sum: string; g: number | null } | null;
  /** The download under way. */
  job: { id: number; version: string; sum: string } | null;
  /** The checked installer a download left. */
  file: { job: number; version: string; sum: string } | null;
  /** The last failed download, and the newest check generation issued when it failed. */
  failure: { version: string; sum: string; after: number } | null;
  /** The job whose installer was handed over, until its result; `done` once it started. */
  handing: number | null;
  done: boolean;
  /** The versions this profile handed over and has not seen running. */
  blocked: string[];
  maxG: number;
};

type Shown = { version: string; action: number; label: string };

type Node = {
  state: State;
  ghost: Ghost;
  pending: Pending[];
  /** What the profile holds on disk. */
  saved: Saved;
  away: boolean;
  /** The clock, in milliseconds. */
  t: number;
  /** The actions the window showed, newest first. */
  shown: Shown[];
  /** The effects of the step into this node. */
  effects: Effect[];
  parent: Node | null;
  label: string;
};

class Broken extends Error {}

/** Situations the walk must reach, so a narrower walk fails rather than passing on less. */
const reached = new Set<string>();

const labelOf = (status: UpdateStatus) =>
  status.state === "available"
    ? "Update now"
    : status.state === "waiting"
      ? "Restart now"
      : "Try again";

/** The versions a profile holds back for a start as RUNNING: the newer ones it records. */
const pendingOn = (saved: Saved) =>
  saved.unresolved.filter((each) => isNewer(each, RUNNING));

function seed(
  saved: Saved,
  supported: State["supported"] = true,
  platform: Platform = "win32",
): Node {
  const state = initial(RUNNING, supported, platform);
  const ghost: Ghost = {
    supported,
    platform,
    floor: RUNNING,
    preparing: null,
    loaded: false,
    started: false,
    channel: "stable",
    automatic: false,
    filesHeld: false,
    live: null,
    verified: null,
    superseded: null,
    grant: null,
    retry: null,
    job: null,
    file: null,
    failure: null,
    handing: null,
    done: false,
    blocked: pendingOn(saved),
    maxG: 0,
  };
  const start: Node = {
    state,
    ghost,
    pending: [],
    saved,
    away: false,
    t: 0,
    shown: [],
    effects: [],
    parent: null,
    label: `start on ${platform}: ${saved.channel}, Automatic ${saved.automatic ? "on" : "off"}${saved.unresolved.length ? `, ${saved.unresolved} unresolved` : ""}${supported === true ? "" : `, not supported (${supported})`}`,
  };
  return apply(start, "app starts", { type: "started" });
}

/** A copy of the record whose parts the next step may change. */
const copy = (g: Ghost): Ghost => ({
  ...g,
  live: g.live && { ...g.live },
  grant: g.grant && { ...g.grant },
  retry: g.retry && { ...g.retry },
});

/** The node after `event`, with every rule checked on the step; throws `Broken` when one fails. */
function apply(node: Node, label: string, event: Event): Node {
  const at = { now: node.t, idle: node.away ? AWAY : 0 };
  const { state, effects } = step(node.state, event, at);
  const next: Node = {
    ...node,
    state,
    ghost: copy(node.ghost),
    pending: [...node.pending],
    shown: node.shown,
    effects,
    parent: node,
    label,
  };
  const broken = (rule: string) => {
    throw new Broken(`${rule}\n  after: ${trace(next).join(" → ")}`);
  };
  const stale = isStale(node, event);
  if (stale && event.type !== "due") reached.add(`a late ${event.type}`);
  if (stale && (effects.length > 0 || !same(node.state, state)))
    broken("I8 a result for a dropped or finished operation changed something");
  const observer = observers[event.type] as
    | ((g: Ghost, e: Event, before: Node) => void)
    | undefined;
  if (!stale) observer?.(next.ghost, event, node);
  for (const effect of effects) perform(next, effect, broken);
  promises(node, next, event, effects, broken);
  window(next, broken);
  return next;
}

function isStale({ ghost }: Node, event: Event): boolean {
  switch (event.type) {
    case "release":
      return ghost.live?.g !== event.g || ghost.live.candidate !== null;
    case "list":
      return ghost.live?.g !== event.g || ghost.live.candidate === null;
    case "transfer":
      return ghost.job?.id !== event.job;
    case "handedOver":
      return ghost.handing !== event.job;
    case "prepared":
      return ghost.preparing?.job !== event.job;
    default:
      return false;
  }
}

const same = (a: State, b: State) => JSON.stringify(a) === JSON.stringify(b);

type Of<U, T> = Extract<U, { type: T }>;

function withdraw(g: Ghost): void {
  g.verified = null;
  g.grant = null;
}

/** What each event tells the record, when it is not stale. */
const observers: {
  [T in Event["type"]]?: (g: Ghost, event: Of<Event, T>, before: Node) => void;
} = {
  loaded(g, { saved }) {
    if (!saved) return;
    g.loaded = true;
    g.channel = saved.channel;
    g.automatic = saved.automatic;
  },
  cleanedUp(g) {
    g.started = true;
  },
  saved(g, { choices }) {
    if (choices.channel !== g.channel) {
      withdraw(g);
      g.live = null;
      g.retry = null;
    }
    g.channel = choices.channel;
    g.automatic = choices.automatic;
  },
  filesHeld(g, { held }) {
    g.filesHeld = held;
  },
  release(g, { result }) {
    if (
      result !== "unknown" &&
      result !== null &&
      isNewer(result.version, g.floor)
    ) {
      if (g.verified && g.verified.version !== result.version) {
        g.superseded = g.verified.version;
        withdraw(g);
      }
      if (g.live) g.live.candidate = result.version;
      return;
    }
    if (result !== "unknown") withdraw(g);
    g.live = null;
    g.retry = null;
  },
  list(g, { g: generation, result }) {
    const version = g.live?.candidate ?? "";
    g.live = null;
    const retry = g.retry;
    g.retry = null;
    if (result === "refused" || result === "unreadable") return withdraw(g);
    const { sum } = result;
    if (g.verified?.version === version && g.verified.sum !== sum)
      reached.add("the same version verified with another sum");
    if (g.blocked.includes(version))
      reached.add("a version whose install failed verified again");
    if (g.verified?.version !== version || g.verified.sum !== sum)
      g.grant = null;
    g.verified = { version, sum, by: generation };
    if (g.superseded === version) g.superseded = null;
    if (
      retry?.g === generation &&
      retry.version === version &&
      retry.sum === sum
    ) {
      g.grant = { version, sum, job: null };
      reached.add("Try again's check verified the failed version");
    }
  },
  transfer(g, { result }) {
    const job = g.job;
    if (!job) return;
    g.job = null;
    if (result === "ready") {
      g.file = { ...job, job: job.id };
      if (g.failure?.version === job.version) g.failure = null;
    } else {
      g.failure = { version: job.version, sum: job.sum, after: g.maxG };
      if (g.grant?.job === job.id) g.grant = null;
    }
  },
  handedOver(g, { result }) {
    g.handing = null;
    g.done = result === "started";
  },
  prepared(g, { result }) {
    const prepared = g.preparing;
    g.preparing = null;
    if (result === "ready" || !prepared) return;
    if (result === "failed") {
      reached.add("a Mac download that could not be prepared");
      // Nothing was tried, so this counts as a failed download of that version.
      g.failure = {
        version: prepared.version,
        sum: prepared.sum,
        after: g.maxG,
      };
      if (g.grant?.job === prepared.job) g.grant = null;
      g.file = null;
      return;
    }
    reached.add("a newer version found installed in the app's place");
    if (isNewer(result.installed, g.floor)) g.floor = result.installed;
    g.file = null;
    withdraw(g);
  },
  // The window takes a click on the action it shows; Try again only while no check is under way.
  click(g, { version, action }, before) {
    const shown = offered(before);
    if (shown?.version !== version || shown.action !== action) return;
    if (!g.verified) return;
    const { sum } = g.verified;
    if (shown.label === "Try again") g.retry = { version, sum, g: null };
    else g.grant = { version, sum, job: null };
  },
};

type Broke = (rule: string) => never;

/**
 * Checks that `version` and `sum` are what the live check verified, and newer than the app and
 * than any version found installed in its place.
 */
function named(
  g: Ghost,
  what: string,
  version: string,
  sum: string,
  broken: Broke,
) {
  if (!isNewer(version, g.floor))
    broken(`I2 ${what} of ${version}, not newer than ${g.floor}`);
  if (g.superseded === version)
    broken(`I2 ${what} of ${version} after a check found a newer one`);
  if (g.verified?.version !== version || g.verified.sum !== sum)
    broken(`I1 ${what} of ${version} that the live check has not verified`);
}

/** Whether the member's consent covers this attempt, which uses it up. */
function consented(g: Ghost, version: string, sum: string, job: number) {
  const grant = g.grant;
  return (
    grant?.version === version &&
    grant.sum === sum &&
    (grant.job === null || grant.job === job)
  );
}

/** What each effect tells the record, and the rules it must keep. */
const performers: {
  [T in Effect["type"]]: (
    next: Node,
    effect: Of<Effect, T>,
    broken: Broke,
  ) => void;
} = {
  save(next, { saved }, broken) {
    if (next.ghost.blocked.some((each) => !saved.unresolved.includes(each)))
      broken("I5 a save dropped an unresolved version");
  },
  load(next) {
    next.pending.push({ kind: "load" });
  },
  cleanUp(next) {
    next.pending.push({ kind: "cleanedUp" });
  },
  fetchRelease(next, { g: generation }, broken) {
    const g = next.ghost;
    if (g.live) broken("I8 a second check while one was under way");
    g.live = { g: generation, candidate: null };
    g.maxG = generation;
    if (g.retry && g.retry.g === null) g.retry.g = generation;
    push(next, { kind: "release", g: generation });
  },
  fetchList(next, { g: generation }) {
    const version = next.ghost.live?.candidate ?? "";
    push(next, { kind: "list", g: generation, version });
  },
  download(next, { job, version, sum }, broken) {
    const g = next.ghost;
    named(g, "download", version, sum, broken);
    if (g.grant?.job === null && consented(g, version, sum, job))
      g.grant.job = job;
    else {
      if (!g.automatic)
        broken(
          `I3 a download of ${version} without consent, or with consent already used, while Automatic updates were off`,
        );
      if (g.blocked.includes(version))
        broken(`I5 an automatic download of ${version}, whose install failed`);
      const f = g.failure;
      const fresh = (g.verified?.by ?? 0) > (f?.after ?? 0);
      if (f?.version === version && f.sum === sum && !fresh)
        broken(
          `I6 ${version} downloaded again without a check started after its download failed`,
        );
    }
    g.job = { id: job, version, sum };
    push(next, { kind: "transfer", job });
  },
  discard(next, { job }) {
    const g = next.ghost;
    if (g.job?.id === job) g.job = null;
    if (g.file?.job === job) g.file = null;
    if (g.grant?.job === job) g.grant = null;
    if (g.preparing?.job === job) g.preparing = null;
  },
  // Preparing begins the install: it keeps the rules a handover keeps, and the handover keeps
  // them again once it is done.
  prepare(next, { job, version }, broken) {
    const g = next.ghost;
    if (g.platform !== "darwin") broken("I1 a Windows install prepared");
    const file = g.file;
    if (file?.job !== job || file.version !== version) {
      broken("I1 a preparing of a file that is not the checked download");
      return;
    }
    named(g, "preparing", version, file.sum, broken);
    // The consent Restart now gave goes with this download to its handover.
    if (allowed(next, version, file.sum, job, "prepared", broken) && g.grant)
      g.grant.job = job;
    g.preparing = { job, version, sum: file.sum };
    push(next, { kind: "prepare", job, version });
  },
  unprepare(next, { job }, broken) {
    if (next.ghost.preparing !== null || next.ghost.file?.job !== job)
      broken("I1 unpreparing a download that was not just prepared");
  },
  handOver(next, { job, saved }, broken) {
    const g = next.ghost;
    const file = g.file;
    if (file?.job !== job) {
      broken("I1 a handover of a file that is not the checked download");
      return;
    }
    const { version, sum } = file;
    named(g, "handover", version, sum, broken);
    if (!allowed(next, version, sum, job, "installed", broken))
      reached.add("an automatic install");
    g.grant = consented(g, version, sum, job) ? null : g.grant;
    if (!saved.unresolved.includes(version))
      broken("I5 a handover that does not record its version first");
    if (g.blocked.some((each) => !saved.unresolved.includes(each)))
      broken("I5 a handover's record dropped an unresolved version");
    const added = g.blocked.includes(version) ? null : version;
    next.pending.push({ kind: "handedOver", job, before: next.saved, added });
    next.saved = saved;
    g.blocked = [...new Set([...g.blocked, version])];
    g.handing = job;
    g.live = null;
    g.retry = null;
  },
};

/**
 * Whether the member's consent covers this attempt; without it, the rules for installing by
 * itself must hold, now.
 */
function allowed(
  next: Node,
  version: string,
  sum: string,
  job: number,
  what: string,
  broken: Broke,
): boolean {
  const g = next.ghost;
  if (consented(g, version, sum, job)) return true;
  if (!g.automatic)
    broken(
      `I3 ${version} ${what} without consent while Automatic updates were off`,
    );
  if (g.blocked.includes(version))
    broken(`I5 ${version} ${what} again by itself after its install failed`);
  if (!next.away)
    broken(
      `I4 ${version} ${what} by itself while the member was at the computer`,
    );
  if (g.filesHeld)
    broken(`I4 ${version} ${what} by itself while unsent files were held`);
  return false;
}

function perform(next: Node, effect: Effect, broken: Broke): void {
  const g = next.ghost;
  if (g.supported !== true && effect.type !== "save")
    broken(`I11 an app that does not update itself ran ${effect.type}`);
  if (!g.loaded && effect.type !== "load")
    broken(`I12 ${effect.type} before the profile was read`);
  if (g.handing !== null || g.done)
    broken(`I7 ${effect.type} while the installer was handed over`);
  (performers[effect.type] as (n: Node, e: Effect, b: Broke) => void)(
    next,
    effect,
    broken,
  );
}

/** Keeps at most two operations of a kind under way, as an older one may still answer. */
function push(next: Node, pending: Pending): void {
  const kind = next.pending.filter((each) => each.kind === pending.kind);
  if (kind.length === 2)
    next.pending = next.pending.filter((each) => each !== kind[0]);
  next.pending.push(pending);
}

/**
 * On macOS a handover follows only the preparing of its own download, and a prepared install goes
 * on exactly when it may: by the member's consent, or with them still away and no files held.
 */
function preparing(
  before: Node,
  next: Node,
  event: Event,
  effects: Effect[],
  broken: Broke,
): void {
  const g = next.ghost;
  const handing = effects.find((each) => each.type === "handOver");
  const ready =
    event.type === "prepared" &&
    event.result === "ready" &&
    !isStale(before, event);
  if (handing && g.platform === "darwin" && !ready)
    broken("I1 a Mac handover that did not follow its preparing");
  if (event.type !== "prepared" || isStale(before, event)) return;
  const p = before.ghost.preparing;
  if (!ready || !p) return;
  // What held before the step, as the handover records its version.
  const b = before.ghost;
  const go =
    consented(b, p.version, p.sum, p.job) ||
    (b.automatic &&
      next.away &&
      !b.filesHeld &&
      !b.blocked.includes(p.version));
  if (go && handing?.job !== p.job)
    broken("I9 a prepared Mac install that may go on did not go on");
  if (!go && handing)
    broken(
      "I4 a prepared Mac install went on after the member came back or held files",
    );
  reached.add(
    go
      ? "a Mac handover after its preparing"
      : "a Mac install called off at its last gate",
  );
}

/** What the step must have started, given what was observed. */
function promises(
  before: Node,
  next: Node,
  event: Event,
  effects: Effect[],
  broken: Broke,
): void {
  const g = next.ghost;
  preparing(before, next, event, effects, broken);
  // A consent or Try again the window took that no download, install or check took up.
  if (event.type === "click" && g.grant?.job === null)
    broken("I9 an accepted Update now or Restart now started nothing");
  if (event.type === "click" && g.retry?.g === null)
    broken("I9 an accepted Try again did not check");
  if (event.type === "poll" && waitingWhileAway(next))
    broken(
      "I9 a checked download waited past the half-minute look although the member was away",
    );
  const idle =
    g.started && g.supported === true && g.handing === null && !g.done;
  if (idle && !g.live && checkDue(next.state) === null)
    broken("I8 no check under way and no check timer");
  readsAgain(next, broken);
  const fired = event.type === "due" && isDue(before);
  if (fired && !effects.some((each) => each.type === "fetchRelease"))
    broken("I9 the check timer fired and no check started");
  if (fired) noteFired(before);
  if (event.type === "list") retries(before, next, event.g, effects, broken);
}

function noteFired(before: Node): void {
  const failed = view(before.state).status;
  if (failed.state === "failed" && failed.reason === "install")
    reached.add("the check timer fired after an install failed");
  if ((checkDue(before.state) ?? 0) > before.t)
    reached.add("the check timer fired after the clock was set back");
}

/** While the profile could not be read, the updater keeps reading it again. */
function readsAgain(next: Node, broken: Broke): void {
  const { status } = view(next.state);
  if (status.state !== "failed" || status.reason !== "unread") return;
  reached.add("the profile could not be read");
  if (!polls(next.state))
    broken("I8 the profile could not be read, and nothing reads it again");
}

/**
 * A check that just verified a version whose download failed before it started, with nothing
 * under way, owes Automatic updates' retry, unless that version was ever handed over.
 */
function retries(
  before: Node,
  next: Node,
  generation: number,
  effects: Effect[],
  broken: Broke,
): void {
  const g = next.ghost;
  const f = g.failure;
  const v = g.verified;
  if (!f || v?.by !== generation || v.version !== f.version || v.sum !== f.sum)
    return;
  if (generation <= f.after || before.ghost.job || g.handing !== null || g.done)
    return;
  if (g.blocked.includes(v.version)) return;
  reached.add("a check owed a failed download its retry");
  if (g.automatic && !effects.some((each) => each.type === "download"))
    broken(
      "I9 a check verified a version whose download failed, and Automatic updates did not download it again",
    );
}

function waitingWhileAway({ ghost: g, away }: Node): boolean {
  const file = g.file;
  return (
    file !== null &&
    away &&
    g.handing === null &&
    g.preparing === null &&
    !g.done &&
    g.verified?.version === file.version &&
    g.verified.sum === file.sum &&
    g.automatic &&
    !g.filesHeld &&
    !g.blocked.includes(file.version)
  );
}

/** What the window shows must be what was observed. */
function window(next: Node, broken: (rule: string) => never): void {
  const g = next.ghost;
  const { status } = view(next.state);
  const handing = g.handing !== null || g.done;
  if ((status.state === "installing") !== handing)
    broken(
      `I10 the window shows ${status.state} while ${handing ? "" : "not "}installing`,
    );
  if (status.state === "waiting" && !g.automatic)
    broken("I10 waiting shown with Automatic updates off");
  const version = "version" in status ? status.version : null;
  if (version && version !== g.verified?.version)
    broken(
      `I10 the window shows ${version}, which is not the verified version`,
    );
  const recorded =
    status.state === "failed" &&
    (status.reason === "install" || status.reason === "unfinished");
  if (recorded && !g.blocked.includes(status.version))
    broken("I10 an install failure shown for a version not recorded");
  if (status.state === "failed" && status.reason === "unrecorded")
    reached.add("a handover whose version could not be recorded");
  remember(next);
}

/** Keeps the last two actions the window showed, each by its id and its button. */
function remember(next: Node): void {
  const shown = offered(next);
  if (!shown) return;
  const last = next.shown[0];
  if (last?.action !== shown.action || last.label !== shown.label)
    next.shown = [shown, ...next.shown].slice(0, 2);
}

/** The button Settings shows on the update, and its action: none while it checks. */
function offered({ state }: Node): Shown | null {
  const { checking, status } = view(state);
  if (checking || !("action" in status)) return null;
  return {
    version: status.version,
    action: status.action,
    label: labelOf(status),
  };
}

function trace(node: Node): string[] {
  const labels: string[] = [];
  for (let n: Node | null = node; n; n = n.parent) labels.unshift(n.label);
  return labels;
}

const RELEASES = ["unknown", null, RUNNING, A, B] as const;
const LISTS = ["refused", "unreadable", "sum 1", "sum 2"] as const;

type Move = [label: string, next: () => Node];

/** Every event that can come next, by label. */
function moves(node: Node): Move[] {
  const out: Move[] = [];
  const add = (label: string, event: Event, from: Node = node) =>
    out.push([label, () => apply(from, label, event)]);
  add("check now", { type: "checkNow" });
  // The shell's timer waits until the deadline, and never longer than an interval.
  const due = checkDue(node.state);
  if (due !== null) {
    const fires = Math.min(due, node.t + CHECK_EVERY_MS[node.state.channel]);
    add(
      "timer fires",
      { type: "due" },
      { ...node, t: Math.max(node.t, fires) },
    );
  }
  add("stale timer callback", { type: "due" });
  out.push([
    "clock set back a month",
    () => ({
      ...node,
      t: node.t - MONTH,
      effects: [],
      parent: node,
      label: "clock set back a month",
    }),
  ]);
  add("30-second look", { type: "poll" });
  const presence = node.away ? "member returns" : "member leaves";
  out.push([
    presence,
    () => ({
      ...node,
      away: !node.away,
      effects: [],
      parent: node,
      label: presence,
    }),
  ]);
  const held = !node.ghost.filesHeld;
  add(held ? "files attached" : "files sent", { type: "filesHeld", held });
  const other = node.ghost.channel === "stable" ? "latest" : "stable";
  choose(out, node, `switch to ${other}`, { channel: other });
  const automatic = !node.ghost.automatic;
  choose(out, node, `Automatic ${automatic ? "on" : "off"}`, { automatic });
  const shown = offered(node);
  if (shown) {
    const { version, action } = shown;
    add(`${shown.label} on ${version}`, { type: "click", version, action });
  }
  // A click the window sent for what it showed before, as just before a check began.
  const late = node.shown.find(
    (each) => each.action !== shown?.action || each.label !== shown.label,
  );
  if (late) {
    const { version, action } = late;
    const label = `late ${late.label} on ${version}`;
    out.push([
      label,
      () => lateClick(node, label, { type: "click", version, action }),
    ]);
  }
  out.push(["restart", () => restart(node)]);
  for (const pending of node.pending) completions(node, pending, out);
  return out;
}

/** A choice, whose save goes well, after which the shell reports it, or fails. */
function choose(
  out: Move[],
  node: Node,
  label: string,
  choice: Partial<{ channel: UpdateChannel; automatic: boolean }>,
): void {
  const event: Event = { type: "choose", choice };
  out.push([
    label,
    () => {
      const after = apply(node, label, event);
      const { effects } = step(node.state, event, { now: node.t, idle: 0 });
      const save = effects.find((each) => each.type === "save");
      if (!save) return after;
      const written = { ...after, saved: save.saved };
      return apply(written, "choice saved", {
        type: "saved",
        choices: save.saved,
      });
    },
  ]);
  out.push([
    `${label} (save fails)`,
    () => apply(node, `${label} (save fails)`, event),
  ]);
}

/** Each result an operation under way can give, by label. */
function results(pending: Pending, saved: Saved): [string, Event][] {
  switch (pending.kind) {
    case "cleanedUp":
      return [["folder cleaned", { type: "cleanedUp" }]];
    case "load":
      return [
        ["record read", { type: "loaded", saved }],
        ["record unreadable", { type: "loaded", saved: null }],
      ];
    case "release":
      return RELEASES.map((r) => [
        `release list: ${r ?? "none"}`,
        {
          type: "release",
          g: pending.g,
          result: r === "unknown" || r === null ? r : { version: r },
        },
      ]);
    case "list":
      return LISTS.map((r) => [
        `signed list of ${pending.version}: ${r}`,
        {
          type: "list",
          g: pending.g,
          result:
            r === "refused" || r === "unreadable"
              ? r
              : { sum: `${pending.version} ${r}`, url: pending.version },
        },
      ]);
    case "transfer":
      return (["ready", "download", "verify"] as const).map((r) => [
        `download: ${r}`,
        { type: "transfer", job: pending.job, result: r },
      ]);
    case "prepare":
      return [
        ["prepared", { type: "prepared", job: pending.job, result: "ready" }],
        [
          "could not prepare",
          { type: "prepared", job: pending.job, result: "failed" },
        ],
        [
          `${B} found installed`,
          { type: "prepared", job: pending.job, result: { installed: B } },
        ],
      ];
    case "handedOver":
      return [
        [
          "installer started",
          { type: "handedOver", job: pending.job, result: "started" },
        ],
        [
          "installer did not start",
          { type: "handedOver", job: pending.job, result: "failed" },
        ],
        [
          "record not written",
          { type: "handedOver", job: pending.job, result: "unrecorded" },
        ],
      ];
  }
}

function completions(node: Node, pending: Pending, out: Move[]): void {
  const kind = node.pending.filter((each) => each.kind === pending.kind);
  const suffix = kind.at(-1) === pending ? "" : " (earlier)";
  const from = {
    ...node,
    pending: node.pending.filter((each) => each !== pending),
  };
  for (const [label, event] of results(pending, node.saved))
    out.push([
      `${label}${suffix}`,
      () => apply(unwritten(from, pending, event), `${label}${suffix}`, event),
    ]);
}

/**
 * A handover whose record could not be written left the profile as it was, and holds back
 * nothing it added. The shell reports that within the same step, so nothing came between.
 */
function unwritten(node: Node, pending: Pending, event: Event): Node {
  if (pending.kind !== "handedOver" || event.type !== "handedOver") return node;
  if (event.result !== "unrecorded") return node;
  const { added } = pending;
  const g = node.ghost;
  const blocked = g.blocked.filter((each) => each !== added);
  // Nothing was tried, so this counts as a failed download of that version.
  const failure = g.file && { ...g.file, after: g.maxG };
  return {
    ...node,
    saved: pending.before,
    ghost: { ...g, blocked, failure: failure ?? g.failure },
  };
}

/** A click on an action the window no longer shows: it must change nothing. */
function lateClick(node: Node, label: string, event: Event): Node {
  const next = apply(node, label, event);
  if (next.effects.length > 0 || !same(node.state, next.state))
    throw new Broken(
      `I3 a click on an action the window no longer shows acted\n  after: ${trace(next).join(" → ")}`,
    );
  reached.add(
    offered(node)
      ? "a late click"
      : "a click sent before a check began, delivered during it",
  );
  return next;
}

/** Whether the check timer is due: its deadline passed, or lies more than an interval ahead. */
function isDue({ state, t }: Node): boolean {
  const due = checkDue(state);
  if (due === null) return false;
  return due <= t || due - t > CHECK_EVERY_MS[state.channel];
}

/**
 * The app starts again on the same profile, as after an installer that did not finish: a new
 * updater on what was saved, whose earlier operations never answer.
 */
function restart(node: Node): Node {
  if (node.saved.unresolved.length > 0)
    reached.add("a restart with an unresolved version");
  const fresh = seed(node.saved, node.ghost.supported, node.ghost.platform);
  return {
    ...fresh,
    away: node.away,
    t: node.t,
    parent: node,
    label: "restart",
  };
}

// Ids are renumbered by their order, which keeps which is newer, so two states that differ only
// in how many ids came before are one. The clock counts only as whether the check is due.
const ID =
  /"(g|offer|failure|id|job|next|by|after|handing|maxG|action)":(\d+)/g;

function key(node: Node): string {
  const { state, ghost, pending, saved, away, shown, t } = node;
  const early = state.deadline === null ? null : state.deadline - t;
  const every = CHECK_EVERY_MS[state.channel];
  const due =
    early === null
      ? null
      : early <= 0
        ? "due"
        : early > every
          ? "far"
          : "later";
  const json = JSON.stringify([state, due, ghost, pending, saved, away, shown])
    // The deadline itself is in `due`.
    .replace(/"deadline":-?\d+/, '"deadline":0');
  const ids = [...new Set([...json.matchAll(ID)].map((m) => Number(m[2])))];
  const rank = new Map(ids.sort((x, y) => x - y).map((id, i) => [id, i]));
  return json.replace(ID, (_, name, id) => `"${name}":${rank.get(Number(id))}`);
}

/** Walks every order of events, breadth first, to `depth` events after each seed's start. */
function explore(seeds: Node[], depth: number) {
  const seen = new Set(seeds.map(key));
  let frontier = seeds;
  let transitions = 0;
  for (let level = 0; level < depth; level++) {
    const next: Node[] = [];
    for (const node of frontier)
      for (const [, move] of moves(node)) {
        const after = move();
        transitions++;
        const k = key(after);
        if (seen.has(k)) continue;
        seen.add(k);
        next.push(after);
      }
    frontier = next;
  }
  return { states: seen.size, transitions };
}

const SEEDS = (["stable", "latest"] as const).flatMap((channel) =>
  [false, true].flatMap((automatic) =>
    [[], [A]].map((unresolved) => ({ channel, automatic, unresolved })),
  ),
);

/**
 * Runs `labels`, each the label of a move, from `from`, a node or a profile the app starts on, and
 * returns `from`'s node and every node after it.
 */
function replay(from: Saved | Node, labels: string[]): Node[] {
  const nodes = ["state" in from ? from : seed(from)];
  for (const label of labels) {
    const node = nodes.at(-1) as Node;
    const move = moves(node).find(([each]) => each === label);
    if (!move)
      throw new Error(
        `no move "${label}" after ${trace(node).join(" → ")}; there are: ${moves(
          node,
        )
          .map(([each]) => each)
          .join(", ")}`,
      );
    nodes.push(move[1]());
  }
  return nodes;
}

const last = (nodes: Node[]) => nodes.at(-1) as Node;

// The walk starts from each start, and from each start with a release already found, so its
// depth goes further: a Try again after a failed download is 5 events after a found release. The
// starts are split in three, so each walk stays well within a test's time.
const FOUND = [
  "record read",
  "folder cleaned",
  `release list: ${A}`,
  `signed list of ${A}: sum 1`,
];
const found = (saved: Saved, platform: Platform) =>
  last(replay(seed(saved, true, platform), FOUND));

const REACHED = [
  "Try again's check verified the failed version",
  "a check owed a failed download its retry",
  "a click sent before a check began, delivered during it",
  "a handover whose version could not be recorded",
  "a late click",
  "a late list",
  "a late release",
  "a late transfer",
  "a restart with an unresolved version",
  "a version whose install failed verified again",
  "an automatic install",
  "the check timer fired after an install failed",
  "the check timer fired after the clock was set back",
  "the profile could not be read",
  "the same version verified with another sum",
];

/** What the walk must reach on each platform: on macOS, every way preparing can end too. */
const REACHED_ON: Record<Platform, string[]> = {
  win32: REACHED,
  darwin: [
    ...REACHED,
    "a Mac download that could not be prepared",
    "a Mac handover after its preparing",
    "a Mac install called off at its last gate",
    "a late prepared",
    "a newer version found installed in the app's place",
  ].sort(),
};

test.each(
  (["win32", "darwin"] as const).flatMap((platform) => [
    {
      platform,
      from: "each start",
      depth: 8,
      // On macOS an install takes one event more, its preparing, so a failed install and the timer
      // after it lie beyond this depth; the walks from a found release reach them.
      beyond:
        platform === "darwin"
          ? ["the check timer fired after an install failed"]
          : ([] as string[]),
      seeds: () => [
        ...SEEDS.map((saved) => seed(saved, true, platform)),
        seed(
          { channel: "stable", automatic: true, unresolved: [] },
          false,
          platform,
        ),
        // A Mac app that cannot replace its bundle is supported "location" or "permission".
        ...(platform === "darwin"
          ? [
              seed(
                { channel: "stable", automatic: true, unresolved: [] },
                "location",
                platform,
              ),
            ]
          : []),
      ],
    },
    {
      platform,
      from: "a release found, Automatic updates off",
      depth: 6,
      beyond: [] as string[],
      seeds: () =>
        SEEDS.filter((saved) => !saved.automatic).map((saved) =>
          found(saved, platform),
        ),
    },
    {
      platform,
      from: "a release found, Automatic updates on",
      depth: 6,
      beyond: [] as string[],
      seeds: () =>
        SEEDS.filter((saved) => saved.automatic).map((saved) =>
          found(saved, platform),
        ),
    },
  ]),
)(
  "the updater keeps its rules on $platform in every order of events from $from, up to $depth events",
  ({ platform, seeds, depth, beyond }) => {
    reached.clear();
    const { states, transitions } = explore(seeds(), depth);
    expect(states).toBeGreaterThan(3000);
    expect(transitions).toBeGreaterThan(states);
    expect([...reached].sort()).toEqual(
      REACHED_ON[platform].filter((each) => !beyond.includes(each)),
    );
  },
);

const OFF: Saved = { channel: "stable", automatic: false, unresolved: [] };
const ON: Saved = { channel: "stable", automatic: true, unresolved: [] };

/** The versions that the steps after the first node downloaded and handed over. */
function started(nodes: Node[]) {
  const after = nodes.slice(1);
  const versions = (type: Effect["type"]) =>
    after.flatMap((node) =>
      node.effects
        .filter((each) => each.type === type)
        .map(() => node.ghost.job?.version ?? node.ghost.file?.version),
    );
  return { downloads: versions("download"), installs: versions("handOver") };
}

const status = (nodes: Node[]) => view(last(nodes).state).status;

const checkFinds = (version: string) => [
  "check now",
  `release list: ${version}`,
  `signed list of ${version}: sum 1`,
];

// The orders below each broke an earlier version of the updater, or tell this design from a
// simpler one; the walk does not reach the longer ones.

test("a download that fails while a check started before it is under way is not downloaded again by that check, only by a later one", () => {
  const failed = replay(ON, [
    ...FOUND,
    "check now",
    `release list: ${A}`,
    "download: verify",
  ]);
  const earlier = replay(last(failed), [`signed list of ${A}: sum 1`]);
  expect(started(earlier).downloads).toEqual([]);
  const later = replay(last(earlier), checkFinds(A));
  expect(started(later).downloads).toEqual([A]);
});

test("Try again whose check cannot read the release list is spent: a later check downloads nothing", () => {
  const failed = replay(OFF, [
    ...FOUND,
    `Update now on ${A}`,
    "download: download",
  ]);
  const nodes = replay(last(failed), [
    `Try again on ${A}`,
    "release list: unknown",
    ...checkFinds(A),
  ]);
  expect(started(nodes).downloads).toEqual([]);
  expect(status(nodes)).toMatchObject({ state: "failed", reason: "download" });
});

test("after an offer is withdrawn and offered again, its old download's end and its old click change nothing", () => {
  const reoffered = replay(OFF, [
    ...FOUND,
    `Update now on ${A}`,
    "check now",
    "release list: none",
    ...checkFinds(A),
  ]);
  const nodes = replay(last(reoffered), [
    "download: ready",
    `late Update now on ${A}`,
  ]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [] });
  expect(status(nodes)).toMatchObject({ state: "available", version: A });
});

test("Restart now whose install fails needs Try again: files attached, checks, Automatic off and on, a withdrawal and a restart install nothing, and Try again installs once", () => {
  const failed = replay(ON, [
    ...FOUND,
    "download: ready",
    `Restart now on ${A}`,
    "installer did not start",
  ]);
  const nodes = replay(last(failed), [
    "files attached",
    ...checkFinds(A),
    "Automatic off",
    "Automatic on",
    "check now",
    "release list: none",
    "restart",
    "record read",
    "folder cleaned",
    `release list: ${A}`,
    `signed list of ${A}: sum 1`,
  ]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [] });
  expect(status(nodes)).toMatchObject({
    state: "failed",
    reason: "unfinished",
  });
  const again = replay(last(nodes), [
    `Try again on ${A}`,
    `release list: ${A}`,
    `signed list of ${A}: sum 1`,
    "download: ready",
  ]);
  expect(started(again)).toEqual({ downloads: [A], installs: [A] });
});

test("Automatic updates turned on after a download that did not match wait for a new check", () => {
  const failed = replay(OFF, [
    ...FOUND,
    `Update now on ${A}`,
    "download: verify",
  ]);
  expect(started(replay(last(failed), ["Automatic on"])).downloads).toEqual([]);
});

test("Try again whose check the member's switch of channel replaced installs nothing, though the new channel offers the same version", () => {
  const failed = replay(OFF, [
    ...FOUND,
    `Update now on ${A}`,
    "download: download",
  ]);
  const nodes = replay(last(failed), [
    `Try again on ${A}`,
    "switch to latest",
    `release list: ${A}`,
    `signed list of ${A}: sum 1`,
  ]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [] });
  expect(status(nodes)).toMatchObject({ state: "available", version: A });
});

// What the profile keeps: each version whose install failed, until the app runs as it.
const LATEST_ON: Saved = { channel: "latest", automatic: true, unresolved: [] };
const installsB = [
  "record read",
  "folder cleaned",
  `release list: ${B}`,
  `signed list of ${B}: sum 1`,
  "download: ready",
  "member leaves",
  "30-second look",
];

test.each([
  {
    after: "the channel goes to Stable and back",
    first: [],
    events: [
      "switch to stable",
      `release list: ${A}`,
      `signed list of ${A}: sum 1`,
      "switch to latest",
      `release list: ${B}`,
      `signed list of ${B}: sum 1`,
    ],
  },
  {
    after: "Stable's version failed too",
    first: [],
    events: [
      "switch to stable",
      `release list: ${A}`,
      `signed list of ${A}: sum 1`,
      "download: ready",
      "30-second look",
      "installer did not start",
      "switch to latest",
      `release list: ${B}`,
      `signed list of ${B}: sum 1`,
    ],
  },
  {
    after: "its Try again's download did not match",
    first: [
      `Try again on ${B}`,
      `release list: ${B}`,
      `signed list of ${B}: sum 1`,
      "download: verify",
    ],
    events: checkFinds(B),
  },
  {
    after: "two restarts that could not check",
    first: [],
    events: [
      "restart",
      "record read",
      "folder cleaned",
      "release list: unknown",
      "restart",
      "record read",
      "folder cleaned",
      "release list: unknown",
      ...checkFinds(B),
    ],
  },
])(
  "a version whose install failed is not installed by itself again after $after",
  ({ first, events }) => {
    const failed = replay(LATEST_ON, [
      ...installsB,
      "installer did not start",
      ...first,
    ]);
    const nodes = replay(last(failed), events);
    const { downloads, installs } = started(nodes);
    expect([...downloads, ...installs]).not.toContain(B);
    expect(last(nodes).saved.unresolved).toContain(B);
  },
);

test("an install that started and did not end with the app running as its version shows as failed once a check verifies it, after restarts that could not check", () => {
  const handed = replay(LATEST_ON, [...installsB, "installer started"]);
  const nodes = replay(last(handed), [
    "restart",
    "record read",
    "folder cleaned",
    "release list: unknown",
    "restart",
    "record read",
    "folder cleaned",
    "release list: unknown",
    ...checkFinds(B),
  ]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [] });
  expect(status(nodes)).toMatchObject({
    state: "failed",
    version: B,
    reason: "unfinished",
  });
});

test("a failed install blocks only its own version: a newer one installs by itself", () => {
  const failed = replay(ON, [
    ...FOUND,
    "download: ready",
    "member leaves",
    "30-second look",
    "installer did not start",
  ]);
  const nodes = replay(last(failed), [...checkFinds(B), "download: ready"]);
  expect(started(nodes)).toEqual({ downloads: [B], installs: [B] });
});

test("a late Restart now, after Automatic updates were turned off made it Update now, does nothing", () => {
  const ready = replay(ON, [...FOUND, "download: ready"]);
  const nodes = replay(last(ready), [
    "Automatic off",
    `late Restart now on ${A}`,
  ]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [] });
  expect(status(nodes)).toMatchObject({ state: "available", version: A });
});

test("a handover whose version could not be written says so, and holds nothing back after a restart", () => {
  const handed = replay(ON, [
    ...FOUND,
    "download: ready",
    "member leaves",
    "30-second look",
    "record not written",
  ]);
  expect(status(handed)).toMatchObject({ reason: "unrecorded" });
  expect(last(handed).saved.unresolved).toEqual([]);
  const nodes = replay(last(handed), ["restart", ...FOUND, "download: ready"]);
  expect(started(nodes)).toEqual({ downloads: [A], installs: [A] });
});

test("while the profile cannot be read, the updater only reads it again: no check, no save, no cleaning", () => {
  const unread: Saved = { channel: "stable", automatic: true, unresolved: [A] };
  const nodes = replay(unread, [
    "record unreadable",
    "check now",
    "record unreadable",
    "Automatic on",
    "30-second look",
    "record read",
  ]);
  const before = nodes.slice(0, -1).flatMap((node) => node.effects);
  expect(new Set(before.map((each) => each.type))).toEqual(new Set(["load"]));
  expect(last(nodes).effects.map((each) => each.type)).toEqual(["cleanUp"]);
});

// Fast at every size: what a step copies or reads does not grow with the versions recorded.
test("an event that does not change the record does not read it", () => {
  let reads = 0;
  const unresolved = new Proxy(["2027.1.2", "2027.2.1", "2027.3.1"], {
    get(target, key) {
      reads++;
      return Reflect.get(target, key);
    },
  });
  const running: State = {
    ...initial(RUNNING, true, "win32"),
    run: "running",
    unresolved,
  };
  step(running, { type: "filesHeld", held: true }, { now: 0, idle: 0 });
  expect(reads).toBe(0);
});

// After a failure, a version the app ever decided to install waits for the member, whatever
// failed; one it never handed over is downloaded again by Automatic updates at the next check.
test.each([
  {
    case: "a recorded version whose Try again's download failed",
    start: { channel: "stable", automatic: true, unresolved: [A] },
    events: [
      ...FOUND,
      `Try again on ${A}`,
      `release list: ${A}`,
      `signed list of ${A}: sum 1`,
      "download: download",
    ],
    retried: false,
  },
  {
    case: "a recorded version whose Try again could not be recorded",
    start: { channel: "stable", automatic: true, unresolved: [A] },
    events: [
      ...FOUND,
      `Try again on ${A}`,
      `release list: ${A}`,
      `signed list of ${A}: sum 1`,
      "download: ready",
      "record not written",
    ],
    retried: false,
  },
  {
    case: "a version never handed over whose download failed",
    start: { channel: "stable", automatic: true, unresolved: [] },
    events: [...FOUND, "download: download"],
    retried: true,
  },
] satisfies {
  case: string;
  start: Saved;
  events: string[];
  retried: boolean;
}[])(
  "after $case, the next check downloads it by itself: $retried",
  ({ start, events, retried }) => {
    const failed = replay(start, events);
    const nodes = replay(last(failed), checkFinds(A));
    expect(started(nodes).downloads).toEqual(retried ? [A] : []);
  },
);

// Fast at every size: a download waiting for the member to be away is looked at every half minute
// and on each change of attached files, and none of that reads the recorded versions.
test("a waiting download's looks and file changes do not read the record", () => {
  let reads = 0;
  const unresolved = new Proxy(["2027.2.1", "2027.3.1", "2027.4.1"], {
    get(target, key) {
      reads++;
      return Reflect.get(target, key);
    },
  });
  const waiting: State = {
    ...initial(RUNNING, true, "win32"),
    run: "running",
    automatic: true,
    unresolved,
    offer: {
      id: 1,
      version: A,
      sum: "s",
      url: "u",
      held: false,
      phase: { kind: "ready", id: 2, job: 3 },
    },
    next: 4,
  };
  const at = { now: 0, idle: 0 };
  const looked = step(waiting, { type: "poll" }, at).state;
  const held = step(waiting, { type: "filesHeld", held: true }, at).state;
  // What the shell asks after each step: the timers and the window.
  polls(looked);
  polls(held);
  checkDue(held);
  view(held);
  expect(reads).toBe(0);
});
