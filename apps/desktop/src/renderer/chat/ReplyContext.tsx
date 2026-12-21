import * as Dialog from "@radix-ui/react-dialog";
import type { Agent, ContextCall, ContextPart } from "@yourterms/protocol";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { IconButton } from "../IconButton.tsx";
import { ChevronDownIcon, CloseIcon, Spinner } from "../icons.tsx";
import { dialogOverlay, secondaryButton } from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";
import type { OpenThread } from "../runner/projection.ts";
import type { RunnerState, RunnerStore } from "../runner/store.ts";
import { useStable } from "../useStable.ts";
import { formatSize } from "./Files.tsx";

// A reply can include material from another thread. Discard the whole inspection, including
// reads in flight, on deletion or a reconnect that may have missed one.
type Inspection = Pick<RunnerState, "deleted" | "gone" | "readies"> & {
  sourceErasures: number | undefined;
  activeTurn: string | null | undefined;
  threadId: string;
  load: ReturnType<RunnerStore["replyCalls"]>;
  opener: HTMLElement | null;
};

export function useInspection(
  store: RunnerStore,
  state: RunnerState,
  agent: Agent,
  thread: OpenThread | null,
) {
  const { connection, deleted, gone, readies } = state;
  const sourceErasures = state.sourceErasures[agent.id];
  const [target, setTarget] = useState<Inspection | null>(null);
  const available =
    thread?.turns.length &&
    connection.state === "ready" &&
    connection.runner.capabilities?.includes("contextInspection");
  const open = useStable((opener: HTMLElement | null, turnId?: string) => {
    if (thread)
      setTarget({
        threadId: thread.threadId,
        load: store.replyCalls(thread.threadId, turnId),
        opener,
        sourceErasures,
        activeTurn: turnId ? null : thread.thread?.activeTurnId,
        deleted,
        gone,
        readies,
      });
  });
  if (
    target &&
    (!available ||
      target.threadId !== thread?.threadId ||
      target.sourceErasures !== sourceErasures ||
      target.deleted !== deleted ||
      target.gone !== gone ||
      target.readies !== readies)
  )
    setTarget(null);
  return {
    open: available ? open : undefined,
    dialog: target && (
      <Dialog.Root open onOpenChange={() => setTarget(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className={`${dialogOverlay} z-50`} />
          <Dialog.Content
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              target.opener?.focus({ preventScroll: true });
            }}
            className="dialog-panel flex h-fit max-w-[680px] flex-col"
          >
            <div className="border-line border-b px-5 pt-4 pb-3 max-[320px]:px-2">
              <div className="flex items-center justify-between gap-2">
                <Dialog.Title className="title">
                  {t("inspect.title")}
                </Dialog.Title>
                <Dialog.Close asChild>
                  <IconButton label={t("dialog.close")}>
                    <CloseIcon />
                  </IconButton>
                </Dialog.Close>
              </div>
              <Dialog.Description className="text-fg-2 text-ui">
                {t("inspect.description")}
              </Dialog.Description>
            </div>
            <div className="min-h-0 overflow-y-auto p-4 text-body tabular-nums max-[320px]:px-2 short:flex-none">
              {/* Refresh a reply opened in progress once it ends. Other turns leave its pages alone. */}
              <Page<ContextCall>
                key={
                  target.activeTurn &&
                  target.activeTurn === thread?.thread?.activeTurnId
                    ? "live"
                    : "settled"
                }
                empty="inspect.noCalls"
                load={target.load}
              >
                {(calls) => (
                  <Calls
                    calls={calls}
                    store={store}
                    threadId={target.threadId}
                  />
                )}
              </Page>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    ),
  };
}

