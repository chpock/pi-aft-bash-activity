import type { ExtensionAPI, SessionStartEvent, ToolLoadout, ToolResultEvent } from "@earendil-works/pi-coding-agent";

export const LOADOUT_HELPER = "pi_aft_bash_activity_internal";
const NAME = "pi-aft-bash-activity";
const STATUS = "bash_status";
const AFT_ENTRY = "/@cortexkit/aft-pi/dist/index.js";
const POLL_MS = 4_000;
const RETRY_MS = 12_000;
const UNKNOWN_LIMIT_MS = 60_000;
const LIVE = new Set<unknown>(["starting", "running", "killing"]);
const TERMINAL = new Set<unknown>(["completed", "failed", "killed", "timed_out", "fate_unknown"]);

export type TaskDisplay = { readonly command: string; readonly description?: string; readonly handedOffAt: number };
export type ActivityTask = { readonly display?: TaskDisplay; readonly unknownSince?: number };
export type RecoveryTask = { readonly id: string; readonly display?: TaskDisplay };

export function isBashTaskId(value: unknown): value is string {
  return typeof value === "string" && /^bash-[0-9a-f]+$/.test(value);
}
type Candidate = { display?: TaskDisplay; unknownSince?: number; nextCheckAt: number; lastStatusError?: string };

type TrackerOptions = {
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">;
  reason: SessionStartEvent["reason"];
  isIdle: () => boolean;
  reportError: (line: string) => void;
  debug?: (line: string) => void;
  prepareDisplay?: (input: Record<string, unknown> | undefined, handedOffAt: number) => TaskDisplay | undefined;
  onChange: (trackedCount: number) => void;
};

function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function diagnosticToken(value: unknown): string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : "unavailable";
}

function errorLabel(error: unknown): string {
  const details = fields(error);
  return `error=${diagnosticToken(details?.name)} code=${diagnosticToken(details?.code)}`;
}

