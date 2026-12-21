// The window's store of the agent host, and how React reads it.
import { useSyncExternalStore } from "react";
import type { HostBridge } from "../../preload/bridge.ts";
import { type AgentMenuState, createAgentMenu } from "./agentMenu.ts";
import {
  createRunnerStore,
  type RunnerState,
  type RunnerStore,
} from "./store.ts";

declare global {
  interface Window {
    /** The agent host, exposed by src/preload/preload.ts. */
    host: HostBridge;
  }
}

/** The agent host. */
export const host = createRunnerStore(
  window.host,
  () => crypto.randomUUID(),
  localStorage,
);

/** The agent host's agents' memory, skills, MCP servers and routines, for the agent's menu. */
export const agentMenu = createAgentMenu(
  window.host.request,
  (agentId, serverId) => window.host.startMcpSignIn(agentId, serverId),
  host.getState,
);
window.host.onEvent(agentMenu.onNotification);
// Each Ready reads the routines held again, which a notification missed while away leaves stale.
let readies = host.getState().readies;
host.subscribe(() => {
  if (host.getState().readies === readies) return;
  readies = host.getState().readies;
  agentMenu.onReady();
});

/** Reads part of the agent menu's state, as `useStore` does. */
export function useAgentMenu<T>(select: (state: AgentMenuState) => T): T {
  return useSyncExternalStore(agentMenu.subscribe, () =>
    select(agentMenu.getState()),
  );
}

/**
 * Reads part of a store's state and re-renders when it changes. `select` returns a piece of
 * the state as it is (`(s) => s.threads`), never a new object, or React renders in a loop.
 */
export function useStore<T>(
  store: RunnerStore,
  select: (state: RunnerState) => T,
): T {
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}
