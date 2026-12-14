import { type AgentColor, agentColor } from "@yourterms/protocol";
import { type ReactNode, useId } from "react";
import { ErrorIcon } from "./icons.tsx";
import { type MessageKey, t } from "./messages.ts";

const fills: Record<AgentColor, string> = {
  amber: "bg-agent-amber",
  iris: "bg-agent-iris",
  olive: "bg-agent-olive",
  berry: "bg-agent-berry",
  teal: "bg-agent-teal",
  clay: "bg-agent-clay",
  violet: "bg-agent-violet",
  lime: "bg-agent-lime",
  rose: "bg-agent-rose",
  sea: "bg-agent-sea",
  stone: "bg-agent-stone",
  orchid: "bg-agent-orchid",
};

const colorNames: Record<AgentColor, MessageKey> = {
  amber: "agent.colorAmber",
  iris: "agent.colorIris",
  olive: "agent.colorOlive",
  berry: "agent.colorBerry",
  teal: "agent.colorTeal",
  clay: "agent.colorClay",
  violet: "agent.colorViolet",
  lime: "agent.colorLime",
  rose: "agent.colorRose",
  sea: "agent.colorSea",
  stone: "agent.colorStone",
  orchid: "agent.colorOrchid",
};

// Each size with its initials' type and, for an agent, Primer's small corners: 3 px at 20 and 24,
// 5 px at 32, 6 px at 48, so the square reads as square beside a person's circle.
const sizes = {
  xs: { box: "size-5 text-initials", corners: "rounded-[3px]" },
  sm: { box: "size-6 text-initials", corners: "rounded-[3px]" },
  md: { box: "size-8 text-small", corners: "rounded-[5px]" },
  lg: { box: "size-12 text-h2", corners: "rounded-[6px]" },
};

export type AvatarSize = keyof typeof sizes;

/** Whom an avatar stands for: a person is a circle, an agent a rounded square. */
export type AvatarKind = "person" | "agent";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * A name's initials, as Fluent and ChatGPT draw them: the first letter or digit of the first and of
 * the last word that has one, upper-cased in `locale` (kept as it is when that makes it two
 * letters, as ß), one for a single such word; a name without any letter or digit gives its first
 * grapheme as it is, such as an emoji.
 */
export function initialsOf(name: string, locale?: string): string {
  const initials = name
    .trim()
    .split(/\s+/)
    .flatMap((word) => {
      for (const { segment } of segmenter.segment(word))
        if (/^[\p{L}\p{N}]/u.test(segment)) return [segment];
      return [];
    });
  const first = initials[0];
  if (first === undefined)
    return [...segmenter.segment(name.trim())][0]?.segment ?? "";
  const chosen = initials.length > 1 ? [first, initials.at(-1) ?? ""] : [first];
  return chosen
    .map((initial) => {
      const upper = initial.toLocaleUpperCase(locale);
      return [...segmenter.segment(upper)].length === 1 ? upper : initial;
    })
    .join("");
}

// The avatar of a person or an agent, one drawing for both: the initials of the name in ink on the
// colour, a circle for a person and a rounded square for an agent, as GitHub's Primer tells people
// from bots; where a name heads content, `AgentLabel` says it in words too. It shows no status:
// the row beside it says what the agent is doing. A person without a name shows the person icon
// on stone.
export function Avatar({
  name,
  color,
  kind,
  size = "md",
}: {
  name: string;
  color: AgentColor;
  kind: AvatarKind;
  size?: AvatarSize;
}) {
  const initials = initialsOf(name);
  const nameless = kind === "person" && initials === "";
  const shape = kind === "person" ? "rounded-full" : sizes[size].corners;
  return (
    <span
      aria-hidden="true"
      className={`grid flex-none place-items-center font-semibold text-agent-letter leading-none ${nameless ? fills.stone : fills[color]} ${shape} ${sizes[size].box}`}
    >
      {nameless ? <PersonIcon /> : initials}
    </span>
  );
}

/**
 * The choice of an avatar's colour: the twelve as 28 px swatches of the avatar's shape in two
 * rows of six, in the order new agents take them, each a radio named by its colour, the chosen one
 * ringed in the focus ring's accent.
 */
export function ColorChoice({
  value,
  onChange,
  kind,
}: {
  value: AgentColor;
  onChange: (color: AgentColor) => void;
  kind: AvatarKind;
}) {
  const group = useId();
  return (
    <fieldset>
      <legend className="mb-1.5 font-medium">{t("agent.color")}</legend>
      <div className="grid w-fit grid-cols-6 gap-2">
        {agentColor.options.map((option) => (
          <label
            key={option}
            title={t(colorNames[option])}
            className={`size-7 ${fills[option]} ${kind === "person" ? "rounded-full" : "rounded-[5px]"} has-checked:focus-ring has-focus-visible:focus-ring`}
          >
            <input
              type="radio"
              name={group}
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
              aria-label={t(colorNames[option])}
              className="sr-only"
            />
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * "Agent" after an agent's name wherever the name heads content: a message, a search result's
 * sender, an Activity row, the chat's heading and the thread pane's (as GitHub's Bot label after
 * a bot's name, outlined). Not in list rows and chips, where the square avatar says it.
 */
export function AgentLabel() {
  return (
    <span className="inline-flex h-4 flex-none items-center rounded-full border border-line-strong px-[5px] font-semibold text-fg-2 text-label">
      {t("agent.label")}
    </span>
  );
}

/** What is wrong with a name typed: over its limit, or cleared once edited; null when nothing. */
export type NameProblem = "long" | "blank" | null;

/** A name's problem from its length in graphemes, its limit, and whether the member edited it. */
export function nameProblem(
  length: number,
  limit: number,
  edited: boolean,
): NameProblem {
  if (length > limit) return "long";
  return length === 0 && edited ? "blank" : null;
}

/** A name's limit: 1 to 64 graphemes, an agent's (the protocol's `agent/create`) and the member's. */
const NAME_GRAPHEMES = 64;

/** Whether a typed name, trimmed, can be saved, and what is wrong with it (`nameProblem`). */
export function nameCheck(
  name: string,
  edited: boolean,
): { valid: boolean; problem: NameProblem } {
  const length = [...segmenter.segment(name.trim())].length;
  return {
    valid: length > 0 && length <= NAME_GRAPHEMES,
    problem: nameProblem(length, NAME_GRAPHEMES, edited),
  };
}

/**
 * A name field's hint, which turns into its error, in the error ink with the error mark, once the
 * name is over its limit, or says Enter a name once an edited name is cleared (Slack's modal
 * errors under the input).
 */
export function NameHint({
  id,
  problem,
  children,
}: {
  id: string;
  problem: NameProblem;
  children: ReactNode;
}) {
  return (
    <span
      id={id}
      className={`flex items-start gap-1.5 text-small [&>svg]:mt-px [&>svg]:size-3.5 ${problem ? "text-error-fg" : "text-fg-2"}`}
    >
      {problem && <ErrorIcon />}
      {problem === "blank" ? t("name.blank") : children}
    </span>
  );
}

// A head and shoulders in ink, at about half the avatar's size.
function PersonIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="size-1/2 fill-none stroke-current stroke-2 [stroke-linecap:round]"
    >
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </svg>
  );
}
