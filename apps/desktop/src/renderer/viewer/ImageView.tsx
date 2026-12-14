import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { decodable } from "../chat/thumbnails.ts";
import { Spinner } from "../icons.tsx";
import { t } from "../messages.ts";
import {
  type PreviewProps,
  StateMessage,
  step,
  Toolbar,
  useFocusOnShow,
  useWheelZoom,
  ZoomControl,
  zoomKey,
} from "./parts.tsx";

// An image as Slack's viewer shows one: fitted to the ground, never larger than its pixels;
// + = − zoom through the steps and 0 fits it again, without Ctrl, as do Ctrl and the wheel and the
// zoom control; a click on the image zooms to 100 % and back. While zoomed a drag pans it. A click
// on the empty ground around it closes the viewer, never the end of a drag.

const ZOOMS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const PAD = 32;

export function ImageView({
  bytes,
  mediaType,
  name,
  keys,
  onGroundClick,
  fallback,
}: PreviewProps) {
  const ground = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [natural, setNatural] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [broken, setBroken] = useState(false);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [box, setBox] = useState({ width: 0, height: 0 });
  useFocusOnShow(ground);

  // An image whose header declares more pixels than the limit is never decoded.
  const fits = useMemo(() => decodable(bytes), [bytes]);
  useEffect(() => {
    if (!fits) return;
    const object = URL.createObjectURL(
      new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mediaType }),
    );
    setUrl(object);
    return () => URL.revokeObjectURL(object);
  }, [bytes, mediaType, fits]);

  useLayoutEffect(() => {
    const element = ground.current;
    if (!element) return;
    const observer = new ResizeObserver(() =>
      setBox({ width: element.clientWidth, height: element.clientHeight }),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fit = fitOf(natural, box);
  const scale = zoom === "fit" ? fit : zoom;
  const zoomed = scale > fit + 0.001;

  // The point at the middle of the view stays there as the zoom changes.
  const zoomTo = (to: "in" | "out" | "reset") => {
    const next = to === "reset" ? "fit" : step(ZOOMS, scale, to === "in");
    const element = ground.current;
    const ratio = (next === "fit" ? fit : next) / scale;
    setZoom(next);
    if (!element) return;
    const middle = {
      x: element.scrollLeft + element.clientWidth / 2,
      y: element.scrollTop + element.clientHeight / 2,
    };
    requestAnimationFrame(() => {
      element.scrollLeft = middle.x * ratio - element.clientWidth / 2;
      element.scrollTop = middle.y * ratio - element.clientHeight / 2;
    });
  };
  keys.current = (event) => {
    const to = zoomKey(event);
    if (to) zoomTo(to);
    return to !== null;
  };
  useWheelZoom(ground, (up) => zoomTo(up ? "in" : "out"));

  const drag = useDragPan(ground, zoomed, (target) => {
    if (target.tagName !== "IMG") onGroundClick();
    else if (fit < 1) setZoom(zoomed ? "fit" : 1);
  });

  if (!fits)
    return (
      <StateMessage title={t("viewer.imageTooLarge")}>{fallback}</StateMessage>
    );
  if (broken)
    return (
      <StateMessage problem title={t("viewer.imageBroken")}>
        {fallback}
      </StateMessage>
    );
  const width = (natural?.width ?? 0) * scale;
  const height = (natural?.height ?? 0) * scale;
  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={ground}
        role="document"
        aria-label={name}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a zoomed image scrolls by keyboard
        tabIndex={0}
        {...drag}
        className={`h-full overflow-auto focus-visible:-outline-offset-2 ${zoomed ? "cursor-grab active:cursor-grabbing" : ""}`}
      >
        {url === null ? (
          <div className="grid h-full place-items-center">
            <Spinner />
          </div>
        ) : (
          <div
            className="grid place-items-center"
            style={{
              width: Math.max(box.width, width + 2 * PAD),
              height: Math.max(box.height, height + 2 * PAD),
            }}
          >
            <img
              src={url}
              alt={name}
              draggable={false}
              onLoad={(event) =>
                setNatural({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                })
              }
              onError={() => setBroken(true)}
              className={`max-w-none select-none rounded-sm shadow-[0_1px_3px_rgb(0_0_0/0.12)] ${zoomed ? "" : fit < 1 ? "cursor-zoom-in" : ""}`}
              style={natural ? { width, height } : { visibility: "hidden" }}
            />
          </div>
        )}
      </div>
      {natural && (
        <Toolbar>
          <ZoomControl percent={scale} onZoom={zoomTo} />
        </Toolbar>
      )}
    </div>
  );
}

/**
 * A drag pans the zoomed image; a press and release that did not move is a click, on the image or
 * on the ground around it.
 */
function useDragPan(
  ground: React.RefObject<HTMLDivElement | null>,
  zoomed: boolean,
  onClick: (target: HTMLElement) => void,
) {
  const drag = useRef<{
    x: number;
    y: number;
    left: number;
    top: number;
    moved: boolean;
  } | null>(null);
  return {
    onPointerDown(event: React.PointerEvent) {
      const element = ground.current;
      // A press on a scrollbar is neither a click nor a drag.
      if (event.button !== 0 || !element) return;
      if (
        event.target === element &&
        (event.nativeEvent.offsetX > element.clientWidth ||
          event.nativeEvent.offsetY > element.clientHeight)
      )
        return;
      drag.current = {
        x: event.clientX,
        y: event.clientY,
        left: element.scrollLeft,
        top: element.scrollTop,
        moved: false,
      };
    },
    onPointerMove(event: React.PointerEvent) {
      const start = drag.current;
      if (!start || !ground.current) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.hypot(dx, dy) > 4) start.moved = true;
      if (!zoomed || !start.moved) return;
      ground.current.scrollLeft = start.left - dx;
      ground.current.scrollTop = start.top - dy;
    },
    onPointerUp(event: React.PointerEvent) {
      const start = drag.current;
      drag.current = null;
      if (start && !start.moved) onClick(event.target as HTMLElement);
    },
  };
}

/** The zoom that fits the image in `box`, never above 100 %. */
function fitOf(
  natural: { width: number; height: number } | null,
  box: { width: number; height: number },
): number {
  if (!natural || box.width === 0) return 1;
  return Math.min(
    1,
    (box.width - 2 * PAD) / natural.width,
    (box.height - 2 * PAD) / natural.height,
  );
}
