// The app updater's decisions (docs/releasing.md#what-the-updates-promise), apart from the work that
// carries them out (updates.ts): `step` takes the state and one event and returns the next state and
// the effects to perform, with no input or output of its own. A version a check verifies downloads
// by itself, and a finished download waits for the member's click, or for them to be away with
// Automatic updates on; only then does Electron's built-in updater get it ready and restart into it. Every result names the operation that asked for it, a check by its
// generation and a download by its job, so a result whose operation was dropped meanwhile changes
// nothing; a click acts once, on the action the window shows; and what the window shows and which
// timers run are worked out from the state. update-core.test.ts walks every order of events up to a
// fixed length and checks the rules on each.
import type {
  Unsupported,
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
 * running one that this profile handed to the built-in updater and has not yet seen running. Such a version
 * installs again only with the member's Try again, across restarts too; the app starting as that
 * version, or a newer one, clears it. So it holds at most the few versions released after the
 * running one whose install was tried.
 */
export type Saved = Choices & { unresolved: string[] };

/**
 * Why the offer's update failed: `install` when the built-in updater could not get it ready or
 * restart into it, `unrecorded` when its version could not be written to the profile first, so it
 * was not handed over, `unfinished` when an earlier hand-over of it has not ended with the app
 * running as it.
 */
type Failure =
  | "download"
  | "verify"
  | "install"
  | "unrecorded"
  | "unfinished"
  | "notWritable"
  | "readOnly";

/**
 * Where the offer stands. `id` is new each time the phase changes: the window's action on it
 * (Restart to update, Try again) names it, so a click meant for an earlier phase or offer does
 * nothing, and the download's job is the `id` it started with. A step that must come between the
 * download and the install, such as unpacking and checking an app bundle, is part of the download
 * for the core: its job ends `ready` only once that is done, or fails as `verify`.
 */
type Phase =
  /** `percent`: the whole percentage of the update's files received, once their size is known. */
  | { kind: "downloading"; id: number; percent: number | null }
  | { kind: "ready"; id: number; job: number }
  /**
   * Restart to update was clicked while an unsent message held attached files, which the restart
   * removes: the window asks whether to restart anyway, and only a click on this phase's own action
   * restarts. It ends with Cancel, once no files are held, or with the offer.
   */
  | { kind: "asking"; id: number; job: number }
  /**
   * The built-in updater gets the update ready, then the app restarts into it.
   * `added`: this hand-over added the version to `unresolved`.
   * `by`: what started it, which decides once the built-in updater is ready whether the app may
   * close: the member's Restart to update (`click`), their Restart on the question, which accepts
   * losing attached files (`confirmation`), or Automatic updates while they were away (`away`).
   */
  | {
      kind: "handingOver";
      id: number;
      job: number;
      added: boolean;
      by: HandedBy;
    }
  | { kind: "failed"; id: number; reason: Failure };

/**
 * A file of a release that an update installs from, as a check verified it: its name in the
 * release, its signed SHA-256, its address and its size in bytes (null when the release does not
 * give it).
 */
export type Verified = {
  name: string;
  sum: string;
  url: string;
  size: number | null;
};

/** Whether two checks verified the same files, by name and SHA-256. */
const sameFiles = (a: Verified[], b: Verified[]) =>
  a.length === b.length &&
  a.every((each, i) => each.name === b[i]?.name && each.sum === b[i]?.sum);

/**
 * A release on offer: the version the last check verified, with the files its update installs
 * from. `held`: its version is in `unresolved`, so it is downloaded and installed only on the
 * member's click; kept here so the events of a waiting download do not read the record.
 */
type Offer = {
  id: number;
  version: string;
  files: Verified[];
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
  /** Why this copy does not update itself, or null when it does. */
  unsupported: Unsupported | null;
  /**
   * Where startup stands: reading `updates.json`; `unread` when that failed, so nothing it could
   * forbid happens and nothing is written until it is read; cleaning the download folder; then
   * running, when checks may start. Until the file is read, the choices are the defaults.
   */
  run: "loading" | "unread" | "cleaning" | "running";
  channel: UpdateChannel;
  automatic: boolean;
  unresolved: string[];
  /**
   * The version newer than the running one that the built-in updater has installed in this run of
   * the app, ready to restart into: a fact about the installation, kept whatever becomes of the
   * offer or download that led to it. A restart into it needs no download, no hand-over and no
   * write of the record, which holds it already.
   */
  installed: string | null;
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
  /** What check `g`'s signed list gave for the candidate's update files, with their sizes from the release. */
  | {
      type: "list";
      g: number;
      result: "refused" | "unreadable" | { files: Verified[] };
    }
  /** Download `job` has received this whole percentage of the update's files. */
  | { type: "progress"; job: number; percent: number }
  /** How download `job` ended: checked files, or why not. */
  | { type: "transfer"; job: number; result: "ready" | "download" | "verify" }
  /**
   * Restart to update, its confirmation or Try again, on the version and action the window showed.
   */
  | { type: "click"; version: string; action: number }
  /** Cancel on the question whether to restart while files are held, for the action it showed. */
  | { type: "cancel"; version: string; action: number }
  | { type: "filesHeld"; held: boolean }
  /** The half-minute look whether a ready download may install by itself. */
  | { type: "poll" }
  /**
   * How handing job `job`'s update to the built-in updater went: `started`, which got it ready to
   * restart into; `failed` once its version was written (an error, a timeout, or a restart the
   * built-in updater refused or that did not happen); `verify` when its files were no longer what
   * the signed list says, so nothing reached the built-in updater; `notWritable` or `readOnly`
   * when the installation can no longer update itself, as `Unsupported` says; or `unrecorded` when
   * the version could not be written, so nothing was handed over.
   */
  | {
      type: "handedOver";
      job: number;
      result:
        | "started"
        | "failed"
        | "verify"
        | "unrecorded"
        | "notWritable"
        | "readOnly";
    }
  /**
   * The built-in updater has installed `version`, ready to restart into: told when its work ends,
   * also when the hand-over that asked for it stopped waiting for it.
   */
  | { type: "installed"; version: string };

/** When an event happens, and how long the member has been away from the computer then. */
export type Sample = { now: number; idle: number };

export type Effect =
  /** Read `updates.json`, then report it with `loaded`. */
  | { type: "load" }
  /** Write `Saved`; once written, the shell reports the choices with `saved`. */
  | { type: "save"; saved: Saved }
  /** Empty the download folder, but for the newest ready download. */
  | { type: "cleanUp" }
  | { type: "fetchRelease"; g: number; channel: UpdateChannel }
  /** Read the signed list of the release check `g` just found. */
  | { type: "fetchList"; g: number; channel: UpdateChannel }
  /**
   * Get the update's files: those this profile downloaded earlier with these SHA-256s, else from
   * their addresses, reporting the progress against their sizes; then `transfer`.
   */
  | { type: "download"; job: number; version: string; files: Verified[] }
  /** Stop job `job` and remove its files once it has ended. */
  | { type: "discard"; job: number }
  /**
   * Write `Saved`, then hand job `job`'s files to the built-in updater, which is not done if
   * writing fails; then `handedOver`.
   */
  | { type: "handOver"; job: number; saved: Saved }
  /** Have the built-in updater close the app and open the version it got ready. */
  | { type: "restart"; job: number };

export function initial(
  version: string,
  unsupported: Unsupported | null,
): State {
  return {
    version,
    unsupported,
    run: "loading",
    channel: "stable",
    automatic: false,
    unresolved: [],
    installed: null,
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

/**
 * Whether Automatic updates may install the offer: not one recorded as unresolved, unless the
 * built-in updater has installed it, so that only the restart is left.
 */
const automaticMay = (s: State, offer: Offer) =>
  s.automatic && (!offer.held || offer.version === s.installed);

const handingOver = (s: State) => s.offer?.phase.kind === "handingOver";

/** A step in the making: the state, changed in place, and the effects so far. */
type Draft = { s: State; effects: Effect[]; at: Sample };

const fresh = ({ s }: Draft) => s.next++;

function withdraw({ s, effects }: Draft): void {
  const phase = s.offer?.phase;
  if (phase?.kind === "downloading")
    effects.push({ type: "discard", job: phase.id });
  if (phase?.kind === "ready" || phase?.kind === "asking")
    effects.push({ type: "discard", job: phase.job });
  s.offer = null;
}

/** The offer's download waits for a click, under a new action. */
function ready(d: Draft, job: number): void {
  const offer = d.s.offer;
  if (offer) offer.phase = { kind: "ready", id: fresh(d), job };
}

// The offer's files come from a download; a version the built-in updater installed needs none, and
// waits for its restart under a job of its own, which no download has.
function download(d: Draft, offer: Offer): void {
  const job = fresh(d);
  if (offer.version === d.s.installed) {
    offer.phase = { kind: "ready", id: fresh(d), job };
    return;
  }
  offer.phase = { kind: "downloading", id: job, percent: null };
  const { version, files } = offer;
  d.effects.push({ type: "download", job, version, files });
}

type HandedBy = "click" | "confirmation" | "away";

// The last step before the built-in updater acts: the check on its way is dropped, so nothing it
// finds can touch the hand-over, and the version is recorded before the built-in updater sees it.
function handOver(d: Draft, offer: Offer, job: number, by: HandedBy): void {
  const { s } = d;
  s.check = null;
  // Installed already: the record holds it, and only the restart is left.
  if (offer.version === s.installed) {
    offer.phase = { kind: "handingOver", id: fresh(d), job, added: false, by };
    d.effects.push({ type: "restart", job });
    return;
  }
  const added = !offer.held;
  if (added) s.unresolved = [...s.unresolved, offer.version];
  offer.held = true;
  offer.phase = { kind: "handingOver", id: fresh(d), job, added, by };
  d.effects.push({ type: "handOver", job, saved: record(s) });
}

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

/**
 * Puts on offer what a check's signed list verified, unless the same is already on offer, and
 * downloads it at once, whatever Automatic updates say, unless its install was tried before.
 */
function offerVerified(d: Draft, version: string, files: Verified[]) {
  const { s } = d;
  // The same version with the same files stays as it is, its download included.
  if (s.offer?.version === version && sameFiles(s.offer.files, files))
    return s.offer;
  withdraw(d);
  const held = s.unresolved.includes(version);
  const offer: Offer = {
    id: fresh(d),
    version,
    files,
    held,
    phase: { kind: "failed", id: fresh(d), reason: "unfinished" },
  };
  s.offer = offer;
  // A version whose install was tried before waits for Try again, unless the built-in updater has
  // installed it; any other downloads at once.
  if (!held || version === s.installed) download(d, offer);
  return offer;
}

// A finished download never restarts the app by itself: the member's click does, or Automatic
// updates once the member has been away for 10 minutes and no unsent message holds attached
// files. The events that can open this are the ones that look: the half-minute look, the files'
// release, the download's end and Automatic updates turned on. It holds again once the built-in
// updater is ready, the moment the app would close (`handedOver`).
const mayRestartAlone = (d: Draft) =>
  d.s.automatic && !d.s.filesHeld && d.at.idle >= AWAY_S;

function autoInstall(d: Draft): void {
  const { s } = d;
  const offer = s.offer;
  if (
    offer?.phase.kind === "ready" &&
    automaticMay(s, offer) &&
    mayRestartAlone(d)
  )
    handOver(d, offer, offer.phase.job, "away");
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
    if (!d.s.unsupported) d.effects.push({ type: "load" });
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
    d.effects.push({ type: "cleanUp" });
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
    // Once the update is handed over, nothing changes until it has started or failed; and a file
    // that could not be read is never written over.
    if (handingOver(s) || s.run === "loading" || s.run === "unread") return;
    d.effects.push({
      type: "save",
      saved: { ...next, unresolved: s.unresolved },
    });
  },
  saved(d, { choices }) {
    const { s } = d;
    s.automatic = choices.automatic;
    // Another channel drops everything of the old one, its check included, and checks at once.
    if (choices.channel !== s.channel) {
      s.channel = choices.channel;
      withdraw(d);
      endCheck(d, false);
      startCheck(d);
    }
    autoInstall(d);
  },
  release(d, { g, result }) {
    const { s } = d;
    const check = s.check;
    if (check?.g !== g || check.candidate !== null) return;
    // An answer that did not come tells nothing, so what is on offer stays.
    if (result === "unknown") return endCheck(d, true);
    if (result === null || !isNewer(result.version, s.version)) {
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
    const offer = offerVerified(d, check.candidate, result.files);
    const phase = offer.phase;
    endCheck(d, false);
    if (phase.kind !== "failed") return;
    // Try again's check offers the same: it downloads, with the member's consent.
    if (check.retry?.offer === offer.id && check.retry.failure === phase.id)
      download(d, offer);
    // By itself, it downloads again only after a check that started after the failure.
    else if (phase.id < g && !offer.held) download(d, offer);
  },
  progress(d, { job, percent }) {
    const phase = d.s.offer?.phase;
    if (phase?.kind === "downloading" && phase.id === job)
      phase.percent = percent;
  },
  transfer(d, { job, result }) {
    const offer = d.s.offer;
    if (offer?.phase.kind !== "downloading" || offer.phase.id !== job) return;
    if (result !== "ready") {
      offer.phase = { kind: "failed", id: fresh(d), reason: result };
      d.effects.push({ type: "discard", job });
      return;
    }
    offer.phase = { kind: "ready", id: fresh(d), job };
    autoInstall(d);
  },
  // A click acts only on the action the window offers now.
  click(d, { version, action }) {
    const shown = offered(d.s);
    const offer = d.s.offer;
    if (!offer || shown?.version !== version || shown.action !== action) return;
    const phase = offer.phase;
    // A restart that would remove attached files asks first, from what the updater knows of them
    // now, whatever the window believed when it was clicked; only the question's own action
    // confirms it.
    if (phase.kind === "ready" && d.s.filesHeld)
      offer.phase = { kind: "asking", id: fresh(d), job: phase.job };
    else if (phase.kind === "ready") handOver(d, offer, phase.job, "click");
    else if (phase.kind === "asking")
      handOver(d, offer, phase.job, "confirmation");
    // Try again checks the release again first, and is used up: the failure shows under a new
    // action, which a check that fails offers again.
    else if (phase.kind === "failed" && !d.s.check) {
      offer.phase = { ...phase, id: fresh(d) };
      startCheck(d, { offer: offer.id, failure: offer.phase.id });
    }
  },
  cancel(d, { version, action }) {
    const shown = offered(d.s);
    const phase = d.s.offer?.phase;
    if (phase?.kind !== "asking" || shown?.version !== version) return;
    if (shown.action !== action) return;
    ready(d, phase.job);
  },
  // With no files held, the question has nothing left to ask: Restart to update restarts at once.
  filesHeld(d, { held }) {
    d.s.filesHeld = held;
    const phase = d.s.offer?.phase;
    if (!held && phase?.kind === "asking") ready(d, phase.job);
    autoInstall(d);
  },
  poll(d) {
    load(d);
    autoInstall(d);
  },
  // What the offer's readiness rested on changes with the installed version: a ready offer of the
  // version installed before, or of the one installed now, is worked out again, under a new action,
  // so a click on the old one does nothing and the new one leads where the installation now is.
  installed(d, { version }) {
    const { s } = d;
    if (!isNewer(version, s.version) || version === s.installed) return;
    const before = s.installed;
    s.installed = version;
    const offer = s.offer;
    const phase = offer?.phase;
    if (!offer || (phase?.kind !== "ready" && phase?.kind !== "asking")) return;
    if (offer.version !== before && offer.version !== version) return;
    d.effects.push({ type: "discard", job: phase.job });
    download(d, offer);
  },
  handedOver(d, { job, result }) {
    const { s } = d;
    const offer = s.offer;
    if (offer?.phase.kind !== "handingOver" || offer.phase.job !== job) return;
    const phase = offer.phase;
    // Ready, the built-in updater restarts the app once the files held now allow it: on the
    // member's confirmation that attached files go; on their plain click while no unsent message
    // holds files; by itself while the member is still away with no files held. Otherwise files
    // came, or the member came back, while it got ready: the app stays open, the click's restart
    // asks, as the click would have, and an automatic one waits for the member's click. The version
    // stays recorded, because the built-in updater may already have installed it where the next
    // start opens it (docs/releasing.md#installing-an-update).
    if (result === "started") {
      const closes =
        phase.by === "confirmation" ||
        (phase.by === "click" ? !s.filesHeld : mayRestartAlone(d));
      if (closes) {
        d.effects.push({ type: "restart", job });
        return;
      }
      offer.phase = {
        kind: phase.by === "click" ? "asking" : "ready",
        id: fresh(d),
        job,
      };
      return;
    }
    // Not ready, or not restarted, once recorded, the version waits for the member's Try again;
    // not recorded, nothing was tried, so nothing is held back.
    if (result === "unrecorded" && phase.added) {
      s.unresolved = s.unresolved.filter((each) => each !== offer.version);
      offer.held = false;
    }
    const reason = result === "failed" ? "install" : result;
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

/** When the check timer fires: none before start, during a check or once the update is handed over. */
export function checkDue(s: State): number | null {
  if (s.run !== "running" || s.check || handingOver(s)) return null;
  return s.deadline;
}

/**
 * Whether the shell looks every 30 seconds: while a checked download waits, with Automatic updates
 * on, for the member to be away, and while `updates.json` could not be read.
 */
export const polls = (s: State) =>
  s.run === "unread" ||
  (s.offer?.phase.kind === "ready" && automaticMay(s, s.offer));

/**
 * The version and action the window offers now: none while it starts. A check under way changes
 * none: a ready download keeps its Restart to update, as the rail shows it, and Try again only
 * checks, which a check under way already does.
 */
function offered(s: State): { version: string; action: number } | null {
  if (s.run !== "running") return null;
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
    case "downloading":
      return { state: "downloading", version, percent: phase.percent };
    case "ready":
      // A version still recorded waits for the member's click even with Automatic updates on, as
      // after Try again, unless the built-in updater installed it, as when the member's return held
      // its restart back: then only the restart is left, which Automatic updates may make.
      return {
        state: "ready",
        version,
        action: phase.id,
        installsWhenAway: automaticMay(s, offer),
      };
    case "asking":
      return { state: "asking", version, action: phase.id };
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
    unsupported: s.unsupported,
    channel: s.channel,
    automatic: s.automatic,
    checking:
      s.check !== null ||
      (!s.unsupported && (s.run === "loading" || s.run === "cleaning")),
    filesHeld: s.filesHeld,
    status: status(s),
  };
}
