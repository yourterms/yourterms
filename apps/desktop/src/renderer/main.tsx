import "./theme.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { menuPadding } from "./menu.ts";
import { t } from "./messages.ts";

document.title = t("app.name");

// The last input for the focus ring (theme.css): a pointer press marks the root, a key unmarks it.
// Only a device's press counts, which has pressure; a screen reader's activation, which Chromium
// sends as a pointerdown without any, leaves the ring as the keyboard's.
const page = document.documentElement;
addEventListener(
  "pointerdown",
  (event) => {
    if (event.pressure > 0) page.setAttribute("data-pointer", "");
  },
  true,
);
addEventListener("keydown", () => page.removeAttribute("data-pointer"), true);

// Radix positions a menu or popover next to its button. Zooming an open
// form can move that button out of view, taking the popover with it.
addEventListener("resize", () => {
  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-haspopup][aria-controls][aria-expanded="true"]',
  );
  if (!button) return;
  const { top, bottom } = button.getBoundingClientRect();
  if (top < menuPadding.top || bottom > innerHeight - menuPadding.bottom)
    button.scrollIntoView({ block: "center", inline: "nearest" });
});

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");
// An error the app's boundary caught is reported as the window's uncaught error, once, so the log
// has it as before the boundary (React's own report would add a second).
createRoot(root, { onCaughtError: (error) => reportError(error) }).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
