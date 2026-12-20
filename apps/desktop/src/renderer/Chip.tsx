import { Avatar } from "./Avatar.tsx";
import { IconButton } from "./IconButton.tsx";
import { CloseIcon } from "./icons.tsx";
import type { Sender } from "./Message.tsx";
import { t } from "./messages.ts";

// A person or an agent as a chip, as Slack and Grok Bot show a recipient inside the To: field, and
// later a group's member: the avatar, name and a Remove button in one 32 px row.
// Chosen with Backspace or the arrow keys (`selected`), it takes the focus ring.
export function Chip({
  who,
  selected = false,
  disabled = false,
  onRemove,
}: {
  who: Sender;
  selected?: boolean;
  /** No Remove, as while what it names is being sent to. */
  disabled?: boolean;
  onRemove: () => void;
}) {
  // A long name is cut with an ellipsis, the whole name its tooltip.
  return (
    <span
      className={`inline-flex h-8 min-w-0 max-w-full items-center gap-2 rounded-lg bg-sunk ps-1 font-medium text-body ${selected ? "focus-ring" : ""}`}
    >
      <Avatar name={who.name} color={who.color} kind={who.kind} size="sm" />
      <span title={who.name} className="min-w-0 truncate last:pe-2">
        {who.name}
      </span>
      {!disabled && (
        <IconButton
          label={t("chip.remove", { name: who.name })}
          onClick={onRemove}
        >
          <CloseIcon />
        </IconButton>
      )}
    </span>
  );
}
