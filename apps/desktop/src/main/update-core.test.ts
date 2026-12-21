// The updater's rules (docs/releasing.md#what-the-updates-promise), checked on every order of events
// up to a fixed length. A walk starts from each seed and applies every event the world can send
// next: the member's clicks and choices, the clock, the window's files, a restart, and the results
// of the requests, downloads and hand-overs the updater started, an earlier one's included. Beside
// the updater's state it keeps its own record of what has been observed (which version and sum the
// live check verified, what the member clicked, which version was handed over), and it checks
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
  polls,
  type Saved,
  type State,
  step,
  type Verified,
  view,
} from "./update-core.ts";

const RUNNING = "2027.1.1";
const A = "2027.1.2";
const B = "2027.2.1";
const AWAY = 600;
const MONTH = 30 * 24 * 60 * 60 * 1000;

/** The verified files as one identity, as the walk tells offers apart. */
const sumOf = (files: Verified[]) => files.map((each) => each.sum).join(" ");

/** An operation the updater started whose result has not come. */
type Pending =
  | { kind: "release"; g: number }
  | { kind: "list"; g: number; version: string }
  | { kind: "transfer"; job: number }
  /**
   * `before` is what the profile held before the handover wrote it; `added` the version it added;
   * `restarting` once the built-in updater was asked to restart, whose only answer is a refusal.
   */
  | {
      kind: "handedOver";
      job: number;
      before: Saved;
      added: string | null;
      restarting?: boolean;
    }
  | { kind: "cleanedUp" }
  | { kind: "load" }
  /** The built-in updater's report that it installed `version`, which can come at any time after. */
  | { kind: "installed"; version: string };

/** What the walk has observed, from events and effects only. */
type Ghost = {
  supported: boolean;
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
  /**
   * The member's Restart to update, for the install of the download `job` left; `confirmed` when
   * it answered the question asked while files were held.
   */
  grant: {
    version: string;
    sum: string;
    job: number;
    confirmed: boolean;
  } | null;
  /** Restart to update clicked while files were held, for this download: the window asks. */
  asking: { version: string; sum: string; job: number } | null;
  /** Try again, given for this version and sum, and the check it started. */
  retry: { version: string; sum: string; g: number | null } | null;
  /** The one download Try again's check allows; `job` once a download carries it. */
  fetch: { version: string; sum: string; job: number | null } | null;
  /** The download under way, and the last percentage it reported. */
  job: {
    id: number;
    version: string;
    sum: string;
    percent: number | null;
  } | null;
  /** The checked files a download left. */
  file: {
    job: number;
    version: string;
    sum: string;
    /** Ready because the built-in updater installed it, with no download behind it. */
    installed?: boolean;
  } | null;
  /** The last failed download, and the newest check generation issued when it failed. */
  failure: { version: string; sum: string; after: number } | null;
  /**
   * The job handed to the built-in updater, until its result; `done` once the app restarts for it,
   * until the built-in updater refuses.
   */
  handing: number | null;
  done: boolean;
  /** How the handover under way began: the member's click, and the version it recorded. */
  handed: Handed | null;
  /** A hand-over the built-in updater just got ready, until the app restarts or holds it back. */
  takeover: Handed | null;
  /** The version the built-in updater reported installed in this run. */
  installed: string | null;
  /** The versions this profile handed over and has not seen running. */
  blocked: string[];
  maxG: number;
};

/**
 * What started a handover: the member's plain Restart to update, their Restart on the question,
 * which accepts losing attached files, or Automatic updates; and the version it recorded.
 */
