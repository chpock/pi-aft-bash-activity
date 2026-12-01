import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ACTIVITY_EVENT = "aft-bash:background-activity";

export function createActivityEventPublisher(
  bus: ExtensionAPI["events"],
  debug?: (line: string) => void,
): (trackedCount: number) => void {
  let active = false;
  return (trackedCount) => {
    const next = trackedCount > 0;
    if (next === active) return;
    active = next;
    bus.emit(ACTIVITY_EVENT, { active });
    debug?.(`activity.emit active=${next} tracked=${trackedCount}`);
  };
}
