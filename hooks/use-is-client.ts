import * as React from "react";

const subscribe = () => () => {};

/**
 * False during server rendering and hydration, true afterwards. Use it to
 * render browser-only UI without a hydration mismatch. React re-renders once
 * after hydration with the client value, like a "mounted" flag set in an
 * effect, but without calling setState inside an effect.
 */
export function useIsClient(): boolean {
  return React.useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