type Handed = {
  by: "click" | "confirmation" | "away";
  added: string | null;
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
  status.state === "ready"
    ? "Restart to update"
    : status.state === "asking"
      ? "Restart"
      : "Try again";

/** The versions a profile holds back for a start as RUNNING: the newer ones it records. */
const pendingOn = (saved: Saved) =>
  saved.unresolved.filter((each) => isNewer(each, RUNNING));

function seed(saved: Saved, supported = true): Node {
  const state = initial(RUNNING, supported ? null : "copy");
  const ghost: Ghost = {
    supported,
    loaded: false,
    started: false,
    channel: "stable",
    automatic: false,
    filesHeld: false,
    live: null,
    verified: null,
    superseded: null,
    grant: null,
    asking: null,
    retry: null,
    fetch: null,
    job: null,
    file: null,
    failure: null,
    handing: null,
    handed: null,
    takeover: null,
    installed: null,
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
    label: `start: ${saved.channel}, Automatic ${saved.automatic ? "on" : "off"}${saved.unresolved.length ? `, ${saved.unresolved} unresolved` : ""}${supported ? "" : ", not supported"}`,
  };
  return apply(start, "app starts", { type: "started" });
}

/** A copy of the record whose parts the next step may change. */
const copy = (g: Ghost): Ghost => ({
  ...g,
  live: g.live && { ...g.live },
  grant: g.grant && { ...g.grant },
  asking: g.asking && { ...g.asking },
  retry: g.retry && { ...g.retry },
  fetch: g.fetch && { ...g.fetch },
  job: g.job && { ...g.job },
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
    broken("I9 a result for a dropped or finished operation changed something");
  const observer = observers[event.type] as
    | ((g: Ghost, e: Event, before: Node) => void)
    | undefined;
  if (!stale) observer?.(next.ghost, event, node);
  for (const effect of effects) perform(next, effect, broken);
  readyInstalled(next);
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
    case "progress":
      return ghost.job?.id !== event.job;
    case "handedOver":
      return ghost.handing !== event.job;
    default:
      return false;
  }
}

const same = (a: State, b: State) => JSON.stringify(a) === JSON.stringify(b);

type Of<U, T> = Extract<U, { type: T }>;

function withdraw(g: Ghost): void {
  g.verified = null;
  g.grant = null;
  g.asking = null;
  g.fetch = null;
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
    if (!held) g.asking = null;
  },
  release(g, { result }) {
    if (
      result !== "unknown" &&
      result !== null &&
      isNewer(result.version, RUNNING)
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
    const sum = sumOf(result.files);
    if (g.verified?.version === version && g.verified.sum !== sum)
      reached.add("the same version verified with another sum");
    if (g.blocked.includes(version))
      reached.add("a version whose install failed verified again");
    if (g.verified?.version !== version || g.verified.sum !== sum) {
      g.grant = null;
      g.fetch = null;
    }
    g.verified = { version, sum, by: generation };
    if (g.superseded === version) g.superseded = null;
    if (
      retry?.g === generation &&
      retry.version === version &&
      retry.sum === sum
    ) {
      g.fetch = { version, sum, job: null };
      reached.add("Try again's check verified the failed version");
    }
  },
  progress(g, { percent }) {
    if (g.job) g.job.percent = percent;
    reached.add("a download's progress");
  },
  transfer(g, { result }) {
    const job = g.job;
    if (!job) return;
    g.job = null;
    if (g.fetch?.job === job.id) g.fetch = null;
    if (result === "ready") {
      g.file = { version: job.version, sum: job.sum, job: job.id };
      if (g.failure?.version === job.version) g.failure = null;
    } else g.failure = { version: job.version, sum: job.sum, after: g.maxG };
  },
  handedOver(g, { result }) {
    g.handing = null;
    g.done = false;
    if (result === "started") g.takeover = g.handed;
  },
  // The window takes a click on the action it shows: Restart to update on the download it shows
  // ready, also while a check runs, and Try again only while no check is under way.
  click(g, { version, action }, before) {
    const shown = offered(before);
    if (shown?.version !== version || shown.action !== action) return;
    if (!g.verified) return;
    const { sum } = g.verified;
    if (shown.label === "Try again") g.retry = { version, sum, g: null };
    else if (!g.file) return;
    else if (shown.label === "Restart to update" && g.filesHeld)
      g.asking = { version, sum, job: g.file.job };
    else {
      const { asking } = g;
      const confirmed =
        shown.label === "Restart" &&
        asking?.version === version &&
        asking.sum === sum &&
        asking.job === g.file.job;
      g.grant = { version, sum, job: g.file.job, confirmed };
      g.asking = null;
      if (confirmed) reached.add("a restart confirmed while files were held");
      if (g.live) reached.add("Restart to update while a check runs");
    }
  },
  // What a ready offer rested on changed: an offer of the version installed before or now is
  // worked out again, its download or readiness included (the effects show which).
  installed(g, { version }) {
    if (!isNewer(version, RUNNING) || g.installed === version) return;
    const before = g.installed;
    g.installed = version;
    if (g.file?.version === before || g.file?.version === version)
      reached.add(
        "a version installed late while its offer or another's waited",
      );
  },
  cancel(g, { version, action }, before) {
    const shown = offered(before);
    if (shown?.label !== "Restart") return;
    if (shown.version !== version || shown.action !== action) return;
    g.asking = null;
    reached.add("a question cancelled");
  },
};

type Broke = (rule: string) => never;

/**
 * A version the built-in updater installed restarts without a hand-over, on the member's consent
 * to that offer, or by itself as an automatic install may: what started it, or null when the
 * restart is not of such a version.
 */
function installedRestart(
  next: Node,
  job: number,
  broken: Broke,
): Handed | null {
  const g = next.ghost;
  const file = g.file;
  if (file?.job !== job || file.version !== g.installed) return null;
  const { version, sum } = file;
  named(g, "restart", version, sum, broken);
  const clicked = consented(g, version, sum, job);
  if (clicked) confirmedIfFilesHeld(g, version, broken);
  else installsAlone(g, version, next.away, broken);
  const by = !clicked ? "away" : g.grant?.confirmed ? "confirmation" : "click";
  g.grant = null;
  g.live = null;
  g.retry = null;
  reached.add("a restart into an installed version with no hand-over");
  return { by, added: null };
}

/**
 * A version the built-in updater installed needs no download: an offer of it waits ready under a
 * job no download has, which the record takes from the window's action as its checked file.
 */
function readyInstalled(next: Node): void {
  const g = next.ghost;
  const phase = next.state.offer?.phase;
  const v = g.verified;
  if (g.file || g.job || !v || v.version !== g.installed) return;
  if (phase?.kind !== "ready" && phase?.kind !== "asking") return;
  g.file = { version: v.version, sum: v.sum, job: phase.job, installed: true };
  reached.add("an installed version ready with no download");
}

/** Checks that `version` and `sum` are what the live check verified, and newer than the app. */
function named(
  g: Ghost,
  what: string,
  version: string,
  sum: string,
  broken: Broke,
) {
  if (!isNewer(version, RUNNING))
    broken(`I2 ${what} of ${version}, not newer than ${RUNNING}`);
  if (g.superseded === version)
    broken(`I2 ${what} of ${version} after a check found a newer one`);
  if (g.verified?.version !== version || g.verified.sum !== sum)
    broken(`I1 ${what} of ${version} that the live check has not verified`);
}

/** An install without the member's click needs Automatic updates, the member away and no files. */
function installsAlone(
  g: Ghost,
  version: string,
  away: boolean,
  broken: Broke,
): void {
  if (!g.automatic)
    broken(
      `I4 ${version} installed without Restart to update while Automatic updates were off`,
    );
  if (g.blocked.includes(version) && version !== g.installed)
    broken(`I6 ${version} installed again by itself after its install failed`);
  if (!away)
    broken(
      `I4 ${version} installed by itself while the member was at the computer`,
    );
  if (g.filesHeld)
    broken(`I4 ${version} installed by itself while unsent files were held`);
  reached.add("an automatic install");
}

/** Whether the app may close for an update the built-in updater got ready, as what started it allows. */
function mayClose(g: Ghost, takeover: Handed, away: boolean): boolean {
  if (takeover.by === "confirmation") return true;
  if (g.filesHeld) return false;
  return takeover.by === "click" || (g.automatic && away);
}

/** A click's restart that drops attached files answered the question asked for that offer. */
function confirmedIfFilesHeld(g: Ghost, version: string, broken: Broke) {
  if (g.filesHeld && !g.grant?.confirmed)
    broken(
      `I4 a click restarted for ${version} and dropped attached files without a confirmation of that offer`,
    );
}

/** Whether the member's Restart to update covers this install, which uses it up. */
function consented(g: Ghost, version: string, sum: string, job: number) {
  const grant = g.grant;
  return grant?.version === version && grant.sum === sum && grant.job === job;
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
      broken("I6 a save dropped an unresolved version");
  },
  load(next) {
    next.pending.push({ kind: "load" });
  },
  cleanUp(next) {
    next.pending.push({ kind: "cleanedUp" });
  },
  fetchRelease(next, { g: generation, channel }, broken) {
    const g = next.ghost;
    if (channel !== g.channel)
      broken(`I1 a check of ${channel}, not the member's ${g.channel}`);
    if (g.live) broken("I9 a second check while one was under way");
    g.live = { g: generation, candidate: null };
    g.maxG = generation;
    if (g.retry && g.retry.g === null) g.retry.g = generation;
    push(next, { kind: "release", g: generation });
  },
  fetchList(next, { g: generation, channel }, broken) {
    if (channel !== next.ghost.channel)
      broken(
        `I1 a signed list read for ${channel}, not the member's ${next.ghost.channel}`,
      );
    const version = next.ghost.live?.candidate ?? "";
    push(next, { kind: "list", g: generation, version });
  },
  download(next, { job, version, files }, broken) {
    const g = next.ghost;
    const sum = sumOf(files);
    named(g, "download", version, sum, broken);
    const fetch = g.fetch;
    if (fetch?.job === null && fetch.version === version && fetch.sum === sum)
      fetch.job = job;
    else {
      if (g.blocked.includes(version))
        broken(`I6 a download of ${version} by itself, whose install failed`);
      const f = g.failure;
      const fresh = (g.verified?.by ?? 0) > (f?.after ?? 0);
      if (f?.version === version && f.sum === sum && !fresh)
        broken(
          `I6 ${version} downloaded again without a check started after its download failed`,
        );
      if (
        (g.job?.version === version && g.job.sum === sum) ||
        (g.file?.version === version && g.file.sum === sum)
      )
        broken(`I3 ${version} downloaded twice`);
    }
    g.job = { id: job, version, sum, percent: null };
    push(next, { kind: "transfer", job });
  },
  discard(next, { job }) {
    const g = next.ghost;
    if (g.job?.id === job) g.job = null;
    if (g.file?.job === job) g.file = null;
    if (g.grant?.job === job) g.grant = null;
    if (g.fetch?.job === job) g.fetch = null;
    if (g.asking?.job === job) g.asking = null;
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
    if (version === g.installed)
      broken(
        `I4 ${version} handed over again, though the built-in updater installed it`,
      );
    if (file.installed)
      broken(
        `I1 a handover of ${version}, which no download is behind, as its installed version changed`,
      );
    const clicked = consented(g, version, sum, job);
    if (clicked) confirmedIfFilesHeld(g, version, broken);
    const by = !clicked
      ? "away"
      : g.grant?.confirmed
        ? "confirmation"
        : "click";
    if (clicked) g.grant = null;
    else installsAlone(g, version, next.away, broken);
    if (!saved.unresolved.includes(version))
      broken("I6 a handover that does not record its version first");
    if (g.blocked.some((each) => !saved.unresolved.includes(each)))
      broken("I6 a handover's record dropped an unresolved version");
    const added = g.blocked.includes(version) ? null : version;
    next.pending.push({ kind: "handedOver", job, before: next.saved, added });
    push(next, { kind: "installed", version });
    g.handed = { by, added };
    next.saved = saved;
    g.blocked = [...new Set([...g.blocked, version])];
    g.handing = job;
    g.live = null;
    g.retry = null;
  },
  restart(next, { job }, broken) {
    const g = next.ghost;
    const takeover = g.takeover ?? installedRestart(next, job, broken);
    if (!takeover)
      return broken(
        "I8 the app restarted for no update the built-in updater got ready",
      );
    if (g.filesHeld && takeover.by !== "confirmation")
      broken(
        "I4 the app restarted while attached files were held, without a confirmation of that offer",
      );
    if (takeover.by === "away" && !(g.automatic && next.away))
      broken(
        "I4 an automatic update restarted the app after the member came back or turned Automatic updates off",
      );
    g.takeover = null;
    g.done = true;
    g.handing = job;
    next.pending.push({
      kind: "handedOver",
      job,
      before: next.saved,
      added: null,
      restarting: true,
    });
  },
};

