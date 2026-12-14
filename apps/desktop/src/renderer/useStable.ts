import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * `fn` as a function whose identity holds across renders and which always calls the latest
 * `fn`, so a memoized part given it re-renders only when its data changes, not on every frame
 * of a streaming reply.
 */
export function useStable<A extends unknown[], R>(
  fn: (...args: A) => R,
): (...args: A) => R {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current(...args), []);
}
