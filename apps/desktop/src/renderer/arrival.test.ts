import { afterEach, expect, test, vi } from "vitest";
import { highlightOnArrival } from "./arrival.ts";

/** An element that records what it was asked to animate. */
function element() {
  const playing: { id: string; cancel: () => void }[] = [];
  const animate = vi.fn(
    (keyframes: Keyframe[], options: { duration: number }) => {
      const animation = { id: "", cancel: vi.fn(), keyframes, options };
      playing.push(animation);
      return animation;
    },
  );
  return {
    target: { animate, getAnimations: () => playing } as unknown as Element,
    playing,
  };
}

afterEach(() => vi.unstubAllGlobals());

const motion = (reduce: boolean) =>
  vi.stubGlobal("matchMedia", () => ({ matches: reduce }));

test("a jump again plays it from the start: the one still showing is cancelled", () => {
  motion(false);
  const { target, playing } = element();
  const first = highlightOnArrival(target);
  highlightOnArrival(target);
  expect(first.cancel).toHaveBeenCalledOnce();
  expect(playing).toHaveLength(2);
  expect(playing[1]?.id).toBe("arrival");
});
