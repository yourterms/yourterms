// The app updater's decisions on Windows and macOS (docs/releasing.md#the-apps-updates), apart from
// the work that carries them out (updates.ts, and on macOS mac-update.ts): `step` takes the state and one event and returns the next state and the
// effects to perform, with no input or output of its own. Every result names the operation that
// asked for it, a check by its generation and a download by its job, so a result whose operation
// was dropped meanwhile changes nothing; the member's consent belongs to one attempt; and what the
// window shows and which timers run are worked out from the state. update-core.test.ts walks every
// order of events up to a fixed length and checks the rules on each.
import type {
  UpdateChannel,
  UpdateStatus,
  Updates,
} from "../preload/bridge.ts";

/**
 * How often the app looks for a new version while it runs, besides at its start and on waking from
 * sleep. Latest is for people who want each build as soon as it is published, so it looks every 15
 * minutes, as Zed and VS Code look every 15 to 60; Stable every 4 hours. One check is one
 * request to GitHub's public API, which allows 60 an hour per address without a login: 4 an hour
 * per device on Latest, one every 4 hours on Stable.
 */
export const CHECK_EVERY_MS: Record<UpdateChannel, number> = {
  latest: 15 * 60 * 1000,
  stable: 4 * 60 * 60 * 1000,
};
/** How long the member has been away before an automatic update restarts the app: Claude's and
 * Grok Bot's 10 minutes without input. */
export const AWAY_S = 10 * 60;