export function createActivityTracker({ pi, reason, isIdle, reportError, debug, prepareDisplay, onChange }: TrackerOptions) {
  let statusTool: ToolLoadout["callable"][number] | undefined;
  let bashFromAft = false;
  const candidates = new Map<string, Candidate>();
  const pending = new Map<string, Candidate>();
  const recoveryIds = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let recoveryTurn: ReturnType<typeof setImmediate> | undefined;
  let polling: "tracked" | "recovery" | undefined;
  let deferredPoll = false;
  let stopped = false;
  let missedHandoff = false;
  let pollPauseLogged = false;
  let lastLoadoutLog: string | undefined;
  let lastLoadoutError: string | undefined;

  debug?.(`session started: reason=${reason} poll=${POLL_MS}ms retry=${RETRY_MS}ms unknownLimit=${UNKNOWN_LIMIT_MS}ms`);

  function notePollPause(reason: string): void {
    if (!debug || pollPauseLogged) return;
    pollPauseLogged = true;
    debug(`poll paused: ${reason}; candidates=${candidates.size}`);
  }

  function callableStatus() {
    return statusTool && pi.getActiveTools().includes(LOADOUT_HELPER) ? statusTool : undefined;
  }

  function reconcileTimer(): void {
    if (!stopped && (candidates.size || (pending.size && callableStatus()))) {
      if (timer === undefined) {
        timer = setInterval(runChecks, POLL_MS).unref();
        debug?.(`poll timer started: interval=${POLL_MS}ms`);
      }
    } else if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
      deferredPoll = false;
      pollPauseLogged = false;
      debug?.("poll timer stopped: no checkable candidates");
    }
  }

  function syncTasks(): void {
    reconcileTimer();
    onChange(candidates.size);
  }

  function expireUnknown(): void {
    let expired = 0;
    const now = performance.now();
    for (const [id, candidate] of candidates) {
      if (candidate.unknownSince !== undefined && now - candidate.unknownSince >= UNKNOWN_LIMIT_MS) {
        candidates.delete(id);
        debug?.(`${id} dropped: status unresolved for ${Math.round(now - candidate.unknownSince)}ms; exit not confirmed`);
        expired++;
      }
    }
    let unrestored = 0;
    if (isIdle()) {
      for (const [id, candidate] of pending) {
        if (candidate.unknownSince !== undefined && now - candidate.unknownSince >= UNKNOWN_LIMIT_MS) {
          pending.delete(id);
          unrestored++;
        }
      }
    }
    if (expired) syncTasks();
    else if (unrestored) reconcileTimer();
    if (expired) reportError(`Stopped tracking ${expired} background task(s) after 60 seconds without a known status; exit not confirmed.`);
    if (unrestored) reportError(`Could not restore ${unrestored} background task(s) after 60 seconds without a known status.`);
  }

  function scheduleRecovery(loadoutChanged = false): void {
    if (stopped || recoveryTurn !== undefined) return;
    // prepareLoadout runs before Pi installs the new list of active tools.
    if (loadoutChanged) {
      if (!pending.size) return;
    } else if (polling) return;
    if (!loadoutChanged && !deferredPoll) {
      if (!isIdle() || !pending.size || !callableStatus()) return;
      const now = performance.now();
      let due = false;
      for (const task of pending.values()) {
        if (task.nextCheckAt > now) continue;
        due = true;
        break;
      }
      if (!due) return;
    }
    recoveryTurn = setImmediate(() => {
      recoveryTurn = undefined;
      runChecks(!deferredPoll);
    }).unref();
  }

  function runChecks(restoreOnly = false): void {
    reconcileTimer();
    void checkCandidates(restoreOnly).catch((error) => {
      if (!stopped) reportError(`Unexpected polling failure (${errorLabel(error)}).`);
    });
  }

  async function checkCandidates(restoreOnly: boolean): Promise<void> {
    if (stopped) return;
    if (!isIdle() && (restoreOnly || !candidates.size)) {
      if (pending.size) notePollPause("Pi is not idle; recovery is paused");
      return;
    }
    expireUnknown();
    if (!candidates.size && !pending.size) return;
    if (polling) {
      if (!restoreOnly && candidates.size && polling === "recovery") deferredPoll = true;
      notePollPause("a previous poll is still in flight");
      return;
    }
    if (!restoreOnly) deferredPoll = false;
    if (pollPauseLogged) {
      pollPauseLogged = false;
      debug?.(`poll resumed: checking which candidates are due; candidates=${candidates.size}`);
    }
    polling = "tracked";
    try {
      const checks = restoreOnly ? [] : [...candidates];
      if (isIdle() && callableStatus()) {
        const now = performance.now();
        // One recovery request per turn; its continuation yields before the next one starts.
        for (const item of pending) {
          if (item[1].nextCheckAt > now) continue;
          checks.push(item);
          break;
        }
      }
      for (const [id, candidate] of checks) {
        if (stopped) break;
        const restoring = pending.get(id) === candidate;
        const queue = restoring ? pending : candidates;
        if (queue.get(id) !== candidate) continue;
        if (restoring && !isIdle()) continue;
        const startedAt = performance.now();
        if (startedAt < candidate.nextCheckAt) {
          debug?.(`${id} poll deferred: next check due in ${Math.ceil(candidate.nextCheckAt - startedAt)}ms`);
          continue;
        }

        let status: unknown;
        let statusError: string | undefined;
        try {
          const tool = callableStatus();
          if (tool) {
            polling = restoring ? "recovery" : "tracked";
            debug?.(`${id} requesting bash_status`);
            // AFT clamps the offset to EOF and skips PTY screen replay in paging mode.
            const reply = await tool.execute(`${NAME}-${id}`, {
              task_id: id,
              output_mode: "raw",
              output_offset: Number.MAX_SAFE_INTEGER,
            });
            const details = fields(reply?.details);
            if (reply?.isError || details?.success === false) {
              statusError = `bash_status returned an error (code=${diagnosticToken(details?.code)})`;
            } else if (details?.success !== true) {
              statusError = "bash_status returned no structured success flag";
            } else {
              status = details.status;
            }
            debug?.(`${id} bash_status returned in ${Math.round(performance.now() - startedAt)}ms: status=${diagnosticToken(status)}`);
          } else {
            if (restoring) continue;
            statusError = statusTool ? "loadout helper is inactive" : "no callable AFT bash_status";
          }
        } catch (error) {
          statusError = `bash_status failed (${errorLabel(error)})`;
        }
        if (stopped) {
          debug?.(`${id} status ignored: session changed during the check`);
          return;
        }
        if (queue.get(id) !== candidate) {
          debug?.(`${id} status ignored: task is no longer tracked`);
          continue;
        }

        if (TERMINAL.has(status)) {
          queue.delete(id);
          if (status === "fate_unknown") {
            reportError(`${id}: AFT reported fate_unknown; stopped tracking, but the task may still be running.`);
          }
          debug?.(`${id} removed: AFT reported terminal status ${diagnosticToken(status)}`);
        } else if (LIVE.has(status)) {
          debug?.(`${id} kept: AFT reported ${diagnosticToken(status)}${candidate.unknownSince === undefined ? "" : "; uncertainty cleared"}`);
          candidate.unknownSince = undefined;
          candidate.lastStatusError = undefined;
          candidate.nextCheckAt = startedAt + POLL_MS;
          if (restoring) {
            pending.delete(id);
            candidates.set(id, candidate);
          }
        } else {
          const checkedAt = performance.now();
          candidate.unknownSince ??= checkedAt;
          candidate.nextCheckAt = checkedAt + RETRY_MS;
          const problem = statusError ?? `bash_status returned a missing or unrecognized status (${diagnosticToken(status)})`;
          if (problem !== candidate.lastStatusError) {
            candidate.lastStatusError = problem;
            if (!restoring) reportError(`${id}: ${problem}. Keeping the task under observation; will retry.`);
          }
          debug?.(
            `${id} kept: uncertain for ${Math.round(checkedAt - candidate.unknownSince)}ms; ` +
            `retry in ${RETRY_MS}ms, drop after ${UNKNOWN_LIMIT_MS}ms of uncertainty`,
          );
          expireUnknown();
          if (!queue.has(id)) continue;
        }
        if (!restoring || LIVE.has(status)) syncTasks();
        else reconcileTimer();
      }
    } finally {
      polling = undefined;
      scheduleRecovery();
    }
  }

  function resolveTools(loadout: ToolLoadout): void {
    if (stopped) return;
    const tools = pi.getAllTools();
    const bashSource = tools.find((tool) => tool.name === "bash")?.sourceInfo.path;
    const statusSource = tools.find((tool) => tool.name === STATUS)?.sourceInfo.path;
    bashFromAft = bashSource?.replaceAll("\\", "/").endsWith(AFT_ENTRY) === true;
    const fromAft = bashFromAft && bashSource === statusSource;
    statusTool = fromAft ? loadout.callable.find((tool) => tool.name === STATUS) : undefined;
    let loadoutError: string | undefined;
    if (!bashFromAft) loadoutError = "bash is not registered by the supported AFT extension";
    else if (!fromAft) loadoutError = "bash_status is not registered by the same AFT extension as bash";
    else if (!statusTool) loadoutError = "AFT bash_status is not callable";
    if (loadoutError !== lastLoadoutError) {
      lastLoadoutError = loadoutError;
      if (loadoutError) reportError(`Background tracking unavailable: ${loadoutError}.`);
    }
    if (debug) {
      const line = `loadout: bashRegistered=${!!bashSource} statusRegistered=${!!statusSource} ` +
        `fromSameAFT=${!!fromAft} statusCallable=${!!statusTool}`;
      if (line !== lastLoadoutLog) {
        lastLoadoutLog = line;
        debug(line);
      }
    }
    scheduleRecovery(true);
  }

  function observeResult(event: ToolResultEvent): void {
    if (stopped || event.toolName !== "bash" || !bashFromAft) return;
    if (event.isError) {
      debug?.("bash result ignored: tool reported an error");
      return;
    }
    const details = fields(event.details);
    if (!details) {
      reportError("Unexpected AFT bash result: no structured details; not tracking it.");
      return;
    }
    const id = details.task_id;
    const validId = isBashTaskId(id);
    if (details.exit_code != null || details.duration_ms != null) {
      debug?.(`${validId ? id + " " : ""}bash result ignored: has final-result fields`);
      return;
    }
    // AFT's successful inline rewrites can have neither exit fields nor a task ID.
    if (id == null) {
      debug?.("bash result ignored: no background task ID");
      return;
    }
    if (!validId) {
      reportError("Unexpected AFT bash result: invalid background task ID; not tracking it.");
      return;
    }
    if (candidates.has(id)) {
      debug?.(`${id} handoff ignored: task already tracked`);
      return;
    }

    if (!callableStatus()) {
      missedHandoff = true;
      const reason = statusTool ? "loadout helper is inactive" : "no callable AFT bash_status";
      reportError(`${id}: cannot track background handoff: ${reason}.`);
      return;
    }

    const display = prepareDisplay?.(fields(event.input), performance.now());
    pending.delete(id);
    candidates.set(id, { nextCheckAt: 0, display });
    debug?.(`${id} tracking background handoff; candidates=${candidates.size}`);
    syncTasks();
  }

  function enqueueRecovery(tasks: readonly RecoveryTask[]): void {
    if (stopped) return;
    let visibleDisplayChanged = false;
    for (const { id, display } of tasks) {
      const live = candidates.get(id);
      const existing = live ?? pending.get(id);
      if (existing && !existing.display && display) {
        existing.display = display;
        if (live) visibleDisplayChanged = true;
      }
      if (!existing && !recoveryIds.has(id)) pending.set(id, { display, nextCheckAt: 0 });
      recoveryIds.add(id);
    }
    if (visibleDisplayChanged) syncTasks();
    else reconcileTimer();
    scheduleRecovery();
  }

  function recoverySnapshot() {
    return {
      tasks: [...candidates, ...pending].map(([id, { display }]) => ({ id, display })),
      incomplete: missedHandoff,
    };
  }

  function stop(): void {
    // A status request can still settle after Pi invalidates this runtime's UI context.
    stopped = true;
    debug = undefined;
    statusTool = undefined;
    if (recoveryTurn !== undefined) clearImmediate(recoveryTurn);
    recoveryTurn = undefined;
    pending.clear();
    recoveryIds.clear();
    candidates.clear();
    syncTasks();
  }

  const tasks: ReadonlyMap<string, ActivityTask> = candidates;
  return { tasks, resolveTools, observeResult, enqueueRecovery, recoverySnapshot, scheduleRecovery, stop };
}