function perform(next: Node, effect: Effect, broken: Broke): void {
  const g = next.ghost;
  if (!g.supported && effect.type !== "save")
    broken(`I11 an app that does not update itself ran ${effect.type}`);
  if (!g.loaded && effect.type !== "load")
    broken(`I7 ${effect.type} before the profile was read`);
  if (g.handing !== null || g.done)
    broken(`I8 ${effect.type} while the installer was handed over`);
  if (effect.type === "download" && effect.version === g.installed)
    broken(
      `I3 ${effect.version} downloaded, though the built-in updater installed it`,
    );
  if (g.takeover && effect.type !== "restart")
    broken(`I8 ${effect.type} while the built-in updater was ready to restart`);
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

/** What the step must have started, given what was observed. */
function promises(
  before: Node,
  next: Node,
  event: Event,
  effects: Effect[],
  broken: Broke,
): void {
  const g = next.ghost;
  heldBack(next, broken);
  clicksActed(event, g, broken);
  if (event.type === "poll" && waitingWhileAway(next))
    broken(
      "I4 a checked download waited past the half-minute look although the member was away",
    );
  const idle = g.started && g.supported && g.handing === null && !g.done;
  if (idle && !g.live && checkDue(next.state) === null)
    broken("I9 no check under way and no check timer");
  readsAgain(next, broken);
  const fired = event.type === "due" && isDue(before);
  if (fired && !effects.some((each) => each.type === "fetchRelease"))
    broken("I9 the check timer fired and no check started");
  if (fired) noteFired(before);
  if (event.type === "list" && !isStale(before, event))
    downloads(before, next, event.g, broken);
  sameDownloadKept(before, effects, broken);
  if (event.type === "poll") pollReads(before, effects, broken);
}

/**
 * An update the built-in updater got ready that did not restart the app: only because the files
 * held or the member's return no longer allow it. The click's restart then asks, as the click would
 * have with these files, and the version stays recorded, as the built-in updater may have installed
 * it.
 */
function heldBack(next: Node, broken: Broke): void {
  const g = next.ghost;
  const takeover = g.takeover;
  if (!takeover) return;
  if (mayClose(g, takeover, next.away))
    broken(
      "I4 the update was ready and the app could close, and it stayed open",
    );
  reached.add(
    takeover.by === "click"
      ? "a click's restart held back as files came"
      : "an automatic restart held back",
  );
  const file = g.file;
  if (takeover.by === "click" && file)
    g.asking = { version: file.version, sum: file.sum, job: file.job };
  g.takeover = null;
}

/** While the profile could not be read, the half-minute look reads it again. */
function pollReads(before: Node, effects: Effect[], broken: Broke): void {
  const { status } = view(before.state);
  if (status.state !== "failed" || status.reason !== "unread") return;
  if (!effects.some((each) => each.type === "load"))
    broken("I7 the half-minute look did not read the profile again");
}

/**
 * A download of the version and sum of the download under way or ready before the step: that one
 * goes on, and is never thrown away to start the same again.
 */
function sameDownloadKept(
  before: Node,
  effects: Effect[],
  broken: Broke,
): void {
  const g = before.ghost;
  for (const effect of effects) {
    if (effect.type !== "download") continue;
    const same = (each: { version: string; sum: string } | null) =>
      each?.version === effect.version && each.sum === sumOf(effect.files);
    if (same(g.job) || same(g.file))
      broken(
        `I3 ${effect.version} under way or ready was thrown away and downloaded again`,
      );
  }
}

/** A Restart to update or Try again the window took that no install, check or download took up. */
function clicksActed(event: Event, g: Ghost, broken: Broke): void {
  if (event.type === "click" && g.grant !== null)
    broken("I5 an accepted Restart to update did not install");
  if (event.type === "click" && g.retry?.g === null)
    broken("I5 an accepted Try again did not check");
  if (event.type === "list" && g.fetch?.job === null)
    broken("I5 Try again's check verified the version and did not download it");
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
    broken("I7 the profile could not be read, and nothing reads it again");
}

/**
 * A check that just verified a version never handed over owes it a download, under way or done,
 * whatever Automatic updates say, unless its download failed after that check started.
 */
function downloads(
  before: Node,
  next: Node,
  generation: number,
  broken: Broke,
): void {
  const g = next.ghost;
  const v = g.verified;
  if (v?.by !== generation || g.blocked.includes(v.version)) return;
  if (g.handing !== null || g.done) return;
  const f = g.failure;
  const failed = f?.version === v.version && f.sum === v.sum;
  if (failed && generation <= f.after) return;
  if (failed && !before.ghost.job)
    reached.add("a check owed a failed download its retry");
  const got = (each: { version: string; sum: string } | null) =>
    each?.version === v.version && each.sum === v.sum;
  if (!got(g.job) && !got(g.file))
    broken(
      `I3 a check verified ${v.version}, which was never handed over, and nothing downloads it`,
    );
}

function waitingWhileAway({ ghost: g, away }: Node): boolean {
  const file = g.file;
  return (
    file !== null &&
    away &&
    g.handing === null &&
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
  downloadShown(g, status, handing, broken);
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

/** The window asks whether to restart exactly while the member's click with files held left it to. */
function askShown(
  g: Ghost,
  status: UpdateStatus,
  handing: boolean,
  broken: Broke,
): boolean {
  const asking = !handing && g.asking !== null;
  if ((status.state === "asking") !== asking)
    broken(
      `I10 the window ${asking ? "does not ask" : "asks"} whether to restart while files are held`,
    );
  return asking;
}

/** Whether the checked download may install without a click: not recorded, or installed already. */
const mayInstallAlone = ({ file, blocked, installed }: Ghost) =>
  file !== null &&
  (!blocked.includes(file.version) || file.version === installed);

/** The window shows a download exactly while one is under way, with its last percentage, then ready. */
function downloadShown(
  g: Ghost,
  status: UpdateStatus,
  handing: boolean,
  broken: Broke,
): void {
  const downloading = !handing && g.job !== null;
  if ((status.state === "downloading") !== downloading)
    broken(
      `I10 the window shows ${status.state} while ${downloading ? "" : "not "}downloading`,
    );
  if (status.state === "downloading" && status.percent !== g.job?.percent)
    broken(
      `I10 the window shows ${status.percent}% of a download that reported ${g.job?.percent}%`,
    );
  const asking = askShown(g, status, handing, broken);
  const ready = !handing && !downloading && !asking && g.file !== null;
  if ((status.state === "ready") !== ready)
    broken(
      `I10 the window shows ${status.state} while a checked download is ${ready ? "" : "not "}ready`,
    );
  const alone = g.automatic && mayInstallAlone(g);
  if (status.state === "ready" && status.installsWhenAway !== alone)
    broken(
      `I10 the window says a ready update ${alone ? "waits for a click" : "installs when the member is away"}, which it does not`,
    );
}

/** Keeps the last two actions the window showed, each by its id and its button. */
function remember(next: Node): void {
  const shown = offered(next);
  if (!shown) return;
  const last = next.shown[0];
  if (last?.action !== shown.action || last.label !== shown.label)
    next.shown = [shown, ...next.shown].slice(0, 2);
}

/**
 * The action the window shows on the update: Restart to update on a ready one and the question's
 * Restart, also while a check runs, and otherwise none while it checks.
 */
function offered({ state }: Node): Shown | null {
  const { checking, status } = view(state);
  if (
    !("action" in status) ||
    (checking && status.state !== "ready" && status.state !== "asking")
  )
    return null;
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
    if (shown.label === "Restart")
      add(`Cancel on ${version}`, { type: "cancel", version, action });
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
    if (late.label === "Restart")
      out.push([
        `late Cancel on ${version}`,
        () =>
          lateClick(node, `late Cancel on ${version}`, {
            type: "cancel",
            version,
            action,
          }),
      ]);
  }
  out.push(["restart", () => restart(node)]);
  // A handover's result naming another download than the one handed over.
  const handing = node.ghost.handing;
  if (handing !== null)
    for (const result of ["started", "failed", "verify", "unrecorded"] as const)
      add(`hand-over of another download: ${result}`, {
        type: "handedOver",
        job: handing + 1,
        result,
      });
  for (const pending of node.pending) completions(node, pending, out);
  return out;
}

/** A download under way, the latest or an earlier one, reports half its bytes, which ends nothing. */
function progressed(node: Node, pending: Pending, out: Move[]): void {
  if (pending.kind !== "transfer") return;
  const kind = node.pending.filter((each) => each.kind === "transfer");
  const latest = kind.at(-1) === pending;
  const label = `download at 50%${latest ? "" : " (earlier)"}`;
  out.push([
    label,
    () =>
      apply(node, label, { type: "progress", job: pending.job, percent: 50 }),
  ]);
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
    case "installed":
      return [
        [
          `built-in updater installed ${pending.version}`,
          { type: "installed", version: pending.version },
        ],
      ];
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
              : {
                  files: [
                    {
                      name: pending.version,
                      sum: `${pending.version} ${r}`,
                      url: pending.version,
                      size: 100,
                    },
                  ],
                },
        },
      ]);
    case "transfer":
      return (["ready", "download", "verify"] as const).map((r) => [
        `download: ${r}`,
        { type: "transfer", job: pending.job, result: r },
      ]);
    case "handedOver":
      // A restart that happens ends the app; one refused, at once or later, or that does not
      // happen in time ends as a failure.
      if (pending.restarting)
        return [
          [
            "restart refused or not happening",
            { type: "handedOver", job: pending.job, result: "failed" },
          ],
        ];
      return [
        [
          "built-in updater ready",
          { type: "handedOver", job: pending.job, result: "started" },
        ],
        [
          "built-in updater failed",
          { type: "handedOver", job: pending.job, result: "failed" },
        ],
        [
          "files no longer match",
          { type: "handedOver", job: pending.job, result: "verify" },
        ],
        [
          "app no longer writable",
          { type: "handedOver", job: pending.job, result: "notWritable" },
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
  for (const [label, event] of results(pending, node.saved)) {
    out.push([
      `${label}${suffix}`,
      () => apply(unwritten(from, pending, event), `${label}${suffix}`, event),
    ]);
  }
  progressed(node, pending, out);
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
      `I5 a click on an action the window no longer shows acted\n  after: ${trace(next).join(" → ")}`,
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
 * The app starts again on the same profile, as after a restart that did not open the new version: a new
 * updater on what was saved, whose earlier operations never answer.
 */
function restart(node: Node): Node {
  if (node.saved.unresolved.length > 0)
    reached.add("a restart with an unresolved version");
  const fresh = seed(node.saved, node.ghost.supported);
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
  // The deadline itself is in `due`.
  const plain = { ...state, deadline: null };
  const json = JSON.stringify([plain, due, ghost, pending, saved, away, shown]);
  // One pass finds the ids; the string is rebuilt from its slices with each id's rank.
  const found = [...json.matchAll(ID)];
  const ids = [...new Set(found.map((m) => Number(m[2])))];
  const rank = new Map(ids.sort((x, y) => x - y).map((id, i) => [id, i]));
  let out = "";
  let at = 0;
  for (const m of found) {
    const end = (m.index ?? 0) + m[0].length;
    out += json.slice(at, end - (m[2] ?? "").length) + rank.get(Number(m[2]));
    at = end;
  }
  return out + json.slice(at);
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
// depth goes further: a Try again after a failed download is 5 events after a found release.
const FOUND = [
  "record read",
  "folder cleaned",
  `release list: ${A}`,
  `signed list of ${A}: sum 1`,
];
const found = (saved: Saved) => last(replay(saved, FOUND));

const REACHED = [
  "Restart to update while a check runs",
  "a click's restart held back as files came",
  "a question cancelled",
  "a restart confirmed while files were held",
  "Try again's check verified the failed version",
  "a check owed a failed download its retry",
  "a click sent before a check began, delivered during it",
  "a download's progress",
  "a handover whose version could not be recorded",
  "a late click",
  "a late handedOver",
  "a late list",
  "a late progress",
  "a late release",
  "a late transfer",
  "a restart with an unresolved version",
  "a version whose install failed verified again",
  "an automatic install",
  "an automatic restart held back",
  "an installed version ready with no download",
  "a restart into an installed version with no hand-over",
  "a version installed late while its offer or another's waited",
  "the check timer fired after an install failed",
  "the check timer fired after the clock was set back",
  "the profile could not be read",
  "the same version verified with another sum",
];

const label = (saved: Saved) =>
  `${saved.channel}, Automatic updates ${saved.automatic ? "on" : "off"}${saved.unresolved.length ? ", a version recorded" : ""}`;

/** What all the walks below reached, which the test after them checks. */
const reachedByAll = new Set<string>();

// One walk per start, and one per start with a release already found, so each stays well within
// a test's time on a loaded machine.
/**
 * The starts below each `start`'s first event, split in `parts`: the walk from each part's nodes
 * goes one event less deep, so it covers the same orders as the walk from `start`, in parts that
 * each stay well within a test's time on a loaded machine.
 */
const split = (from: string, start: () => Node, depth: number, parts: number) =>
  Array.from({ length: parts }, (_, part) => ({
    from: `${from} (part ${part + 1} of ${parts})`,
    depth: depth - 1,
    seeds: () =>
      moves(start())
        .filter((_, i) => i % parts === part)
        .map(([, move]) => move()),
  }));

test.each([
  ...SEEDS.flatMap((saved) => split(label(saved), () => seed(saved), 8, 2)),
  {
    from: "a copy that does not update itself",
    depth: 8,
    seeds: () => [
      seed({ channel: "stable", automatic: true, unresolved: [] }, false),
    ],
  },
  ...SEEDS.flatMap((saved) =>
    split(`${label(saved)}, a release found`, () => found(saved), 6, 3),
  ),
])(
  "the updater keeps its rules in every order of events from $from, up to $depth more events",
  ({ seeds, depth }) => {
    reached.clear();
    const { states, transitions } = explore(seeds(), depth);
    expect(transitions).toBeGreaterThan(states);
    for (const each of reached) reachedByAll.add(each);
  },
);

// A narrower walk fails here rather than passing on less.
test("the walks reach every situation the rules turn on", () => {
  expect([...reachedByAll].sort()).toEqual([...REACHED].sort());
});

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

test.each([
  { automatic: "off", start: OFF },
  { automatic: "on", start: ON },
])(
  "with Automatic updates $automatic, a verified version downloads by itself and its end restarts nothing while the member is at the computer",
  ({ start }) => {
    const nodes = replay(start, [
      "record read",
      "folder cleaned",
      `release list: ${A}`,
      `signed list of ${A}: sum 1`,
      "download at 50%",
      "download: ready",
      "30-second look",
      "files attached",
      "files sent",
    ]);
    expect(started(nodes)).toEqual({ downloads: [A], installs: [] });
    expect(status(nodes)).toMatchObject({ state: "ready", version: A });
  },
);

test("a download that fails while a check started before it is under way is not downloaded again by that check, only by a later one", () => {
  const failed = replay(OFF, [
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

// A version recorded as tried waits for the member: the only way to download it again is Try
// again, whose consent is for its own check.
const TRIED: Saved = { channel: "stable", automatic: true, unresolved: [A] };

test("Try again whose check cannot read the release list is spent: a later check downloads nothing", () => {
  const nodes = replay(TRIED, [
    ...FOUND,
    `Try again on ${A}`,
    "release list: unknown",
    ...checkFinds(A),
  ]);
  expect(started(nodes).downloads).toEqual([]);
  expect(status(nodes)).toMatchObject({
    state: "failed",
    reason: "unfinished",
  });
});

test("after an offer is withdrawn and offered again, its old download's end and an old Restart to update change nothing", () => {
  const reoffered = replay(OFF, [
    ...FOUND,
    "download: ready",
    "check now",
    "release list: none",
    ...checkFinds(A),
  ]);
  const nodes = replay(last(reoffered), [`late Restart to update on ${A}`]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [] });
  expect(status(nodes)).toMatchObject({ state: "downloading", version: A });
  const withdrawn = replay(OFF, [
    ...FOUND,
    "check now",
    "release list: none",
    ...checkFinds(A),
    "download: ready (earlier)",
  ]);
  expect(status(withdrawn)).toMatchObject({ state: "downloading", version: A });
});

test("Restart to update whose install fails needs Try again: files attached, checks, Automatic off and on, a withdrawal and a restart install nothing, and Try again downloads once and waits for a click", () => {
  const failed = replay(ON, [
    ...FOUND,
    "download: ready",
    `Restart to update on ${A}`,
    "built-in updater failed",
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
    "member leaves",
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
    "30-second look",
  ]);
  expect(started(again)).toEqual({ downloads: [A], installs: [] });
  const restarted = replay(last(again), [`Restart to update on ${A}`]);
  expect(started(restarted).installs).toEqual([A]);
});

test("a download that did not match waits for a new check, whatever Automatic updates say", () => {
  const failed = replay(OFF, [...FOUND, "download: verify"]);
  expect(started(replay(last(failed), ["Automatic on"])).downloads).toEqual([]);
});

test("Try again whose check the member's switch of channel replaced downloads nothing, though the new channel offers the same version", () => {
  const nodes = replay(TRIED, [
    ...FOUND,
    `Try again on ${A}`,
    "switch to latest",
    `release list: ${A}`,
    `signed list of ${A}: sum 1`,
  ]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [] });
  expect(status(nodes)).toMatchObject({ state: "failed", version: A });
});

// The question belongs to the offer it was asked for: a newer release ends it, and its Restart, sent
// late, installs nothing; the new offer needs a click of its own, which asks again.
test("a question asked for one offer does not restart for the offer that replaced it", () => {
  const asked = replay(OFF, [
    ...FOUND,
    "files attached",
    "download: ready",
    `Restart to update on ${A}`,
  ]);
  expect(status(asked)).toMatchObject({ state: "asking", version: A });
  const nodes = replay(last(asked), [
    ...checkFinds(B),
    "download: ready",
    `late Restart on ${A}`,
    `Restart to update on ${B}`,
  ]);
  expect(started(nodes).installs).toEqual([]);
  expect(status(nodes)).toMatchObject({ state: "asking", version: B });
});

// The walk keeps the last two actions the window showed, so it never sends Cancel for a question
// two questions back.
test("a Cancel sent for an earlier question leaves the newer one open", () => {
  const first = replay(OFF, [
    ...FOUND,
    "files attached",
    "download: ready",
    `Restart to update on ${A}`,
  ]);
  const earlier = status(first);
  const nodes = replay(last(first), [
    `Cancel on ${A}`,
    `Restart to update on ${A}`,
  ]);
  const late = apply(last(nodes), "late Cancel", {
    type: "cancel",
    version: A,
    action: "action" in earlier ? earlier.action : 0,
  });
  expect(view(late.state).status).toMatchObject({ state: "asking" });
});

// The walk keeps the last two actions the window showed, so it never sends Ready's action from
// before a question once the question has ended: a Ready action is never given back.
test("a Restart to update from before a question, sent once the question has ended, does nothing", () => {
  const ready = replay(OFF, [...FOUND, "files attached", "download: ready"]);
  const first = status(ready);
  const nodes = replay(last(ready), [
    `Restart to update on ${A}`,
    "files sent",
  ]);
  expect(status(nodes)).toMatchObject({ state: "ready", version: A });
  const late = apply(last(nodes), "first Restart to update, late", {
    type: "click",
    version: A,
    action: "action" in first ? first.action : 0,
  });
  expect(late.effects).toEqual([]);
  expect(view(late.state).status).toEqual(status(nodes));
});

// A file attached after a plain Restart to update, while the built-in updater gets it ready, is not
// dropped: once it is ready the app stays open and the updater asks, for the same offer; the
// question's Restart then restarts without handing the update over again.
test("a file attached while the built-in updater gets a click's update ready holds the restart and asks, and only the question's Restart restarts", () => {
  const handed = replay(OFF, [
    ...FOUND,
    "download: ready",
    `Restart to update on ${A}`,
  ]);
  const nodes = replay(last(handed), [
    "files attached",
    "built-in updater ready",
  ]);
  expect(last(nodes).effects).toEqual([]);
  expect(status(nodes)).toMatchObject({ state: "asking", version: A });
  expect(last(nodes).saved.unresolved).toEqual([A]);
  const confirmed = replay(last(nodes), [
    `Restart on ${A}`,
    "built-in updater ready",
  ]);
  expect(last(confirmed).effects.map((each) => each.type)).toEqual(["restart"]);
});

test("Restart to update clicked while a check runs installs at once, and that check's answer changes nothing", () => {
  const ready = replay(OFF, [...FOUND, "download: ready"]);
  const nodes = replay(last(ready), [
    "check now",
    `Restart to update on ${A}`,
    `release list: ${B}`,
  ]);
  expect(started(nodes)).toEqual({ downloads: [], installs: [A] });
  expect(status(nodes)).toMatchObject({ state: "installing", version: A });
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
      "built-in updater failed",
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
      "built-in updater failed",
      ...first,
    ]);
    const nodes = replay(last(failed), events);
    const { downloads, installs } = started(nodes);
    expect([...downloads, ...installs]).not.toContain(B);
    expect(last(nodes).saved.unresolved).toContain(B);
  },
);

test("an install that started and did not end with the app running as its version shows as failed once a check verifies it, after restarts that could not check", () => {
  const handed = replay(LATEST_ON, [...installsB, "built-in updater ready"]);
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
    "built-in updater failed",
  ]);
  const nodes = replay(last(failed), [...checkFinds(B), "download: ready"]);
  expect(started(nodes)).toEqual({ downloads: [B], installs: [B] });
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
    ...initial(RUNNING, null),
    run: "running",
    unresolved,
  };
  step(running, { type: "filesHeld", held: true }, { now: 0, idle: 0 });
  expect(reads).toBe(0);
});

