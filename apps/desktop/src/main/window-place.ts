// Where the window opens again (main.ts): its saved place, moved and if need be shrunk into the
// work area of the display nearest it, so a monitor unplugged or a lower resolution since never
// leaves its title bar, which moves it, off every screen. Apart from main.ts so it runs under test.
import type { Rectangle } from "electron";

/** `bounds` kept in `area`: its size where it fits, else `area`'s, then moved inside it. */
export function fitInto(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height),
    width,
    height,
  };
}
