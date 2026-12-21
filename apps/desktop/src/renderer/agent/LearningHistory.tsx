import type { ClientResult, LearningChange } from "@yourterms/protocol";
import { useId, useRef, useState } from "react";
import { ChevronDownIcon } from "../icons.tsx";
import { secondaryButton } from "../look.ts";
import { t } from "../messages.ts";
import type { AgentMenu } from "../runner/agentMenu.ts";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import { LoadState, useLoad } from "./tabParts.tsx";

type HistoryProps = {
  menu: AgentMenu;
  agentId: string;
  ready: boolean;
  /** A draft in Memory survives switching to this tab. */
  dirty: boolean;
};

// Each save is one change, even when it affected both memory and skills.
export function LearningHistory(props: HistoryProps) {
  const { agentId, menu, ready } = props;
  const [page, setPage] = useState<ClientResult<"learning/list">>();
  const [loading, setLoading] = useState(true);
  const load = useLoad(async () => {
    setLoading(true);
    const result = await menu.learningPage(agentId, page?.next ?? undefined);
    setLoading(false);
    if (typeof result === "string") return result;
    setPage({
      changes: [...(page?.changes ?? []), ...result.changes],
      next: result.next,
    });
    return null;
  }, agentId);

  if (!page) return <LoadState load={load} label="learning.loading" />;
  if (!page.changes.length)
    return <p className="text-fg-2">{t("learning.empty")}</p>;
  return (
    <div className="grid min-w-0 gap-4">
      <p className="text-fg-2">{t("learning.description")}</p>
      <ol className="min-w-0 divide-y divide-line">
        {page.changes.map((change) => (
          <Change key={change.id} {...props} change={change} />
        ))}
      </ol>
      {page.next !== null &&
        (loading || load.error ? (
          <LoadState load={load} label="learning.loading" />
        ) : (
          <button
            type="button"
            className={`${secondaryButton} justify-self-start`}
            aria-disabled={!ready}
            onClick={() => ready && load.retry()}
          >
            {t("learning.more")}
          </button>
        ))}
    </div>
  );
}

function Change({
  change,
  agentId,
  menu,
  ready,
  dirty,
}: HistoryProps & { change: LearningChange }) {
  const id = useId();
  const row = useRef<HTMLButtonElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [undone, setUndone] = useState(change.undone);
  const memory = change.files.some(({ path }) => path.startsWith("memory/"));
  const skills = new Set(
    change.files
      .filter(({ path }) => path.startsWith("skills/"))
      .map(({ path }) => path.split("/")[1]),
  );
  const [skill] = skills;
  const title = memory
    ? t(skills.size ? "learning.both" : "memory.tab")
    : skills.size === 1 && skill
      ? t("learning.skill", { name: skill })
      : t("skills.tab");
  const when = new Date(change.at).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const blocked = dirty && memory;

  return (
    <li className="py-1">
      <button
        ref={row}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className="control flex w-full items-center gap-2 rounded-row px-2 py-2 text-start hover:bg-hover focus-visible:-outline-offset-2"
        onClick={() => setOpen(!open)}
      >
        <span
          className={`flex-none text-fg-2 transition-transform duration-150 ${open ? "" : "-rotate-90"}`}
        >
          <ChevronDownIcon />
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate font-medium">{title}</span>
          <span className="text-fg-2 text-small tabular-nums">
            {t(change.automatic ? "learning.automatic" : "learning.requested", {
              when,
            })}
          </span>
        </span>
        <span className="text-fg-2 text-ui">
          {undone && t("learning.undone")}
        </span>
      </button>
      {open && (
        <div id={id} className="@container grid min-w-0 gap-4 px-2 pt-2 pb-3">
          {change.files.map(({ path, before, after }) => (
            <div key={path} className="grid min-w-0 gap-2">
              <p className="select-text font-medium [overflow-wrap:anywhere]">
                {path}
              </p>
              <dl className="grid min-w-0 gap-2 @2xl:grid-cols-2">
                <Preview label={t("learning.before")} value={before} />
                <Preview label={t("learning.after")} value={after} />
              </dl>
            </div>
          ))}
          {!undone && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                ref={undo}
                className={secondaryButton}
                aria-disabled={!ready || blocked}
                aria-describedby={blocked ? `${id}-draft` : undefined}
                onClick={() => ready && !blocked && setConfirming(true)}
              >
                {t("learning.undo")}
              </button>
              {blocked && (
                <p id={`${id}-draft`} className="text-fg-2 text-ui">
                  {t("learning.dirty")}
                </p>
              )}
            </div>
          )}
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={t("learning.title", { when })}
            description={t("learning.effect")}
            cancel="learning.keep"
            confirm="learning.confirm"
            working="learning.working"
            danger
            onConfirm={async () => {
              if (!ready) return "host.notConnected";
              if (blocked) return "learning.dirty";
              const failed = await menu.undoLearning(agentId, change.id);
              if (!failed) setUndone(true);
              return failed;
            }}
            returnFocus={undo}
            afterConfirm={() => row.current}
          />
        </div>
      )}
    </li>
  );
}

function Preview({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="grid min-w-0 gap-1">
      <dt className="font-semibold text-fg-2 text-small">{label}</dt>
      <dd className="max-h-44 select-text overflow-y-auto whitespace-pre-wrap rounded-lg bg-sunk px-3 py-2 [overflow-wrap:anywhere]">
        {value || (
          <span className="text-fg-3 text-ui">
            {t(value === null ? "learning.absent" : "learning.emptyFile")}
          </span>
        )}
      </dd>
    </div>
  );
}
