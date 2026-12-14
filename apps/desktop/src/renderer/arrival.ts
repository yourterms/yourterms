// Highlight on arrival, as Slack's message
// highlight: what a jump brought the member to washes in pale amber (`--color-arrival`, search's
// amber at 20%) for 3 s, fading in over 0.6 s, held to 1.8 s and gone by 3 s; with reduced motion it
// shows for the same 3 s without fading. Each call plays it again from the start, and it leaves no
// state behind. Every jump uses it: an Activity row, a result of Search across agents, Show in chat,
// and a file opened at a place.

/** How long the wash lasts. */
const ARRIVAL_MS = 3000;

const wash = "var(--color-arrival)";

/** Washes `element` in the arrival amber, from the start again if it already shows. */
export function highlightOnArrival(element: Element): Animation {
  for (const playing of element.getAnimations())
    if (playing.id === "arrival") playing.cancel();
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animation = element.animate(
    still
      ? [{ backgroundColor: wash }, { backgroundColor: wash }]
      : [
          { backgroundColor: "transparent", easing: "ease" },
          { backgroundColor: wash, offset: 0.2 },
          { backgroundColor: wash, offset: 0.6, easing: "ease" },
          { backgroundColor: "transparent" },
        ],
    { duration: ARRIVAL_MS },
  );
  animation.id = "arrival";
  return animation;
}
