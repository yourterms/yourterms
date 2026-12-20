import { type AgentColor, agentColor } from "@yourterms/protocol";
import { type ReactNode, useId } from "react";
import { ErrorIcon, PersonIcon } from "./icons.tsx";
import { type MessageKey, t } from "./messages.ts";

const tints: Record<AgentColor, string> = {
  amber: "bg-agent-amber text-on-agent-amber",
  iris: "bg-agent-iris text-on-agent-iris",
  olive: "bg-agent-olive text-on-agent-olive",
  berry: "bg-agent-berry text-on-agent-berry",
  teal: "bg-agent-teal text-on-agent-teal",
  clay: "bg-agent-clay text-on-agent-clay",
  violet: "bg-agent-violet text-on-agent-violet",
  lime: "bg-agent-lime text-on-agent-lime",
  rose: "bg-agent-rose text-on-agent-rose",
  sea: "bg-agent-sea text-on-agent-sea",
  stone: "bg-agent-stone text-on-agent-stone",
  orchid: "bg-agent-orchid text-on-agent-orchid",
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

const shapes = { person: "rounded-full", agent: "rounded-md" };
const sizes = {
  xs: "size-5",
  sm: "size-6",
  md: "size-7",
  lg: "size-12",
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

// Shapes distinguish the participants at a glance. Where their names head content,
// AgentLabel spells out the role too. A person without a name uses the person icon on stone.
export function Avatar({
  name,
  color,
  kind,
  size = "sm",
}: {
  name: string;
  color: AgentColor;
  kind: AvatarKind;
  size?: AvatarSize;
}) {
  const initials = initialsOf(name);
  const nameless = kind === "person" && initials === "";
  // Two wide initials at 12 px would spill out of a 20 px search result avatar.
  const type =
    kind === "person" || size === "xs" ? "text-initials" : "text-small";
  return (
    <span
      aria-hidden="true"
      className={`grid flex-none place-items-center whitespace-nowrap font-semibold leading-none ${tints[nameless ? "stone" : color]} ${type} ${shapes[kind]} ${sizes[size]}`}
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
      <legend className="mb-1 font-medium">{t("agent.color")}</legend>
      <div className="grid w-fit grid-cols-6 gap-2">
        {agentColor.options.map((option) => (
          <label
            key={option}
            title={t(colorNames[option])}
            className={`relative size-7 ${tints[option]} ${shapes[kind]} has-checked:focus-ring has-focus-visible:focus-ring`}
          >
            <input
              type="radio"
              name={group}
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
              aria-label={t(colorNames[option])}
              className="absolute inset-0 size-full opacity-0"
            />
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The role beside a name where people and agents appear together. */
export function AgentLabel() {
  return (
    <span className="flex-none font-medium text-fg-2 text-small">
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
      className={`flex items-start gap-1 text-ui [&>svg]:mt-px ${problem ? "text-error-fg" : "text-fg-3"}`}
    >
      {problem && <ErrorIcon />}
      {problem === "blank" ? t("name.blank") : children}
    </span>
  );
}
