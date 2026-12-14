import type { FollowUpItem } from "@yourterms/protocol";
import { useState } from "react";
import { ForwardIcon } from "../icons.tsx";
import { type MessageKey, t } from "../messages.ts";
import type { Submission } from "../runner/sends.ts";

const row =
  "flex min-h-11 items-center gap-2.5 rounded-lg border border-line bg-sunk py-1.5 ps-3 pe-1.5";

// The member's messages that wait for the running reply, above the input field, in the order sent:
// a message sent with Enter, which joins the reply at its next step, with Withdraw until it
// does; a queued one (Ctrl+Enter), which starts a reply of its own after this one, with Send now,
// Edit and Remove. Withdraw and Edit keep it from being sent and copy it, with its files, into the
// input field, so nothing of it is lost. One Stop gave
// back, or Edit, stays offered back, Not sent, with Put back in message box (a copy),
// Send and Remove, until the member settles it or sends a new message. Before them, the
// chat's sends that did not get through, but the one the transcript shows, each Not sent with Put
// back in message box and Remove. A failed action says why until the next one.
export function FollowUps({
  unsent,
  items,
  ready,
  onSendNow,
  onWithdraw,
  onEdit,
  onPutBack,
  onSend,
  onPutBackSend,
  onRemoveSend,
}: {
  unsent: Submission[];
  items: FollowUpItem[];
  /** The runner is Ready; until then the actions wait. */
  ready: boolean;
  onSendNow: (item: FollowUpItem) => Promise<MessageKey | null>;
  /** Remove. */
  onWithdraw: (item: FollowUpItem) => Promise<MessageKey | null>;
  /** Withdraw and Edit. */
  onEdit: (item: FollowUpItem) => Promise<MessageKey | null>;
  onPutBack: (item: FollowUpItem) => Promise<MessageKey | null>;
  onSend: (item: FollowUpItem) => Promise<MessageKey | null>;
  onPutBackSend: (submission: Submission) => Promise<MessageKey | null>;
  onRemoveSend: (submission: Submission) => Promise<MessageKey | null>;
}) {
  const [acting, setActing] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  if (items.length === 0 && unsent.length === 0) return null;
  const busy = !ready || acting;

  async function act(action: () => Promise<MessageKey | null>) {
    if (busy) return;
    setActing(true);
    setError(await action());
    setActing(false);
  }

  const button = (label: MessageKey, onClick: () => void) => (
    <button
      type="button"
      aria-disabled={busy}
      onClick={onClick}
      className="control inline-flex h-8 flex-none items-center rounded-lg border border-line-strong bg-card px-3 font-medium hover:bg-hover aria-disabled:text-fg-3 aria-disabled:hover:bg-card"
    >
      {t(label)}
    </button>
  );

  return (
    <div className="mt-2 grid gap-1.5">
      <ul aria-label={t("followUp.list")} className="grid gap-1.5">
        {unsent.map((submission) => (
          <li key={submission.id} className={row}>
            <span className="flex-none font-medium">
              {t("followUp.returned")}
            </span>
            <Words
              text={submission.typed ?? submission.request.params.text}
              forward={submission.forwarded !== undefined}
            />
            {/* A forward goes back to no message box: it is sent again from its message. */}
            {!submission.forwarded &&
              button("send.restorePrompt", () =>
                act(() => onPutBackSend(submission)),
              )}
            {button("followUp.remove", () =>
              act(() => onRemoveSend(submission)),
            )}
          </li>
        ))}
        {items.map((item) => (
          <li key={item.id} className={row}>
            <span className="flex-none font-medium">{t(labelOf(item))}</span>
            <Words text={item.text} forward={item.forwarded !== undefined} />
            {item.status === "returned" ? (
              <>
                {!item.forwarded &&
                  button("send.restorePrompt", () =>
                    act(() => onPutBack(item)),
                  )}
                {button("composer.send", () => act(() => onSend(item)))}
                {button("followUp.remove", () => act(() => onWithdraw(item)))}
              </>
            ) : item.mode === "steer" ? (
              button("followUp.withdraw", () => act(() => onEdit(item)))
            ) : (
              <>
                {button("followUp.sendNow", () => act(() => onSendNow(item)))}
                {!item.forwarded &&
                  button("followUp.edit", () => act(() => onEdit(item)))}
                {button("followUp.remove", () => act(() => onWithdraw(item)))}
              </>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-error-fg">
          {t(error)}
        </p>
      )}
    </div>
  );
}

function labelOf(item: FollowUpItem): MessageKey {
  if (item.status === "returned") return "followUp.returned";
  return item.mode === "steer" ? "followUp.nextStep" : "followUp.queued";
}

/**
 * A waiting message's words; a forward says so first, with the forward icon, so its card, which
 * goes with it, is never mistaken for missing.
 */
function Words({ text, forward }: { text: string; forward: boolean }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5 text-fg-2 [&>svg]:size-3.5 [&>svg]:flex-none">
      {forward && <ForwardIcon />}
      {forward && (
        <span className="flex-none text-fg">{t("forward.queued")}</span>
      )}
      {forward && text !== "" && <span aria-hidden="true">·</span>}
      <span className="min-w-0 select-text truncate">{text}</span>
    </span>
  );
}