// Keep only the current page and the cursors for going back. One request can include
// many pages of private text. Closing a disclosure drops its pages and any late answer.
type Rows<T> = { rows: T[]; next: number | null };
function Page<T>({
  load,
  empty,
  children,
}: {
  load: (cursor?: number) => Promise<Rows<T> | MessageKey>;
  empty: MessageKey;
  children: (rows: T[]) => ReactNode;
}) {
  const [cursors, setCursors] = useState<number[]>([]);
  const [page, setPage] = useState<Rows<T> | MessageKey | null>(null);
  const read = useStable(load);
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let closed = false;
    void read(cursors.at(-1)).then((result) => {
      if (!closed) setPage(result);
    });
    return () => {
      closed = true;
    };
  }, [cursors, read]);
  function go(to: number[]) {
    setCursors(to);
    setPage(null);
    top.current?.focus();
    top.current?.scrollIntoView({ block: "start" });
  }
  const next = page && typeof page !== "string" ? page.next : null;
  return (
    <div ref={top} tabIndex={-1} className="outline-none">
      {page === null ? (
        <p role="status" className="flex items-center gap-2 text-fg-2">
          <Spinner />
          {t("inspect.loading")}
        </p>
      ) : page === "host.notFound" ||
        (typeof page !== "string" && !page.rows.length) ? (
        <p role="status" className="text-fg-2">
          {t(empty)}
        </p>
      ) : typeof page === "string" ? (
        <>
          <Problem title="inspect.error" reason={page} />
          <button
            type="button"
            className={`${secondaryButton} mt-2`}
            onClick={() => go([...cursors])}
          >
            {t("runner.tryAgain")}
          </button>
        </>
      ) : (
        children(page.rows)
      )}
      {page && (cursors.length > 0 || next !== null) && (
        <div className="mt-3 flex flex-wrap justify-between gap-2">
          {cursors.length > 0 && (
            <button
              type="button"
              className={secondaryButton}
              onClick={() => go(cursors.slice(0, -1))}
            >
              {t("inspect.previous")}
            </button>
          )}
          {next !== null && (
            <button
              type="button"
              className={`${secondaryButton} ms-auto`}
              onClick={() => go([...cursors, next])}
            >
              {t("inspect.next")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const when = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
  hourCycle: "h23",
});
const number = new Intl.NumberFormat();

function Calls({
  calls,
  store,
  threadId,
}: {
  calls: ContextCall[];
  store: RunnerStore;
  threadId: string;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  return (
    <ol className="grid gap-1">
      {calls.map((call) => {
        const open = selected === call.id;
        return (
          <li key={call.id} className="min-w-0">
            <button
              type="button"
              className="control flex w-full flex-wrap items-center gap-2 rounded-row p-2 text-start hover:bg-hover aria-expanded:bg-selected [&>svg]:size-4 [&>svg]:flex-none aria-expanded:[&>svg]:rotate-0 [&>svg]:-rotate-90"
              aria-expanded={open}
              onClick={() => setSelected(open ? null : call.id)}
            >
              <ChevronDownIcon />
              <span className="grid min-w-0 flex-1 max-[320px]:basis-2/3">
                <span className="truncate font-medium">
                  {t(`inspect.call.${call.kind}`)} · {call.requested.model}
                </span>
                <span className="text-fg-2 text-small">
                  {when.format(call.startedAt)} · {formatSize(call.bytes)}
                </span>
              </span>
              <span className="grid text-end text-fg-2 text-small">
                {t(`inspect.status.${call.status}`)}
                {call.durationMs !== null && (
                  <span>
                    {call.durationMs < 1000
                      ? t("inspect.milliseconds", {
                          duration: number.format(call.durationMs),
                        })
                      : t("inspect.seconds", {
                          duration: number.format(call.durationMs / 1000),
                        })}
                  </span>
                )}
              </span>
            </button>
            {open && (
              <div className="grid select-text grid-cols-[minmax(0,1fr)] gap-4 px-2 py-4">
                <CallDetails call={call} />
                <div>
                  <h3 className="mb-1 font-semibold">{t("inspect.parts")}</h3>
                  <Page<ContextPart>
                    empty="inspect.noParts"
                    load={(after) =>
                      store.callParts({ threadId, callId: call.id, after })
                    }
                  >
                    {(parts) =>
                      parts.map((part, index) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: the same source can occur several times in one fixed request
                        <Source key={index} part={part} />
                      ))
                    }
                  </Page>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function CallDetails({ call }: { call: ContextCall }) {
  const unknown = t("inspect.unknown");
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full min-w-64 table-fixed text-start text-ui [overflow-wrap:anywhere] [&_td]:pe-2 [&_td]:py-1 [&_th]:pe-2 [&_th]:text-start [&_th]:font-medium">
          <thead>
            <tr className="border-line border-b text-fg-2">
              <th scope="col" />
              <th scope="col">{t("inspect.requested")}</th>
              <th scope="col">{t("inspect.confirmed")}</th>
            </tr>
          </thead>
          <tbody>
            {(["provider", "model", "effort"] as const).map((field) => (
              <tr key={field}>
                <th scope="row">{t(`inspect.${field}`)}</th>
                <td>{call.requested[field] ?? t("inspect.default")}</td>
                <td>{call.confirmed[field] ?? unknown}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <h3 className="font-semibold">{t("inspect.tokens")}</h3>
        <dl className="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(96px,100%),1fr))] gap-2 text-ui">
          {(
            [
              "inputTokens",
              "outputTokens",
              "reasoningTokens",
              "cacheRead",
              "cacheWrite",
            ] as const
          ).map((metric) => (
            <div key={metric}>
              <dt className="text-fg-2">{t(`inspect.${metric}`)}</dt>
              <dd>
                {call[metric] === null ? unknown : number.format(call[metric])}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </>
  );
}

function Source({ part }: { part: ContextPart }) {
  const row = (
    <>
      <span
        className={`min-w-0 flex-1 max-[320px]:basis-2/3 ${part.kind === "history" ? "truncate" : "[overflow-wrap:anywhere]"}`}
      >
        <span className="font-medium">{t(`inspect.part.${part.kind}`)}</span> ·{" "}
        {part.source}
        {part.kind === "history" && part.text && (
          <span className="text-fg-3 group-open:hidden">
            {" "}
            · {part.text.slice(0, 100)}
            {part.text.length > 100 && "…"}
          </span>
        )}
      </span>
      <span className="text-end text-fg-2 text-small">
        {formatSize(part.bytes)}
      </span>
    </>
  );
  if (part.text === null)
    return (
      <div className="flex min-h-8 flex-wrap items-center gap-2 px-2 py-1 text-ui">
        {row}
        <span className="text-fg-3 text-small">{t("inspect.unavailable")}</span>
      </div>
    );
  return (
    <details className="group">
      <summary className="control flex min-h-8 flex-wrap items-center gap-2 rounded-row px-2 py-1 text-ui hover:bg-hover [&>svg]:size-4 [&>svg]:flex-none [&>svg]:-rotate-90 group-open:[&>svg]:rotate-0">
        <ChevronDownIcon />
        {row}
      </summary>
      <pre className="mb-2 whitespace-pre-wrap rounded-lg bg-sunk p-3 font-mono text-ui [overflow-wrap:anywhere]">
        {part.text}
      </pre>
    </details>
  );
}
