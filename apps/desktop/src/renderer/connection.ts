import type {
  ConnectionState,
  Connection as RunnerConnection,
} from "../preload/bridge.ts";
import type { MessageKey } from "./messages.ts";

// The runner connection as the window shows it: in the connection banner, Settings › Agent host,
// and as the reason Send is unavailable.
export type Connection = ConnectionState;

export const connectionLabel: Record<Connection, MessageKey> = {
  starting: "runner.starting",
  connecting: "runner.connecting",
  ready: "runner.ready",
  unavailable: "runner.unavailable",
};

/** The reason shown beside Chat unavailable, naming the agent host; null while it is not unavailable. */
export function unavailableReason(
  connection: RunnerConnection,
): MessageKey | null {
  if (connection.state !== "unavailable") return null;
  const labels = {
    noAnswer: "host.noAnswer",
    appOutdated: "host.appOutdated",
    hostOutdated: "host.hostOutdated",
    noAddress: "runner.noAddress",
  } as const;
  return labels[connection.reason];
}
