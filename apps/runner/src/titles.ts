// Thread titles, as Hermes makes them: a thread on a message shows the first line of its first
// message at once (`titleOf`), then one call to its provider's small model, or the agent's own,
// with the least thinking it takes (`leastEffort`), names it from that message. Only a
// placeholder, that first line or "Greeting", is replaced, on the member's next two messages at
// most; a made title stays, and the member's rename always wins.
// How it ships is in the runner's README, "Thread titles".
import type { Language } from "@yourterms/protocol";
import { streamText } from "ai";
import { leastEffort } from "./catalogue.ts";
import { config } from "./config.ts";
import type { ConfiguredModel } from "./counting.ts";
import { patient } from "./model-call.ts";
import { outsideContent } from "./prompt.ts";
import type { Clock, Models } from "./runner.ts";

/** The model's title for small talk, which stays a placeholder a later message may replace. */
export const GREETING = "Greeting";

/** The title the member sees for `GREETING` in the language they fixed in the app. */
export const GREETINGS: Record<Language, string> = {
  en: GREETING,
  nl: "Begroeting",
  fr: "Salutations",
};

/**
 * How many of the member's messages a title is asked from at most: the thread's first and the next
 * two to join it, however each joined (sent, queued or steered).
 */
export const TITLE_TRIES = 3;

/** The most characters of each message the title call is sent, as Hermes's. */
const INPUT_CHARACTERS = 1000;

/** The most words of a title the prompt asks for, and the fewest but for `GREETING`. */
const MOST_WORDS = 6;
const FEWEST_WORDS = 3;

/**
 * The model a thread's title is made with: its route's small model (`config.titleModels`) when the
 * runner offers it, else the model of the turn that sent the message.
 */
export function titleModelOf(model: ConfiguredModel, models: Models): string {
  const small =
    config.titleModels[model.provider.id as keyof typeof config.titleModels];
  return models.list.some(({ id }) => id === small) ? small : model.id;
}

/**
 * What the title call is sent: the message the thread replies to, when there is one, then the
 * member's message, each cut at 1,000 characters and wrapped as outside content, so neither can
 * end its wrapper or pass for the prompt's own words (`outsideContent`).
 */
function titleInput(repliedTo: string | null, message: string): string {
  return [
    ...(repliedTo === null
      ? []
      : [outsideContent("the message replied to", cut(repliedTo))]),
    outsideContent("the user's message", cut(message)),
  ].join("\n\n");
}

const cut = (text: string) => text.trim().slice(0, INPUT_CHARACTERS);

/** A word that ends with a full stop and is no sentence's end: "Ltd.", "S.A.", "nr.". */
const ABBREVIATION =
  /^((\p{L}\.){2,}|(ltd|inc|co|corp|bros|jr|sr|st|dr|mr|mrs|ms|nr|no|vs|etc|bv|nv|sa|srl|sprl|bvba|vzw|asbl|gmbh)\.)$/iu;

/** A verb that makes a statement of the words around it, as an answer's, in English, Dutch and French. */
const STATEMENT_VERB =
  /^(is|are|was|were|has|have|had|been|did|does|zijn|waren|heb|hebt|heeft|hebben|werd|wordt|worden|est|sont|était|étaient|ont|été|sera|seront|suis)$/iu;

/** The words of a title, so punctuation alone is none. */
const wordsOf = (text: string) =>
  text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));

/** `text` as a comparison takes it: its words, lower case, without their punctuation. */
const plain = (text: string) =>
  wordsOf(text)
    .map((word) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""))
    .join(" ");

/**
 * The model's reply as a title, or null when it is none, so the placeholder stays. A title is one
 * line (no line break of any kind, Unicode's separators included) of 3 to 6 words, a word being
 * what holds a letter or digit, or `GREETING`, at most 80 characters, with no tag and no closing
 * punctuation but an abbreviation's full stop. A reply shaped like an answer, a request or an echo
 * is none: two sentences (a `.`, `!` or `?` before a space, but an abbreviation's), a statement
 * (with "is", "was", "has" and their Dutch and French kin), one that opens with "I" or "we" in
 * English, Dutch or French or with a request ("please", "can you", "kun je", "peux-tu"), one in the
 * words of a sentence of a message it was made from (`sources`), and one that echoes the input's
 * wrapper. A message's line that is no sentence, such as "Acme VAT return", may be its title.
 * Quotes around it and a "Title:" prefix are dropped.
 */
