import type { ExtensionAPI, ToolLoadout, ToolResultEvent } from "@earendil-works/pi-coding-agent";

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
type Candidate = {
  display?: TaskDisplay; unknownSince?: number; nextCheckAt: number; lastStatusError?: string;
  snapshotNext?: boolean; loggedLive?: string; unchanged?: number; lastIssue?: string;
};

type TrackerOptions = {
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">;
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

// Journal fields never include error messages, stacks, unknown statuses, or the tool's output.
const ERROR_NAMES = new Set(["Error", "TypeError", "RangeError", "AbortError", "BridgeError", "SubcCallError", "SubcFrameReadTimeoutError", "BridgeTransportUnknownOutcomeError"]);
function journalToken(value: unknown, allowed: Set<string>): string {
  return value == null || value === "" ? "none" : typeof value === "string" && allowed.has(value) ? value : "other";
}
const ERROR_CODES = new Set(["ABORT_ERR", "ENOENT", "EACCES", "EPERM", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "EIO", "ENOSPC", "EINVAL",
  "not_found", "task_not_found", "artifact_refused", "invalid_request", "permission_denied", "permission_required", "cancelled", "timeout", "transport_unavailable"]);

export function createActivityTracker({ pi, isIdle, reportError, debug, prepareDisplay, onChange }: TrackerOptions) {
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
  let lastHelperActive: boolean | undefined;
  let lastLoadoutError: string | undefined;
  let foregroundResults = 0, inlineResults = 0;

  let checking: { id: string; phase: string; at: number; slow: boolean } | undefined;
  debug?.(`tracking.start pollMs=${POLL_MS} retryMs=${RETRY_MS} uncertaintyLimitMs=${UNKNOWN_LIMIT_MS}`);

  function notePollPause(reason: string): void {
    if (!debug || pollPauseLogged) return;
    pollPauseLogged = true;
    debug(`poll paused: ${reason}; candidates=${candidates.size}`);
  }

  function callableStatus() {
    if (!statusTool) return undefined;
    const active = pi.getActiveTools().includes(LOADOUT_HELPER);
    if (debug && active !== lastHelperActive) {
      lastHelperActive = active;
      debug(`loadout.helper active=${active}`);
    }
    return active ? statusTool : undefined;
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
        debug?.(`status.expired id=${id} phase=tracked uncertainMs=${Math.round(now - candidate.unknownSince)} ${candidate.lastIssue}`);
        expired++;
      }
    }
    let unrestored = 0;
    if (isIdle()) {
      for (const [id, candidate] of pending) {
        if (candidate.unknownSince !== undefined && now - candidate.unknownSince >= UNKNOWN_LIMIT_MS) {
          pending.delete(id);
          debug?.(`status.expired id=${id} phase=recovery uncertainMs=${Math.round(now - candidate.unknownSince)} ${candidate.lastIssue}`);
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
      if (!stopped) {
        debug?.(`poll.failure error=${journalToken(fields(error)?.name, ERROR_NAMES)} code=${journalToken(fields(error)?.code, ERROR_CODES)}`);
        reportError(`Unexpected polling failure (${errorLabel(error)}).`);
      }
    });
  }

  async function checkCandidates(restoreOnly: boolean): Promise<void> {
    if (stopped) return;
    if (checking && !checking.slow && performance.now() - checking.at >= POLL_MS) {
      checking.slow = true;
      debug?.(`status.waiting id=${checking.id} phase=${checking.phase} elapsedMs=${Math.round(performance.now() - checking.at)}`);
    }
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
        if (startedAt < candidate.nextCheckAt) continue;

        const phase = restoring ? "recovery" : "tracked";
        const snapshot = candidate.snapshotNext === true;
        let errorCode: unknown;
        let issue: string | undefined;
        let status: unknown;
        let statusError: string | undefined;
        try {
          const tool = callableStatus();
          if (tool) {
            polling = restoring ? "recovery" : "tracked";
            if (debug) {
              checking = { id, phase, at: startedAt, slow: false };
              if (restoring || candidate.loggedLive === undefined) debug(`status.request id=${id} phase=${phase} query=${snapshot ? "snapshot" : "eof"}`);
            }
            if (snapshot) candidate.snapshotNext = false;
            // EOF paging avoids replaying a healthy PTY; an ordinary snapshot can outlive its output file.
            const reply = await tool.execute(`${NAME}-${id}`, snapshot ? { task_id: id } : {
              task_id: id, output_mode: "raw", output_offset: Number.MAX_SAFE_INTEGER,
            });
            const details = fields(reply?.details);
            if (reply?.isError || details?.success === false) {
              errorCode = details?.code;
              if (debug) issue = `outcome=tool_error code=${journalToken(errorCode, ERROR_CODES)}`;
              statusError = `bash_status returned an error (code=${diagnosticToken(details?.code)})`;
            } else if (details?.success !== true) {
              issue = "outcome=missing_success";
              statusError = "bash_status returned no structured success flag";
            } else {
              status = details.status;
            }
          } else {
            if (restoring) continue;
            issue = `outcome=unavailable reason=${statusTool ? "helper_inactive" : "no_status_tool"}`;
            statusError = statusTool ? "loadout helper is inactive" : "no callable AFT bash_status";
          }
        } catch (error) {
          errorCode = fields(error)?.code;
          if (debug) issue = `outcome=exception error=${journalToken(fields(error)?.name, ERROR_NAMES)} code=${journalToken(errorCode, ERROR_CODES)}`;
          statusError = `bash_status failed (${errorLabel(error)})`;
        }
        const slow = checking?.slow;
        checking = undefined;
        if (stopped) return;
        const ignored = queue.get(id) !== candidate;
        const live = LIVE.has(status), terminal = TERMINAL.has(status);
        if (debug) {
          if (!ignored && live && !restoring && candidate.loggedLive === status) {
            candidate.unchanged = (candidate.unchanged ?? 0) + 1;
            if (slow) debug(`status.returned id=${id} phase=${phase} elapsedMs=${Math.round(performance.now() - startedAt)}`);
          } else {
            const result = live || terminal ? `outcome=${live ? "live" : "terminal"} status=${status}`
              : issue ?? `outcome=${status == null ? "missing_status" : "unknown_status"}`;
            debug(`status.result id=${id} phase=${phase} ${result} elapsedMs=${Math.round(performance.now() - startedAt)} ` +
              `unchanged=${candidate.unchanged ?? 0}${ignored ? " ignored=not_tracked" : ""}`);
            candidate.unchanged = 0;
            candidate.loggedLive = live ? status as string : undefined;
            candidate.lastIssue = live || terminal ? undefined : result;
          }
        }
        if (ignored) continue;
        if (!snapshot && errorCode === "artifact_refused") {
          // Leave the snapshot due without extending the deadline for an unconfirmed status.
          candidate.snapshotNext = true;
          candidate.unknownSince ??= performance.now();
          if (!restoring) syncTasks();
          continue;
        }
        if (terminal) {
          queue.delete(id);
          if (status === "fate_unknown") {
            reportError(`${id}: AFT reported fate_unknown; stopped tracking, but the task may still be running.`);
          }
        } else if (live) {
          if (restoring || candidate.unknownSince !== undefined) debug?.(`status.confirmed id=${id} phase=${phase} previouslyUncertain=${candidate.unknownSince !== undefined}`);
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
          debug?.(`status.retry id=${id} phase=${phase} delayMs=${RETRY_MS} uncertainMs=${Math.round(checkedAt - candidate.unknownSince)}`);
          expireUnknown();
          if (!queue.has(id)) continue;
        }
        if (!restoring || live) syncTasks();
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
      const line = `loadout.resolve bashRegistered=${!!bashSource} bashFromAFT=${bashFromAft} statusRegistered=${!!statusSource} ` +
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
      debug?.("handoff.skip reason=tool_error");
      return;
    }
    const details = fields(event.details);
    if (!details) {
      debug?.("handoff.skip reason=missing_details");
      reportError("Unexpected AFT bash result: no structured details; not tracking it.");
      return;
    }
    const id = details.task_id;
    const validId = isBashTaskId(id);
    if (details.exit_code != null || details.duration_ms != null) {
      if (debug && ++foregroundResults === 1) debug("handoff.skip reason=foreground_result");
      return;
    }
    // AFT's successful inline rewrites can have neither exit fields nor a task ID.
    if (id == null) {
      if (debug && ++inlineResults === 1) debug("handoff.skip reason=no_task_id");
      return;
    }
    if (!validId) {
      debug?.("handoff.skip reason=invalid_task_id");
      reportError("Unexpected AFT bash result: invalid background task ID; not tracking it.");
      return;
    }
    if (candidates.has(id)) {
      debug?.(`handoff.skip id=${id} reason=already_tracked`);
      return;
    }

    if (!callableStatus()) {
      missedHandoff = true;
      debug?.(`handoff.skip id=${id} reason=${statusTool ? "helper_inactive" : "no_status_tool"}`);
      const reason = statusTool ? "loadout helper is inactive" : "no callable AFT bash_status";
      reportError(`${id}: cannot track background handoff: ${reason}.`);
      return;
    }

    const display = prepareDisplay?.(fields(event.input), performance.now());
    pending.delete(id);
    candidates.set(id, { nextCheckAt: 0, display });
    debug?.(`handoff.accept id=${id} tracked=${candidates.size} hasDisplay=${!!display}`);
    syncTasks();
  }

  function enqueueRecovery(tasks: readonly RecoveryTask[], source: "history" | "snapshot"): void {
    if (stopped) return;
    debug?.(`recovery.source source=${source} count=${tasks.length}`);
    let visibleDisplayChanged = false;
    for (const { id, display } of tasks) {
      const live = candidates.get(id);
      const existing = live ?? pending.get(id);
      if (existing && !existing.display && display) {
        existing.display = display;
        if (live) visibleDisplayChanged = true;
      }
      if (!existing && !recoveryIds.has(id)) {
        pending.set(id, { display, nextCheckAt: 0 });
        debug?.(`recovery.candidate id=${id} source=${source} hasDisplay=${!!display}`);
      }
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
    if (debug) {
      for (const [id, task] of candidates) if (task.unchanged) debug(`status.summary id=${id} phase=tracked unchanged=${task.unchanged}`);
      debug(`tracking.stop tracked=${candidates.size} pending=${pending.size} inFlight=${checking?.id ?? "none"} foregroundResults=${foregroundResults} inlineResults=${inlineResults}`);
    }
    checking = undefined;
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
