import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RecoveryTask } from "./activity-tracker.ts";

type Session = ExtensionContext["sessionManager"];
type Snapshot = {
  sessionId: string;
  cwd: string;
  leaf: string | null;
  needsHistory: boolean;
  tasks: RecoveryTask[];
};

// Pi keeps the SessionManager across /reload, but reloads the extension module.
const key = Symbol.for("pi-aft-bash-activity.reload-snapshots.v1");
const processState = globalThis as typeof globalThis & { [key]?: WeakMap<Session, Snapshot> };
const snapshots = processState[key] ??= new WeakMap();

export function saveSnapshot(session: Session, cwd: string, needsHistory: boolean, tasks: RecoveryTask[]): void {
  snapshots.set(session, { sessionId: session.getSessionId(), cwd, leaf: session.getLeafId(), needsHistory, tasks });
}

export function takeSnapshot(session: Session, cwd: string, reload: boolean): Snapshot | undefined {
  const saved = snapshots.get(session);
  snapshots.delete(session);
  if (!reload || saved?.sessionId !== session.getSessionId() || saved.cwd !== cwd) return undefined;
  return saved;
}
