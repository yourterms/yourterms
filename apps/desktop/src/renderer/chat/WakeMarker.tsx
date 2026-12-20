import { useState } from "react";
import { BackgroundIcon } from "../icons.tsx";
import { t } from "../messages.ts";
import { SystemLine } from "./SystemLine.tsx";
import { TaskLine } from "./Tasks.tsx";
import { type AgentTurns, systemTools } from "./Turn.tsx";
import { type WakeMark, wakeWords } from "./wakes.ts";

// A wake's system line (`wakes.ts` says when one shows and what it says): its
// icon in the avatar's gutter, what came kept whole and the rest cut first, the clock time of the
// wake; for several events a button that opens to their task lines, and how many are on a page
// not loaded yet, as OpenClaw's "Resumed · … · 3 sessions" rule opens to what it waited on. It has
// a message's toolbar, as every system line (`systemTools`), Continue in thread on its anchor.
export function WakeMarker({
  mark,
  agent,
}: {
  mark: WakeMark;
  agent: AgentTurns;
}) {
  const [open, setOpen] = useState(false);
  const { lead, rest } = wakeWords(mark);
  const several = mark.events.length + mark.missing > 1;
  return (
    <SystemLine
      icon={<BackgroundIcon />}
      at={mark.at}
      {...systemTools(agent, mark.anchor, `${lead} ${rest}`)}
      onOpen={several ? () => setOpen(!open) : undefined}
      expanded={several ? open : undefined}
      details={
        several &&
        open && (
          <div className="grid gap-1 border-line-strong border-s-2 ps-2.5">
            {mark.events.map((item) => (
              <TaskLine key={item.id} item={item} work={agent.tasks} />
            ))}
            {mark.missing > 0 && (
              <p className="py-1 text-fg-2 text-small">
                {t("wake.earlier", { n: String(mark.missing) })}
              </p>
            )}
          </div>
        )
      }
    >
      <span className="max-w-[60%] flex-none truncate">{lead}</span>
      <span className="min-w-0 truncate">{rest}</span>
    </SystemLine>
  );
}
