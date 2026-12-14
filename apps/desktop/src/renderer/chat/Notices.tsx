import { useId, useState } from "react";
import { IconButton } from "../IconButton.tsx";
import { ArchiveIcon, CloseIcon, Spinner } from "../icons.tsx";
import { type MessageKey, t } from "../messages.ts";
import type { ChatPaneProps } from "./ChatPane.tsx";
import { RecoverPrompt } from "./Turn.tsx";

// Above an archived agent's chat, which is read-only: Archived and Restore agent, which waits,
// saying why, while the host is not connected, and says why when the host refuses.
export function ArchivedBanner({
  ready,
  onRestore,
}: {
  ready: boolean;
  onRestore: () => Promise<MessageKey | null>;
}) {
  const reason = useId();
  const [error, setError] = useState<MessageKey | null>(null);
  return (
    <div className="border-line border-b bg-sunk pe-2.5">
      <div className="flex min-h-11 items-center gap-2 px-(--column-pad) py-1.5 [&>svg]:text-fg-2">
        <ArchiveIcon />
        <span className="font-medium">{t("chat.archived")}</span>
        {(error || !ready) && (
          <span
            id={reason}
            role={error ? "alert" : undefined}
            className="text-fg-2 text-small"
          >
            {t(error ?? "agent.unavailable")}
          </span>
        )}
        <button
          type="button"
          aria-disabled={!ready}
          aria-describedby={ready ? undefined : reason}
          onClick={async () => ready && setError(await onRestore())}
          className="control ms-auto h-8 flex-none rounded-lg border border-line-strong bg-card px-3 font-medium hover:bg-hover aria-disabled:text-fg-2 aria-disabled:hover:bg-card"
        >
          {t("agent.restore")}
        </button>
      </div>
    </div>
  );
}

// What opening a search match far back is doing: its page on its way, or why it did not come.
export function JumpNotice({
  status,
}: {
  status: "loading" | MessageKey | null;
}) {
  if (status === null) return null;
  return (
    <p
      role="status"
      className="flex select-text items-center gap-2 border-line border-b px-5 py-2 text-fg-2 text-small"
    >
      {status === "loading" && <Spinner />}
      {t(status === "loading" ? "chat.loadingEarlier" : status)}
    </p>
  );
}

// Beside the status line while no reply is running: a cancelled send, saying where its text is
// or offering to put it back, and Restore earlier draft with Dismiss while a recovery copy is
// kept. Restoring over a draft asks first, as putting back an earlier message does, and
// replacing keeps that draft as the newest copy.
export function DraftNotes({
  withdrawn,
  recoveryCopy,
  draft,
  onRestore,
  onRestoreRecoveryCopy,
  onDismissRecoveryCopy,
}: Pick<
  ChatPaneProps,
  "withdrawn" | "recoveryCopy" | "draft" | "onDismissRecoveryCopy"
> & {
  onRestore: (text: string, replace: boolean) => void;
  onRestoreRecoveryCopy: () => void;
}) {
  return (
    <>
      {withdrawn && (
        <span className="inline-flex flex-none items-center gap-2">
          <span className="font-medium">{t("send.withdrawn")}</span>
          {draft === withdrawn.text ? (
            t("send.withdrawnInBox")
          ) : (
            <RecoverPrompt
              label="send.restorePrompt"
              text={withdrawn.text}
              hasDraft={draft.trim() !== ""}
              onRestore={onRestore}
            />
          )}
        </span>
      )}
      {recoveryCopy !== null && (
        <span className="inline-flex flex-none items-center">
          <RecoverPrompt
            label="recover.restoreEarlier"
            draft
            text={recoveryCopy}
            hasDraft={draft.trim() !== ""}
            onRestore={onRestoreRecoveryCopy}
          />
          <IconButton
            label={t("recover.dismissEarlier")}
            onClick={onDismissRecoveryCopy}
          >
            <CloseIcon />
          </IconButton>
        </span>
      )}
    </>
  );
}

// The notice above the status line while an open chat catches up: Restoring chat…. A lost host is
// the window's connection banner (ConnectionBanner.tsx), so the chat says nothing meanwhile.
export function recoveryNotice({
  connection,
  thread,
  turns,
  syncing,
}: ChatPaneProps): "restoring" | null {
  return connection !== "unavailable" && thread && syncing && turns !== null
    ? "restoring"
    : null;
}

export function RecoveryNotice({ notice }: { notice: "restoring" | null }) {
  if (notice === null) return null;
  return (
    <p className="mt-2 flex min-h-11 items-center gap-2.5 rounded-lg border border-line bg-sunk py-1.5 ps-3 pe-1.5 font-semibold motion-safe:animate-status-in">
      <Spinner />
      {t("chat.restoring")}
    </p>
  );
}
