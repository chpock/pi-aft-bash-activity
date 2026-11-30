import { setImmediate as yieldToPi } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isBashTaskId, type RecoveryTask, type TaskDisplay } from "./activity-tracker.ts";

type Session = ExtensionContext["sessionManager"];
const MAX_ENTRIES = 200;
const SLICE_MS = 2;

export async function discoverHistory(
  session: Session,
  prepareDisplay: (input: Record<string, unknown>, handedOffAt: number) => TaskDisplay | undefined,
  signal: AbortSignal,
): Promise<RecoveryTask[]> {
  let entry = session.getLeafEntry();
  if (!entry) return [];
  const header = session.getHeader();
  const inheritedBefore = header?.parentSession ? Date.parse(header.timestamp) : -Infinity;
  const elapsedOrigin = Date.now() - performance.now();
  type HistoryTask = { id: string; handedOffAt: number; display?: TaskDisplay };
  const results = new Map<string, HistoryTask>();
  const tasks = new Map<string, HistoryTask>();
  await yieldToPi(undefined, { signal });
  let deadline = performance.now() + SLICE_MS;
  for (let count = 0; entry && count < MAX_ENTRIES; count++) {
    if (performance.now() >= deadline) {
      await yieldToPi(undefined, { signal });
      deadline = performance.now() + SLICE_MS;
    }
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "toolResult" && message.toolName === "bash" && !message.isError && message.timestamp >= inheritedBefore) {
        const details = message.details;
        if (details && typeof details === "object" && "task_id" in details && isBashTaskId(details.task_id) &&
            (!("exit_code" in details) || details.exit_code == null) && (!("duration_ms" in details) || details.duration_ms == null) &&
            !tasks.has(details.task_id)) {
          const task = { id: details.task_id, handedOffAt: Math.min(performance.now(), message.timestamp - elapsedOrigin) };
          tasks.set(task.id, task);
          results.set(message.toolCallId, task);
        }
      } else if (message.role === "assistant" && results.size && message.timestamp >= inheritedBefore) {
        for (const item of message.content) {
          if (performance.now() >= deadline) {
            await yieldToPi(undefined, { signal });
            deadline = performance.now() + SLICE_MS;
          }
          if (item.type !== "toolCall" || item.name !== "bash") continue;
          const result = results.get(item.id);
          if (!result) continue;
          results.delete(item.id);
          result.display = prepareDisplay(item.arguments, result.handedOffAt);
        }
      }
    }
    entry = entry.parentId && count + 1 < MAX_ENTRIES ? session.getEntry(entry.parentId) : undefined;
  }
  return [...tasks.values()].map(({ id, display }) => ({ id, display }));
}
