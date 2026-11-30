import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createActivityTracker, LOADOUT_HELPER } from "./activity-tracker.ts";
import { createActivityWidget, taskDisplay } from "./activity-widget.ts";
import { loadConfig } from "./config.ts";
import { createActivityEventPublisher } from "./events.ts";
import { discoverHistory } from "./recovery-history.ts";
import { saveSnapshot, takeSnapshot } from "./reload-snapshot.ts";

const DEBUG = false;
const NAME = "pi-aft-bash-activity";

function notify(ctx: ExtensionContext, line: string, type: "warning" | "error"): void {
  const time = new Date().toISOString().slice(11, 23);
  ctx.ui.notify(`[${NAME}] ${time}Z ${line}`, type);
}

export default function piAftBashActivity(pi: ExtensionAPI): void {
  if (process.env.MAGIC_CONTEXT_PI_SUBAGENT === "1") return;

  let tracker: ReturnType<typeof createActivityTracker> | undefined;
  let endRecovery: ((reload: boolean) => void) | undefined;
  let invalidateHistory: (() => void) | undefined;
  let noteTreeSource: ((leaf: string | null) => void) | undefined;

  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    const reportError = (line: string) => notify(ctx, line, "error");
    const config = loadConfig(reportError);
    if (!config.emitEvents && !config.showWidget) return;

    // Pi coalesces adjacent info notifications, but appends each warning to the chat.
    const debug = DEBUG ? (line: string) => notify(ctx, `debug: ${line}`, "warning") : undefined;
    const publish = config.emitEvents
      ? createActivityEventPublisher(pi.events, debug && ((line) => { if (tracker) debug(line); }))
      : undefined;
    let syncWidget: (() => void) | undefined;
    const current = createActivityTracker({
      pi,
      reason: event.reason,
      isIdle: () => ctx.isIdle(),
      reportError,
      debug,
      prepareDisplay: taskDisplay,
      onChange(count) {
        publish?.(count);
        syncWidget?.();
      },
    });
    tracker = current;
    if (config.showWidget) syncWidget = createActivityWidget(ctx.ui, current.tasks);

    // Pi exposes executable tools in the loadout, but not in event contexts.
    pi.registerTool({
      name: LOADOUT_HELPER,
      label: "AFT Bash activity (internal)",
      description: "Internal loadout hook for pi-aft-bash-activity.",
      parameters: Type.Object({}),
      exposure: "model-only",
      prepareLoadout(loadout) {
        current.resolveTools(loadout);
        return { hiddenDeclarations: [LOADOUT_HELPER] };
      },
      async execute() {
        throw new Error(`[${NAME}] The loadout helper cannot be called as a tool.`);
      },
    });
    if (!pi.getActiveTools().includes(LOADOUT_HELPER)) {
      reportError("Background tracking unavailable: the loadout helper is inactive.");
    }

    const { sessionManager, cwd } = ctx;
    const saved = takeSnapshot(sessionManager, cwd, event.reason === "reload");
    const discovery = new AbortController();
    // A fresh fork contains inherited calls, not tasks launched by the new session.
    let historyReady = event.reason === "fork" ||
      (saved !== undefined && !saved.needsHistory && saved.leaf === sessionManager.getLeafId());
    // A preceding session_tree listener can await after Pi has already switched leaves.
    let leafBeforeNavigation: string | null | undefined;
    noteTreeSource = (leaf) => {
      if (leafBeforeNavigation === undefined) leafBeforeNavigation = leaf;
    };
    invalidateHistory = () => {
      historyReady = false;
      discovery.abort();
    };
    if (saved) current.enqueueRecovery(saved.tasks);
    if (!historyReady) {
      void discoverHistory(sessionManager, taskDisplay, discovery.signal).then((tasks) => {
        if (discovery.signal.aborted) return;
        current.enqueueRecovery(tasks);
        historyReady = true;
      }).catch(() => {
        if (!discovery.signal.aborted) reportError("Could not read session history to restore background tasks.");
      });
    }
    endRecovery = (reload) => {
      discovery.abort();
      if (reload) {
        const { tasks, incomplete } = current.recoverySnapshot();
        const changedBeforeTreeEvent = leafBeforeNavigation !== undefined && leafBeforeNavigation !== sessionManager.getLeafId();
        saveSnapshot(sessionManager, cwd, !historyReady || incomplete || changedBeforeTreeEvent, tasks);
      }
    };
  });

  pi.on("tool_result", (event) => tracker?.observeResult(event));
  pi.on("session_before_tree", (event) => noteTreeSource?.(event.preparation.oldLeafId));
  pi.on("session_tree", (event) => {
    if (event.newLeafId !== event.oldLeafId) invalidateHistory?.();
  });
  pi.on("agent_settled", () => tracker?.scheduleRecovery());
  pi.on("session_shutdown", (event) => {
    const current = tracker;
    tracker = undefined;
    endRecovery?.(event.reason === "reload");
    endRecovery = undefined;
    invalidateHistory = undefined;
    noteTreeSource = undefined;
    current?.stop();
  });
}
