import type { Agent } from "@yourterms/protocol";
import { Avatar } from "../Avatar.tsx";
import { type MessageKey, t } from "../messages.ts";

const starters: MessageKey[] = [
  "starter.whatYouDo",
  "starter.planWeek",
  "starter.draftEmail",
  "starter.research",
];

// An empty chat's starter choices, as a new Grok Bot greets with a card of lettered
// choices: the agent's avatar and a question, then A to D, each sending its words as the
// member's first message. They grey out while the message box holds something else, and wait
// while a message cannot be sent.
export function Starters({
  agent,
  draft,
  ready,
  onChoose,
}: {
  agent: Agent;
  draft: string;
  /** A message can be sent now. */
  ready: boolean;
  onChoose: (text: string) => void;
}) {
  const typing = draft.trim() !== "";
  return (
    <section
      aria-labelledby="starters-title"
      className="grid justify-items-start gap-3"
    >
      <div className="flex items-center gap-2.5">
        <Avatar name={agent.name} color={agent.color} kind="agent" />
        <h2
          id="starters-title"
          className="font-black font-display text-h2 tracking-[-0.01em]"
        >
          {t("starter.title", { name: agent.name })}
        </h2>
      </div>
      <ol className="grid w-full max-w-[520px] gap-1 rounded-xl border border-line bg-card p-1.5">
        {starters.map((key, index) => (
          <li key={key}>
            <button
              type="button"
              aria-disabled={!ready || typing}
              onClick={() => ready && !typing && onChoose(t(key))}
              className="control flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-start text-body hover:bg-hover aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent"
            >
              <span
                aria-hidden="true"
                className="grid size-6 flex-none place-items-center rounded-md border border-line-strong font-medium text-fg-2 text-small"
              >
                {String.fromCharCode(65 + index)}
              </span>
              {t(key)}
            </button>
          </li>
        ))}
      </ol>
      <p className="text-fg-2 text-small">{t("starter.hint")}</p>
    </section>
  );
}
