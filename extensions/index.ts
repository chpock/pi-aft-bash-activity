import { createRequire } from "node:module";
import { VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createActivityTracker, LOADOUT_HELPER } from "./activity-tracker.ts";
import { createActivityWidget, taskDisplay } from "./activity-widget.ts";
import { loadConfig } from "./config.ts";
import { createActivityEventPublisher } from "./events.ts";
import { createDebugJournal } from "./debug-journal.ts";
import { discoverHistory } from "./recovery-history.ts";
import { saveSnapshot, takeSnapshot } from "./reload-snapshot.ts";

const NAME = "pi-aft-bash-activity";

function extensionVersion(): string {
  try {
    const pkg = createRequire(import.meta.url)("../package.json");
    if (pkg.name === NAME && typeof pkg.version === "string" && /^\d+\.\d+\.\d+$/.test(pkg.version)) return pkg.version;
  } catch { /* A loose extension may have no package manifest. */ }
  return "unknown";
}

function notify(ctx: ExtensionContext, line: string, type: "warning" | "error"): void {
  const time = new Date().toISOString().slice(11, 23);
  ctx.ui.notify(`[${NAME}] ${time}Z ${line}`, type);
}

export default function piAftBashActivity(pi: ExtensionAPI): void {
  if (process.env.MAGIC_CONTEXT_PI_SUBAGENT === "1") return;

  let tracker: ReturnType<typeof createActivityTracker> | undefined;
  let journal: ReturnType<typeof createDebugJournal> | undefined;
  let endRecovery: ((reload: boolean) => void) | undefined;
  let invalidateHistory: (() => void) | undefined;
  let noteTreeSource: ((leaf: string | null) => void) | undefined;

  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    const reportError = (line: string) => notify(ctx, line, "error");
    const config = loadConfig(reportError);
    if (config.debugLogging) {
      const started = createDebugJournal(ctx.sessionManager.getSessionId(), (line) => {
        if (journal === started) notify(ctx, line, "warning");
      }, { startLine: `session.start reason=${event.reason} mode=${ctx.mode} emitEvents=${config.emitEvents} ` +
          `showWidget=${config.showWidget} extension=${extensionVersion()} pi=${VERSION} node=${process.versions.node}` });
      journal = started;
    }
    const debug = journal?.record;
    if (!config.emitEvents && !config.showWidget) {
      debug?.("tracking.disabled reason=widget_and_events_off");
      return;
    }
    const publish = config.emitEvents ? createActivityEventPublisher(pi.events, debug) : undefined;
    let syncWidget: (() => void) | undefined;
    const current = createActivityTracker({
      pi,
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
    if (config.showWidget) syncWidget = createActivityWidget(ctx.ui, current.tasks, debug);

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
      debug?.("loadout.unavailable reason=helper_inactive");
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
      debug?.("recovery.invalidate reason=branch_changed");
      historyReady = false;
      discovery.abort();
    };
    if (saved) current.enqueueRecovery(saved.tasks, "snapshot");
    debug?.(`recovery.scan action=${historyReady ? "skip" : "start"} reason=${event.reason === "fork" ? "fresh_fork" : !saved ? "no_snapshot" : historyReady ? "snapshot_complete" : "incomplete_or_changed_branch"}`);
    if (!historyReady) {
      void discoverHistory(sessionManager, taskDisplay, discovery.signal).then((tasks) => {
        if (discovery.signal.aborted) return;
        current.enqueueRecovery(tasks, "history");
        historyReady = true;
      }).catch(() => {
        if (!discovery.signal.aborted) {
          debug?.("recovery.scan action=failed");
          reportError("Could not read session history to restore background tasks.");
        }
      });
    }
    endRecovery = (reload) => {
      if (!historyReady && !discovery.signal.aborted) debug?.("recovery.end historyReady=false reason=shutdown");
      discovery.abort();
      if (reload) {
        const { tasks, incomplete } = current.recoverySnapshot();
        const changedBeforeTreeEvent = leafBeforeNavigation !== undefined && leafBeforeNavigation !== sessionManager.getLeafId();
        const needsHistory = !historyReady || incomplete || changedBeforeTreeEvent;
        saveSnapshot(sessionManager, cwd, needsHistory, tasks);
        debug?.(`recovery.snapshot count=${tasks.length} needsHistory=${needsHistory}`);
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
    const ending = journal;
    journal = undefined;
    ending?.record(`session.end reason=${event.reason}`);
    return ending?.close();
  });
}
