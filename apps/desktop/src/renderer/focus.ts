// Focus the app moves once the host answers an action leaves alone what the member chose since:
// the answer can come seconds after what held focus went, and the member may have clicked or
// tabbed somewhere meanwhile. Only the member's own input counts, a pointer press or a key whose
// handling moved focus (Tab, an arrow in a menu or a list), never where focus happens to be, as the
// app itself parks focus on a tab or a dialog while the answer is on its way.

/** The member's focus moves so far. */
let moves = 0;
/** While a key the member pressed is handled: focus that moves meanwhile is theirs. */
let keyHandled = false;
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (event.isTrusted) moves++;
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || keyHandled) return;
      keyHandled = true;
      // A key's default action, such as Tab's, moves focus in the same task as its handlers.
      setTimeout(() => {
        keyHandled = false;
      });
    },
    true,
  );
  window.addEventListener(
    "focusin",
    () => {
      if (keyHandled) moves++;
    },
    true,
  );
}

/**
 * Called as the member confirms an action whose answer moves focus; what it returns says, when the
 * answer arrives, whether the member has moved focus themselves since, so the app does not.
 */
export function watchMemberFocus(): () => boolean {
  listen();
  let mark = moves;
  // Confirmed with a key: focus its own handling moves (a menu closing on Enter) is the action's.
  if (keyHandled)
    setTimeout(() => {
      mark = moves;
    });
  return () => moves !== mark;
}