// After a failure, a version the app ever decided to install waits for the member, whatever
// failed; one it never handed over is downloaded again by itself at the next check.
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
      `Restart to update on ${A}`,
      "record not written",
    ],
    retried: false,
  },
  {
    case: "a version never handed over whose download failed, Automatic updates on",
    start: { channel: "stable", automatic: true, unresolved: [] },
    events: [...FOUND, "download: download"],
    retried: true,
  },
  {
    case: "a version never handed over whose download failed, Automatic updates off",
    start: { channel: "stable", automatic: false, unresolved: [] },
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
    ...initial(RUNNING, null),
    run: "running",
    automatic: true,
    unresolved,
    offer: {
      id: 1,
      version: A,
      files: [{ name: "f", sum: "s", url: "u", size: 1 }],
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

// The walk does not send `installed`, the built-in updater's report of what it installed, so these
// tests cover the paths that turn on it.
const at = (node: Node) => ({ now: node.t, idle: node.away ? AWAY : 0 });
const send = (state: State, event: Event, idle = 0) =>
  step(state, event, { now: 0, idle });

test("a version the built-in updater installed, offered again after a switch of channel, waits ready with no download and restarts on a click without a second hand-over", () => {
  const handed = replay(OFF, [
    ...FOUND,
    "download: ready",
    `Restart to update on ${A}`,
    "files attached",
  ]);
  let state = send(last(handed).state, { type: "installed", version: A }).state;
  const phase = state.offer?.phase;
  if (phase?.kind !== "handingOver") throw new Error("not handed over");
  state = send(state, {
    type: "handedOver",
    job: phase.job,
    result: "started",
  }).state;
  expect(view(state).status).toMatchObject({ state: "asking", version: A });
  state = send(state, { type: "filesHeld", held: false }).state;
  // The member's return or files held kept the app open; then they switch channel.
  state = send(state, { type: "choose", choice: { channel: "latest" } }).state;
  const switched = send(state, {
    type: "saved",
    choices: { channel: "latest", automatic: false },
  });
  const g = switched.effects.find((each) => each.type === "fetchRelease");
  if (g?.type !== "fetchRelease") throw new Error("no check");
  state = send(switched.state, {
    type: "release",
    g: g.g,
    result: { version: A },
  }).state;
  const listed = send(state, {
    type: "list",
    g: g.g,
    result: {
      files: [{ name: A, sum: `${A} sum 1`, url: A, size: 100 }],
    },
  });
  expect(listed.effects.map((each) => each.type)).toEqual([]);
  const ready = view(listed.state).status;
  expect(ready).toMatchObject({ state: "ready", version: A });
  if (!("action" in ready)) throw new Error("no action");
  const clicked = send(listed.state, {
    type: "click",
    version: A,
    action: ready.action,
  });
  expect(clicked.effects.map((each) => each.type)).toEqual(["restart"]);
});

test("a version the built-in updater installed whose restart the member's return held back restarts by itself once they are away again", () => {
  const nodes = replay(ON, [
    ...FOUND,
    "download: ready",
    "member leaves",
    "30-second look",
  ]);
  let state = last(nodes).state;
  state = send(state, { type: "installed", version: A }).state;
  const phase = state.offer?.phase;
  if (phase?.kind !== "handingOver") throw new Error("not handed over");
  // Back at the computer as it got ready: the app stays open.
  const back = send(state, {
    type: "handedOver",
    job: phase.job,
    result: "started",
  });
  expect(back.effects).toEqual([]);
  expect(view(back.state).status).toMatchObject({
    state: "ready",
    installsWhenAway: true,
  });
  const away = send(back.state, { type: "poll" }, AWAY);
  expect(away.effects.map((each) => each.type)).toEqual(["restart"]);
});

test("Try again is used up once accepted: sent again after its check failed, it starts no second check", () => {
  const failed = replay(OFF, [...FOUND, "download: download"]);
  const before = view(last(failed).state).status;
  if (!("action" in before)) throw new Error("no action");
  const retried = replay(last(failed), [
    `Try again on ${A}`,
    "release list: unknown",
  ]);
  const again = step(
    last(retried).state,
    { type: "click", version: A, action: before.action },
    at(last(retried)),
  );
  expect(again.effects).toEqual([]);
  expect(view(last(retried).state).status).toMatchObject({
    state: "failed",
    version: A,
  });
});

test("a ready offer of a version the built-in updater installed is worked out again when another version is installed, and its old action does nothing", () => {
  const handed = replay(OFF, [
    ...FOUND,
    "download: ready",
    `Restart to update on ${A}`,
    "files attached",
  ]);
  let state = send(last(handed).state, { type: "installed", version: A }).state;
  const phase = state.offer?.phase;
  if (phase?.kind !== "handingOver") throw new Error("not handed over");
  state = send(state, {
    type: "handedOver",
    job: phase.job,
    result: "started",
  }).state;
  state = send(state, { type: "filesHeld", held: false }).state;
  const ready = view(state).status;
  if (ready.state !== "ready") throw new Error("not ready");
  const later = send(state, { type: "installed", version: B });
  expect(later.effects.map((each) => each.type)).toEqual([
    "discard",
    "download",
  ]);
  expect(view(later.state).status).toMatchObject({
    state: "downloading",
    version: A,
  });
  const late = send(later.state, {
    type: "click",
    version: A,
    action: ready.action,
  });
  expect(late.effects).toEqual([]);
});