export function titleFrom(
  reply: string,
  sources: string[] = [],
): string | null {
  if (/[\n\r\v\f\u0085\u2028\u2029]/.test(reply.trim())) return null;
  const title = reply
    .trim()
    .replace(/^["'`“‘«]+|["'`”’»]+$/g, "")
    .replace(/^title:\s*/i, "")
    .trim();
  if (title === GREETING) return title;
  const tokens = title.split(/\s+/);
  const words = wordsOf(title);
  const first = (tokens[0] ?? "").toLowerCase().replace(/’/g, "'");
  const ends = (token: string, at: number) =>
    /[!?]$/.test(token) ||
    (/\.$/.test(token) && !ABBREVIATION.test(token)) ||
    (at === tokens.length - 1 && /[,;:]$/.test(token));
  if (
    words.length < FEWEST_WORDS ||
    words.length > MOST_WORDS ||
    title.length > 80 ||
    tokens.some(ends) ||
    words.some((word) =>
      STATEMENT_VERB.test(word.replace(/[^\p{L}\p{N}]+/gu, "")),
    ) ||
    /^(i|i'.+|we|we'.+|ik|wij|je|j'.+|nous)$/.test(first) ||
    /^(please|kindly|graag|svp|merci)\b|^(can|could|would|will) (you|u)\b|^(kun|kunt|wil|zou) (je|jij|u)\b|^(peux|pouvez|pourrais|pourriez)[- ](tu|vous)\b/iu.test(
      title,
    ) ||
    sources.some((source) =>
      source
        .split(/\n|(?<=[.!?])\s+/)
        .some((line) => /[.!?]\s*$/.test(line) && plain(line) === plain(title)),
    ) ||
    /<\/?[a-z_]+|outside_content/i.test(title)
  )
    return null;
  return title;
}

/**
 * Asks `modelId` for a thread's title from the member's `message`, after the message the thread
 * replies to (`repliedTo`) when it is given (`titleInput`), with the prompt `prompt`, the least thinking the model takes (`leastEffort`);
 * resolves the model's reply, why it finished and the title, null when the reply is none
 * (`titleFrom`, which also refuses either message's own words) or was cut off before its end.
 * `fresh` is asked before each attempt, so a source deleted meanwhile ends the call unsent
 * (`StaleRequest`); `signal` aborts it. A failed call rejects.
 */
export async function makeTitle({
  models,
  modelId,
  prompt,
  repliedTo,
  message,
  cacheKey,
  clock,
  fresh,
  signal,
}: {
  models: Models;
  modelId: string;
  prompt: string;
  repliedTo: string | null;
  message: string;
  cacheKey: string;
  clock: Clock;
  fresh: () => boolean;
  signal: AbortSignal;
}): Promise<{ reply: string; finish: string; title: string | null }> {
  const result = streamText({
    model: patient(models.languageModel(modelId, cacheKey), {
      retries: 2,
      clock,
      fresh,
    }),
    maxRetries: 0,
    instructions: prompt,
    prompt: titleInput(repliedTo, message),
    reasoning: leastEffort(models.list.find(({ id }) => id === modelId)),
    // Room for a model that reasons despite being asked not to, as Hermes's.
    maxOutputTokens: 512,
    abortSignal: signal,
    onError: () => {},
  });
  const [reply, finish] = await Promise.all([result.text, result.finishReason]);
  const sources = [message, ...(repliedTo === null ? [] : [repliedTo])];
  return {
    reply,
    finish,
    title: finish === "stop" ? titleFrom(reply, sources) : null,
  };
}