/** `[year, month, n]` of a release version `YYYY.M.N`; null for anything else, `0.0.0` included. */
function versionParts(version: string): [number, number, number] | null {
  const match = /^([1-9][0-9]{3})\.([1-9]|1[0-2])\.([1-9][0-9]*)$/.exec(
    version,
  );
  return match && [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `version` is a release's, which a checkout's `0.0.0` is not. */
export const isRelease = (version: string) => versionParts(version) !== null;

/** Whether release version `a` is newer than `b`; any release is newer than a checkout's `0.0.0`. */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [versionParts(a), versionParts(b)];
  if (!x) return false;
  if (!y) return true;
  for (const i of [0, 1, 2] as const) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

export type Choices = { channel: UpdateChannel; automatic: boolean };

/**
 * What the profile keeps in `updates.json`: the member's choices, and each version newer than the
 * running one whose installer this profile started and has not yet seen running. Such a version
 * installs again only with the member's Try again, across restarts too; the app starting as that
 * version, or a newer one, clears it. So it holds at most the few versions released after the
 * running one whose install was tried.
 */
export type Saved = Choices & { unresolved: string[] };

/** The platforms whose app updates itself, which differ in how a download is installed. */
export type Platform = "win32" | "darwin";

/**
 * Why the offer's update failed: `install` when its installer could not be started, or on macOS
 * its bundle not put in place, `unrecorded` when its version could not be written to the profile
 * first, so nothing was started, `unfinished` when an earlier install of it has not ended with the
 * app running as it, `prepare` when macOS's download could not be unpacked and checked.
 */
type Failure =
  | "download"
  | "verify"
  | "install"
  | "unrecorded"
  | "unfinished"
  | "prepare";

/**
 * Where the offer stands. `id` is new each time the phase changes: the window's action on it
 * (Update now, Restart now, Try again) names it, so a click meant for an earlier phase or offer
 * does nothing, and the download's job is the `id` it started with.
 */
type Phase =
  | { kind: "available"; id: number }
  /** `granted`: the member's consent, which the install of this download uses up. */
  | { kind: "downloading"; id: number; granted: boolean }
  | { kind: "ready"; id: number; job: number }
  /**
   * macOS only: the download is being unpacked beside the app and checked, which takes seconds and
   * can still be called off; `granted` is the member's consent, which the handover uses up.
   */
  | { kind: "preparing"; id: number; job: number; granted: boolean }
  /** `added`: this handover added the version to `unresolved`, which taking it back undoes. */
  | { kind: "handingOver"; id: number; job: number; added: boolean }
  | { kind: "failed"; id: number; reason: Failure };

/**
 * A release on offer: the version the last check verified, with its installer's signed SHA-256.
 * `held`: its version is in `unresolved`, so Automatic updates leave it to the member; kept here so
 * the events of a waiting download do not read the record.
 */
type Offer = {
  id: number;
  version: string;
  sum: string;
  url: string;
  held: boolean;
  phase: Phase;
};

type Check = {
  /** The generation, which its two results name. */
  g: number;
  /** The version the release list named, once it did: its signed list is being read. */
  candidate: string | null;
  /** Try again's consent: the offer and the failure it was given on, for this check only. */
  retry: { offer: number; failure: number } | null;
};

export type State = {
  /** The running version. */
  version: string;
  /**
   * The newest version known to be installed: the running one, or a newer one another copy put in
   * place of this app's bundle on macOS, as its preparing found. Only a newer release is offered.
   */
  installed: string;
  platform: Platform;
  /**
   * Whether this app updates itself; a Mac release that cannot replace its bundle says why:
   * `location` outside an Applications folder, `permission` in one this account cannot change.
   */
  supported: boolean | "location" | "permission";
  /**
   * Where startup stands: reading `updates.json`; `unread` when that failed, so nothing it could
   * forbid happens and nothing is written until it is read; cleaning the download folder; then
   * running, when checks may start. Until the file is read, the choices are the defaults.
   */
  run: "loading" | "unread" | "cleaning" | "running";
  channel: UpdateChannel;
  automatic: boolean;
  unresolved: string[];
  /** An unsent message in the window holds attached files, which a restart loses. */
  filesHeld: boolean;
  /** The last check could not read the release list or its signed list. */
  checkFailed: boolean;
  check: Check | null;
  /** When the next check is due, in milliseconds since the epoch; set when a check starts. */
  deadline: number | null;
  offer: Offer | null;
  /** The next id; one counter for every id, so a larger one was made later. */
  next: number;
};

export type Event =
  /** The updater starts. */
  | { type: "started" }
  /** What `load` read from `updates.json`, or null when it could not read it. */
  | { type: "loaded"; saved: Saved | null }
  /** The download folder is clean, whether or not removing went well. */
  | { type: "cleanedUp" }
  /** Check for updates, waking from sleep, or Try again after a failed check. */
  | { type: "checkNow" }
  /** The check timer fired. */
  | { type: "due" }
  /** The member changes a choice in Settings. */
  | { type: "choose"; choice: Partial<Choices> }
  /** The choices `save` wrote. */
  | { type: "saved"; choices: Choices }
  /**
   * What check `g`'s release list gave: "unknown" when it could not be read, null when the channel
   * has no release, else the newest one's version.
   */
  | {
      type: "release";
      g: number;
      result: "unknown" | null | { version: string };
    }
  /** What check `g`'s signed list gave for the candidate's installer. */
  | {
      type: "list";
      g: number;
      result: "refused" | "unreadable" | { sum: string; url: string };
    }
  /** How download `job` ended: a checked installer, or why not. */
  | { type: "transfer"; job: number; result: "ready" | "download" | "verify" }
  /** Update now, Restart now or Try again, on the version and action the window showed. */
  | { type: "click"; version: string; action: number }
  | { type: "filesHeld"; held: boolean }
  /** The half-minute look whether a waiting download may install. */
  | { type: "poll" }
  /**
   * macOS: how preparing job `job` went: `ready`, unpacked and checked beside the app; `failed`; or
   * `installed`, a version no older than the download's already in place of the app's bundle.
   */
  | {
      type: "prepared";
      job: number;
      result: "ready" | "failed" | { installed: string };
    }
  /**
   * How handing over job `job`'s installer went: `started`, `failed` to start once its version was
   * written, or `unrecorded` when the version could not be written, so nothing was started.
   */
  | {
      type: "handedOver";
      job: number;
      result: "started" | "failed" | "unrecorded";
    };

/** When an event happens, and how long the member has been away from the computer then. */
export type Sample = { now: number; idle: number };

export type Effect =
  /** Read `updates.json`, then report it with `loaded`. */
  | { type: "load" }
  /** Write `Saved`; once written, the shell reports the choices with `saved`. */
  | { type: "save"; saved: Saved }
  /** Empty the download folder, keeping the installers of `keep`, which an installer may still use. */
  | { type: "cleanUp"; keep: string[] }
  | { type: "fetchRelease"; g: number; channel: UpdateChannel }
  /** Read the signed list of the release check `g` just found. */
  | { type: "fetchList"; g: number; channel: UpdateChannel }
  | { type: "download"; job: number; version: string; url: string; sum: string }
  /** Stop job `job` and remove its files once it has ended. */
  | { type: "discard"; job: number }
  /** macOS: unpack and check job `job`'s download beside the app, then report it with `prepared`. */
  | { type: "prepare"; job: number; version: string }
  /** macOS: remove what preparing job `job` unpacked, which is not to be put in place now. */
  | { type: "unprepare"; job: number }
  /**
   * Write `Saved`, then start job `job`'s installer, which is not started if writing fails; on
   * macOS, put its prepared bundle in place of the app's and relaunch.
   */
  | { type: "handOver"; job: number; saved: Saved };

export function initial(
  version: string,
  supported: State["supported"],
  platform: Platform,
): State {
  return {
    version,
    installed: version,
    platform,
    supported,
    run: "loading",
    channel: "stable",
    automatic: false,
    unresolved: [],
    filesHeld: false,
    checkFailed: false,
    check: null,
    deadline: null,
    offer: null,
    next: 1,
  };
}

const record = (s: State): Saved => ({
  channel: s.channel,
  automatic: s.automatic,
  unresolved: s.unresolved,
});

/** Whether Automatic updates may download and install the offer: not one recorded as unresolved. */
const automaticMay = (s: State, offer: Offer) => s.automatic && !offer.held;

const handingOver = (s: State) => s.offer?.phase.kind === "handingOver";

/** A step in the making: the state, changed in place, and the effects so far. */
type Draft = { s: State; effects: Effect[]; at: Sample };

const fresh = ({ s }: Draft) => s.next++;

function withdraw({ s, effects }: Draft): void {
  const phase = s.offer?.phase;
  if (phase?.kind === "downloading")
    effects.push({ type: "discard", job: phase.id });
  if (phase?.kind === "ready" || phase?.kind === "preparing")
    effects.push({ type: "discard", job: phase.job });
  s.offer = null;
}

function download(d: Draft, offer: Offer, granted: boolean): void {
  const job = fresh(d);
  offer.phase = { kind: "downloading", id: job, granted };
  const { version, url, sum } = offer;
  d.effects.push({ type: "download", job, version, url, sum });
}

// The last step before the installer runs: the check on its way is dropped, so nothing it finds
// can touch the installer, and the version is recorded before anything starts it.
function handOver(d: Draft, offer: Offer, job: number): void {
  const { s } = d;
  s.check = null;
  const added = !offer.held;
  if (added) s.unresolved = [...s.unresolved, offer.version];
  offer.held = true;
  offer.phase = { kind: "handingOver", id: fresh(d), job, added };
  d.effects.push({ type: "handOver", job, saved: record(s) });
}

// Installing, decided: Windows hands the installer over; macOS first unpacks and checks the app
// beside its bundle, which can still be called off, and hands over once that is done
// (`prepared`), if the member may still be restarted then.
function install(d: Draft, offer: Offer, job: number, granted: boolean): void {
  if (d.s.platform === "win32") {
    handOver(d, offer, job);
    return;
  }
  offer.phase = { kind: "preparing", id: fresh(d), job, granted };
  d.effects.push({ type: "prepare", job, version: offer.version });
}

// Without the member's consent, the app restarts by itself only while Automatic updates are on,
// the member has been away for 10 minutes and no unsent message holds attached files.
const mayRestart = (d: Draft, offer: Offer) =>
  automaticMay(d.s, offer) && !d.s.filesHeld && d.at.idle >= AWAY_S;

// A check that would start while one is on its way does not start, so that one's answer stands.
function startCheck(d: Draft, retry: Check["retry"] = null): void {
  const { s } = d;
  if (s.run !== "running" || s.check || handingOver(s)) return;
  const g = fresh(d);
  s.check = { g, candidate: null, retry };
  s.deadline = d.at.now + CHECK_EVERY_MS[s.channel];
  d.effects.push({ type: "fetchRelease", g, channel: s.channel });
}

function endCheck({ s }: Draft, failed: boolean): void {
  s.check = null;
  s.checkFailed = failed;
}

/** Puts on offer what a check's signed list verified, unless the same is already on offer. */
function offerVerified(d: Draft, version: string, sum: string, url: string) {
  const { s } = d;
  // The same version with the same sum stays as it is, its download included.
  if (s.offer && s.offer.sum === sum) return s.offer;
  withdraw(d);
  const held = s.unresolved.includes(version);
  const offer: Offer = {
    id: fresh(d),
    version,
    sum,
    url,
    held,
    phase: held
      ? { kind: "failed", id: fresh(d), reason: "unfinished" }
      : { kind: "available", id: fresh(d) },
  };
  s.offer = offer;
  if (automaticMay(s, offer)) download(d, offer, false);
  return offer;
}

// Without the member's consent, a checked download installs only while Automatic updates are
// on, the member has been away for 10 minutes and no unsent message holds attached files. The
// events that can open this are the ones that look: the half-minute look, the files' release, the
// download's end and Automatic updates turned on.
function autoInstall(d: Draft): void {
  const offer = d.s.offer;
  if (offer?.phase.kind === "ready" && mayRestart(d, offer))
    install(d, offer, offer.phase.job, false);
}

type Handlers = {
  [T in Event["type"]]: (d: Draft, event: Extract<Event, { type: T }>) => void;
};

// While `updates.json` could not be read, the updater reads it again on each chance it gets: Check
// for updates, waking, Try again and the half-minute look. It stays `unread` meanwhile, so the
// window keeps saying so.
function load(d: Draft): void {
  if (d.s.run === "unread") d.effects.push({ type: "load" });
}

const on: Handlers = {
  started(d) {
    if (d.s.supported === true) d.effects.push({ type: "load" });
  },
  loaded(d, { saved }) {
    const { s } = d;
    if (s.run !== "loading" && s.run !== "unread") return;
    if (!saved) {
      s.run = "unread";
      return;
    }
    s.channel = saved.channel;
    s.automatic = saved.automatic;
    // The running version and older ones are no longer pending: they ran, or are no update.
    s.unresolved = saved.unresolved.filter((each) => isNewer(each, s.version));
    if (s.unresolved.length < saved.unresolved.length)
      d.effects.push({ type: "save", saved: record(s) });
    s.run = "cleaning";
    d.effects.push({ type: "cleanUp", keep: s.unresolved });
  },
  cleanedUp(d) {
    if (d.s.run !== "cleaning") return;
    d.s.run = "running";
    startCheck(d);
  },
  checkNow(d) {
    load(d);
    startCheck(d);
  },
  // A deadline further away than a whole interval means the clock was set back since: it is due.
  due(d) {
    const { s, at } = d;
    if (s.deadline === null) return;
    const early = s.deadline - at.now;
    if (early <= 0 || early > CHECK_EVERY_MS[s.channel]) startCheck(d);
  },
  choose(d, { choice }) {
    const { s } = d;
    const next = { channel: s.channel, automatic: s.automatic, ...choice };
    if (next.channel === s.channel && next.automatic === s.automatic) return;
    // Once the installer is handed over, nothing changes until it has started or failed; and a
    // file that could not be read is never written over.
    if (handingOver(s) || s.run === "loading" || s.run === "unread") return;
    d.effects.push({
      type: "save",
      saved: { ...next, unresolved: s.unresolved },
    });
  },
  saved(d, { choices }) {
    const { s } = d;
    // Restart now becomes Update now and back: a new action, so a click on the old one does nothing.
    const phase = s.offer?.phase;
    if (choices.automatic !== s.automatic && phase?.kind === "ready")
      phase.id = fresh(d);
    s.automatic = choices.automatic;
    // Another channel drops everything of the old one, its check included, and checks at once.
    if (choices.channel !== s.channel) {
      s.channel = choices.channel;
      withdraw(d);
      endCheck(d, false);
      startCheck(d);
    }
    const offer = s.offer;
    if (offer?.phase.kind === "available" && automaticMay(s, offer))
      download(d, offer, false);
    autoInstall(d);
  },
  release(d, { g, result }) {
    const { s } = d;
    const check = s.check;
    if (check?.g !== g || check.candidate !== null) return;
    // An answer that did not come tells nothing, so what is on offer stays.
    if (result === "unknown") return endCheck(d, true);
    if (result === null || !isNewer(result.version, s.installed)) {
      withdraw(d);
      return endCheck(d, false);
    }
    // A newer release withdraws the older offer at once, before its own list is read.
    if (s.offer && s.offer.version !== result.version) withdraw(d);
    check.candidate = result.version;
    d.effects.push({ type: "fetchList", g, channel: s.channel });
  },
  list(d, { g, result }) {
    const check = d.s.check;
    if (check?.g !== g || check.candidate === null) return;
    if (result === "refused" || result === "unreadable") {
      withdraw(d);
      return endCheck(d, result === "unreadable");
    }
    // A version found installed in the app's place since the check began is no update.
    if (!isNewer(check.candidate, d.s.installed)) {
      withdraw(d);
      return endCheck(d, false);
    }
    const offer = offerVerified(d, check.candidate, result.sum, result.url);
    const phase = offer.phase;
    endCheck(d, false);
    if (phase.kind !== "failed") return;
    // Try again's check offers the same: it downloads, with the member's consent.
    if (check.retry?.offer === offer.id && check.retry.failure === phase.id)
      download(d, offer, true);
    // Automatic updates download again only after a check that started after the failure.
    else if (phase.id < g && automaticMay(d.s, offer))
      download(d, offer, false);
  },
  transfer(d, { job, result }) {
    const offer = d.s.offer;
    if (offer?.phase.kind !== "downloading" || offer.phase.id !== job) return;
    if (result !== "ready") {
      offer.phase = { kind: "failed", id: fresh(d), reason: result };
      d.effects.push({ type: "discard", job });
    } else if (offer.phase.granted) install(d, offer, job, true);
    else {
      offer.phase = { kind: "ready", id: fresh(d), job };
      autoInstall(d);
    }
  },
  // A click acts only on the action the window offers now, and it offers none while it checks.
  click(d, { version, action }) {
    const shown = offered(d.s);
    const offer = d.s.offer;
    if (!offer || shown?.version !== version || shown.action !== action) return;
    const phase = offer.phase;
    if (phase.kind === "available") download(d, offer, true);
    else if (phase.kind === "ready") install(d, offer, phase.job, true);
    // Try again checks the release again first.
    else if (phase.kind === "failed")
      startCheck(d, { offer: offer.id, failure: phase.id });
  },
  filesHeld(d, { held }) {
    d.s.filesHeld = held;
    autoInstall(d);
  },
  poll(d) {
    load(d);
    autoInstall(d);
  },
  // The last point where the swap can still be called off: with the member's consent it goes on;
  // without it, only if the member is still away and no files are held, as when it began. Else
  // what was unpacked goes, and the download waits again.
  prepared(d, { job, result }) {
    const { s } = d;
    const offer = s.offer;
    if (offer?.phase.kind !== "preparing" || offer.phase.job !== job) return;
    if (result === "failed") {
      offer.phase = { kind: "failed", id: fresh(d), reason: "prepare" };
      d.effects.push({ type: "discard", job });
    } else if (result !== "ready") {
      // Another copy of the app already put this version or a newer one in place: nothing to do.
      if (isNewer(result.installed, s.installed))
        s.installed = result.installed;
      withdraw(d);
    } else if (offer.phase.granted || mayRestart(d, offer))
      handOver(d, offer, job);
    else {
      offer.phase = { kind: "ready", id: fresh(d), job };
      d.effects.push({ type: "unprepare", job });
    }
  },
  handedOver(d, { job, result }) {
    const { s } = d;
    const offer = s.offer;
    if (offer?.phase.kind !== "handingOver" || offer.phase.job !== job) return;
    const phase = offer.phase;
    // Started, the installer takes over and this app quits. Not started once recorded, the version
    // waits for the member's Try again; not recorded, nothing was tried, so nothing is held back.
    if (result === "started") return;
    if (result === "unrecorded" && phase.added) {
      s.unresolved = s.unresolved.filter((each) => each !== offer.version);
      offer.held = false;
    }
    const reason = result === "failed" ? "install" : "unrecorded";
    offer.phase = { kind: "failed", id: fresh(d), reason };
    d.effects.push({ type: "discard", job });
  },
};

export function step(
  before: State,
  event: Event,
  at: Sample,
): { state: State; effects: Effect[] } {
  // A copy of what the step may change; `unresolved` is replaced, never changed, so it is shared.
  const check = before.check && { ...before.check };
  const offer = before.offer && {
    ...before.offer,
    phase: { ...before.offer.phase },
  };
  const s: State = { ...before, check, offer };
  const d: Draft = { s, effects: [], at };
  (on[event.type] as (d: Draft, event: Event) => void)(d, event);
  return { state: d.s, effects: d.effects };
}

/** When the check timer fires: none before start, during a check or once the installer is handed over. */
export function checkDue(s: State): number | null {
  if (s.run !== "running" || s.check || handingOver(s)) return null;
  return s.deadline;
}

/**
 * Whether the shell looks every 30 seconds: while a checked download waits for the member to be
 * away, and while `updates.json` could not be read.
 */
export const polls = (s: State) =>
  s.run === "unread" ||
  (s.offer?.phase.kind === "ready" && automaticMay(s, s.offer));

/** The version and action the window offers now: none while it checks or starts. */
function offered(s: State): { version: string; action: number } | null {
  if (s.check || s.run !== "running") return null;
  const shown = status(s);
  return "action" in shown ? shown : null;
}

function status(s: State): UpdateStatus {
  const offer = s.offer;
  if (s.run === "unread")
    return { state: "failed", version: null, reason: "unread" };
  if (!offer)
    return s.checkFailed
      ? { state: "failed", version: null, reason: "check" }
      : { state: "current" };
  const { version, phase } = offer;
  switch (phase.kind) {
    case "available":
      return { state: "available", version, action: phase.id };
    case "downloading":
    case "preparing":
      return { state: "downloading", version };
    case "ready":
      // Automatic updates turned off since it came leave it to the member's consent.
      return s.automatic
        ? { state: "waiting", version, action: phase.id }
        : { state: "available", version, action: phase.id };
    case "handingOver":
      return { state: "installing", version };
    case "failed":
      return {
        state: "failed",
        version,
        reason: phase.reason,
        action: phase.id,
      };
  }
}

/** What the window shows. */
export function view(s: State): Updates {
  return {
    version: s.version,
    supported: s.supported,
    channel: s.channel,
    automatic: s.automatic,
    checking:
      s.check !== null ||
      (s.supported === true && (s.run === "loading" || s.run === "cleaning")),
    filesHeld: s.filesHeld,
    status: status(s),
  };
}
