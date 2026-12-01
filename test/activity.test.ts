import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, test, type TestContext } from "node:test";
import type { ExtensionAPI, ToolDefinition, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import extension from "../extensions/index.ts";
import herdrBridge from "../examples/aft-bash-activity-herdr-bridge.ts";

const ACTIVITY = "aft-bash:background-activity";
const HERDR = "herdr:busy";
const herdrEnv = {
  HERDR_ENV: "1",
  HERDR_PANE_ID: "test-pane",
  HERDR_SOCKET_PATH: "/unused-test-socket",
};

function setEnv(t: TestContext, env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

beforeEach((t) => {
  assert.ok("after" in t);
  const agentDir = mkdtempSync(join(tmpdir(), "aft-bash-activity-test-"));
  setEnv(t, { PI_CODING_AGENT_DIR: agentDir, TMPDIR: agentDir, TMP: agentDir, TEMP: agentDir });
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
});

function configPath() {
  return join(process.env.PI_CODING_AGENT_DIR!, "extensions", "pi-aft-bash-activity", "config.json");
}

function writeConfig(contents: string) {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function createBus() {
  const emitter = new EventEmitter();
  const emitted: { channel: string; data: unknown }[] = [];
  const listenerErrors: { channel: string; error: unknown }[] = [];
  return {
    emitted,
    listenerErrors,
    events: {
      on: (channel: string, handler: (data: unknown) => void) => {
        const reportingHandler = (data: unknown) => {
          try {
            handler(data);
          } catch (error) {
            listenerErrors.push({ channel, error });
          }
        };
        emitter.on(channel, reportingHandler);
        return () => emitter.off(channel, reportingHandler);
      },
      emit: (channel: string, data: unknown) => {
        emitted.push({ channel, data });
        emitter.emit(channel, data);
      },
    },
  };
}

const aftPath = "/test/node_modules/@cortexkit/aft-pi/dist/index.js";

function sessionHistory() {
  type Entry = { id: string; parentId: string | null; type: string; message?: object };
  const entries = new Map<string, Entry>();
  let leaf: Entry | undefined;
  let reads = 0;
  const add = (type: string, message?: object) => {
    leaf = { id: String(entries.size + 1), parentId: leaf?.id ?? null, type, message };
    entries.set(leaf.id, leaf);
  };
  return {
    getSessionId: () => "test-session",
    getHeader: () => null,
    getLeafId: () => leaf?.id ?? null,
    getLeafEntry: () => { reads++; return leaf; },
    getEntry: (id: string) => { reads++; return entries.get(id); },
    get reads() { return reads; },
    filler: () => add("model_change"),
    branch(id: string | null) { leaf = id === null ? undefined : entries.get(id); },
    record(id: string, command: string, details: object = { task_id: id }) {
      const callId = `call-${entries.size}`;
      add("message", { role: "assistant", timestamp: Date.now(), content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command } }] });
      add("message", { role: "toolResult", toolName: "bash", toolCallId: callId, details, timestamp: Date.now(), isError: false });
    },
  };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
async function waitUntil(predicate: () => boolean) {
  for (let i = 0; i < 1_000 && !predicate(); i++) await nextTurn();
  assert.ok(predicate(), "condition did not become true");
}

const running = { success: true, status: "running" };
const completed = { success: true, status: "completed" };

function startSession(t: TestContext, {
  herdr = false, mode = "tui", tuiMode = "fullscreen", worker = false, bridge, idle = false, reason = "startup",
  bashPath = aftPath, statusPath = aftPath, statusCallable = true, helperActive = true,
  history = sessionHistory(), initialStatuses = new Map(), readStatus, cwd = "/test",
  theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text },
}: {
  herdr?: boolean;
  mode?: "tui" | "rpc";
  reason?: "startup" | "reload" | "fork";
  cwd?: string;
  tuiMode?: "regular" | "fullscreen";
  worker?: boolean;
  idle?: boolean;
  bridge?: (pi: ExtensionAPI) => void;
  bashPath?: string;
  statusPath?: string;
  statusCallable?: boolean;
  helperActive?: boolean;
  history?: ReturnType<typeof sessionHistory>;
  initialStatuses?: Map<unknown, unknown>;
  readStatus?: (params: { task_id: string; output_offset?: number; stderr_offset?: number; output_mode?: string }) => unknown;
  theme?: { fg(color: string, text: string): string; bold(text: string): string };
} = {}) {
  setEnv(t, {
    HERDR_ENV: herdr ? herdrEnv.HERDR_ENV : undefined,
    HERDR_PANE_ID: herdr ? herdrEnv.HERDR_PANE_ID : undefined,
    HERDR_SOCKET_PATH: herdr ? herdrEnv.HERDR_SOCKET_PATH : undefined,
    MAGIC_CONTEXT_PI_SUBAGENT: worker ? "1" : undefined,
  });
  const listeners = new Map<string, (event: unknown, ctx: unknown) => void | Promise<void>>();
  const bus = createBus();
  const notices: { message: string; level: string }[] = [];
  const widgets = new Map<string, Component & { dispose?(): void }>();
  const statusCalls: unknown[] = [];
  const statuses = new Map(initialStatuses);
  let idleNow = idle;
  const clearWidgets = () => {
    for (const widget of widgets.values()) widget.dispose?.();
    widgets.clear();
  };
  let renderRequests = 0;
  const tui = { mode: tuiMode, requestRender: () => renderRequests++ };
  const ctx = {
    mode,
    hasUI: true,
    cwd,
    sessionManager: history,
    isIdle: () => idleNow,
    ui: {
      notify: (message: string, level: string) => notices.push({ message, level }),
      setWidget(key: string, factory?: (tui: object, theme: object) => Component & { dispose?(): void }) {
        widgets.get(key)?.dispose?.();
        widgets.delete(key);
        if (factory) widgets.set(key, factory(tui, theme));
        tui.requestRender();
      },
    },
  };
  const activeTools = new Set(statusCallable ? ["bash", "bash_status"] : ["bash"]);
  const statusTool: ToolLoadout["callable"][number] = {
    name: "bash_status",
    label: "bash_status",
    description: "Return task status",
    parameters: {},
    execute: async (_callId, params) => {
      const request = params as { task_id: string };
      statusCalls.push(request.task_id);
      const value = readStatus ? await readStatus(request) : statuses.get(request.task_id);
      if (value instanceof Error) throw value;
      return { content: [], details: await value };
    },
  };
  let helper: ToolDefinition;
  const selectTools = (hasHelper: boolean, hasStatus: boolean) => {
    activeTools.clear();
    activeTools.add("bash");
    if (hasStatus) activeTools.add("bash_status");
    if (!hasHelper) return;
    const callable = hasStatus ? [statusTool] : [];
    // Pi calls prepareLoadout before publishing the new active tool list.
    helper.prepareLoadout?.({
      declared: callable,
      callable,
      registered: [statusTool],
      getExposure: () => "direct",
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    });
    activeTools.add(helper.name);
  };
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>) => listeners.set(event, handler),
    events: bus.events,
    getAllTools: () => [
      { name: "bash", sourceInfo: { path: bashPath } },
      { name: "bash_status", sourceInfo: { path: statusPath } },
    ],
    getActiveTools: () => [...activeTools],
    registerTool: (tool: ToolDefinition) => {
      helper = tool;
      selectTools(helperActive, statusCallable);
    },
  };
  const api = pi as unknown as ExtensionAPI;
  bridge?.(api);
  extension(api);
  const emit = (name: string, event: unknown) => listeners.get(name)?.(event, ctx);
  emit("session_start", { reason });
  let stopped = false;
  const shutdown = (reason: "quit" | "reload" = "quit") => {
    if (stopped) return;
    stopped = true;
    return emit("session_shutdown", { reason });
  };
  t.after(() => shutdown());
  return {
    emitted: bus.emitted,
    notices,
    setIdle: (value: boolean) => { idleNow = value; },
    settled: () => emit("agent_settled", {}),
    async branch(id: string | null, earlierListener?: Promise<unknown>) {
      const oldLeafId = history.getLeafId();
      emit("session_before_tree", { preparation: { oldLeafId, targetId: id } });
      history.branch(id);
      if (earlierListener) await earlierListener;
      emit("session_tree", { oldLeafId, newLeafId: id });
    },
    selectTools,
    bashResult: (details: unknown, input: unknown = {}) => emit("tool_result", { toolName: "bash", isError: false, details, input }),
    statusCalls,
    statuses,
    lines: (width = 80) => widgets.values().next().value?.render(width) ?? [],
    invalidateWidgets: () => { for (const widget of widgets.values()) widget.invalidate(); },
    setTuiMode: (mode: typeof tui.mode) => { tui.mode = mode; },
    get renderRequests() { return renderRequests; },
    clearWidgets,
    shutdown,
  };
}

test("one activity pair for multiple background handoffs, even outside Herdr without a bridge", (t) => {
  const session = startSession(t);
  assert.equal(session.emitted.length, 0);
  session.bashResult({ task_id: "bash-0123456789abcdef" });
  session.bashResult({ task_id: "bash-fedcba9876543210" });
  assert.deepEqual([...session.emitted], [{ channel: ACTIVITY, data: { active: true } }]);
  session.shutdown();
  assert.deepEqual(session.emitted, [
    { channel: ACTIVITY, data: { active: true } },
    { channel: ACTIVITY, data: { active: false } },
  ]);
});

test("the tracker does not emit Herdr events directly, even in a Herdr pane", (t) => {
  const session = startSession(t, { herdr: true });
  session.bashResult({ task_id: "bash-0123456789abcdef" });
  session.shutdown();
  assert.deepEqual(session.emitted.map(({ channel }) => channel), [ACTIVITY, ACTIVITY]);
});

test("the optional bridge forwards one balanced Herdr pair in a Herdr pane", (t) => {
  const session = startSession(t, { herdr: true, bridge: herdrBridge });
  session.bashResult({ task_id: "bash-0123456789abcdef" });
  session.bashResult({ task_id: "bash-fedcba9876543210" });
  session.shutdown();
  assert.deepEqual(session.emitted, [
    { channel: ACTIVITY, data: { active: true } },
    { channel: HERDR, data: { active: true } },
    { channel: ACTIVITY, data: { active: false } },
    { channel: HERDR, data: { active: false } },
  ]);
});

test("the optional bridge does not forward activity outside Herdr", (t) => {
  const session = startSession(t, { bridge: herdrBridge });
  session.bashResult({ task_id: "bash-0123456789abcdef" });
  session.shutdown();
  assert.deepEqual(session.emitted.map(({ channel }) => channel), [ACTIVITY, ACTIVITY]);
});

test("the bridge refuses a malformed event without emitting a Herdr release", (t) => {
  setEnv(t, herdrEnv);
  const bus = createBus();
  herdrBridge({ events: bus.events } as unknown as ExtensionAPI);
  const invalid = { active: "false" };
  bus.events.emit(ACTIVITY, invalid);
  assert.deepEqual(bus.emitted, [{ channel: ACTIVITY, data: invalid }]);
  assert.equal(bus.listenerErrors.length, 1);
  assert.equal(bus.listenerErrors[0].channel, ACTIVITY);
  const { error } = bus.listenerErrors[0];
  assert.ok(error instanceof TypeError);
  assert.match(error.message, /requires a boolean active field/);
});

test("an inactive session emits no activity at shutdown", (t) => {
  const session = startSession(t);
  session.shutdown();
  assert.deepEqual(session.emitted, []);
});

test("RPC and delegated TUI sessions skip config and do not track handoffs", (t) => {
  writeConfig('{');
  for (const options of [{ mode: "rpc" as const }, { worker: true }]) {
    const session = startSession(t, options);
    session.bashResult({ task_id: "bash-0123456789abcdef" });
    session.shutdown();
    assert.deepEqual(session.emitted, []);
    assert.deepEqual(session.notices, []);
  }
});

test("inline successes produce no UI errors; invalid background handoffs produce a named UI error", (t) => {
  const session = startSession(t);
  const errors = () => session.notices.filter(({ level }) => level === "error");
  session.bashResult({ task_id: "bash-0011223344556677", exit_code: 0, duration_ms: 20 });
  session.bashResult({});
  assert.deepEqual(errors(), []);
  session.bashResult({ task_id: "not-a-bash-task" });
  assert.deepEqual(session.emitted, []);
  const reported = errors();
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /^\[pi-aft-bash-activity\].*invalid background task ID/);
});

function controlClock(t: TestContext) {
  let now = 0;
  type Interval = { period: number; next: number; run: () => void; unref(): Interval };
  const intervals = new Set<Interval>();
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setInterval", (run: () => void, period: number) => {
    const interval: Interval = { run, period, next: now + period, unref: () => interval };
    intervals.add(interval);
    return interval;
  });
  t.mock.method(globalThis, "clearInterval", (interval: Interval) => intervals.delete(interval));
  return {
    get activeIntervals() { return intervals.size; },
    async advance(ms: number) {
      const end = now + ms;
      while (true) {
        const next = [...intervals].reduce((min, interval) => Math.min(min, interval.next), Infinity);
        if (next > end) break;
        now = next;
        for (const interval of intervals) {
          if (interval.next !== next) continue;
          interval.next += interval.period;
          interval.run();
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      now = end;
    },
  };
}

const first = "bash-0123456789abcdef";
const second = "bash-fedcba9876543210";

test("unsupported or unavailable AFT tools report why tracking is unavailable", async (t) => {
  const clock = controlClock(t);
  const cases = [
    [{ bashPath: "/test/another-extension/index.ts" }, /bash is not registered by the supported AFT extension/],
    [{ statusPath: "/test/another-extension/index.ts" }, /bash_status is not registered by the same AFT extension/],
    [{ statusCallable: false }, /AFT bash_status is not callable/],
    [{ helperActive: false }, /the loadout helper is inactive/],
  ] as const;
  for (const [options, reason] of cases) {
    const session = startSession(t, { idle: true, ...options });
    assert.equal(session.notices.length, 1);
    assert.equal(session.notices[0].level, "error");
    assert.match(session.notices[0].message, reason);

    session.bashResult({ task_id: first }, { command: "npm test" });
    await clock.advance(4_000);
    assert.deepEqual(session.emitted, []);
    assert.deepEqual(session.lines(), []);
    assert.deepEqual(session.statusCalls, []);
    assert.equal(clock.activeIntervals, 0);
    session.shutdown();
  }
});

test("a missing config enables both features without creating the file", (t) => {
  const session = startSession(t);
  session.bashResult({ task_id: first }, { command: "npm test" });
  assert.ok(session.lines().some((line) => line.includes("npm test")));
  assert.deepEqual(session.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
  assert.deepEqual(session.notices, []);
  assert.equal(existsSync(configPath()), false);
});

test("emitEvents false keeps the widget and status checks but emits no events", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"emitEvents": false}');
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }, { command: "npm test" });
  assert.ok(session.lines().some((line) => line.includes("npm test")));
  session.statuses.set(first, { success: true, status: "completed" });
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [first]);
  assert.deepEqual(session.lines(), []);
  session.shutdown();
  assert.deepEqual(session.emitted, []);
  assert.deepEqual(session.notices, []);
});

test("showWidget false keeps balanced events and status checks without rendering", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"showWidget": false}');
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }, { command: "npm test" });
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
  session.statuses.set(first, { success: true, status: "completed" });
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [first]);
  assert.deepEqual(session.emitted, [
    { channel: ACTIVITY, data: { active: true } },
    { channel: ACTIVITY, data: { active: false } },
  ]);
  assert.equal(session.renderRequests, 0);
  assert.deepEqual(session.notices, []);
});

test("disabling events and the widget skips tracking until reload reads updated flags", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"emitEvents": false, "showWidget": false}');
  const session = startSession(t, { idle: true });
  writeConfig('{"emitEvents": true, "showWidget": false}');
  session.bashResult({ task_id: first }, { command: "npm test" });
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, []);
  assert.deepEqual(session.emitted, []);
  assert.equal(session.renderRequests, 0);
  assert.equal(clock.activeIntervals, 0);
  assert.deepEqual(session.notices, []);
  session.shutdown();

  const restarted = startSession(t, { reason: "reload" });
  restarted.bashResult({ task_id: first }, { command: "npm test" });
  assert.deepEqual(restarted.lines(), []);
  assert.deepEqual(restarted.notices, []);
  assert.deepEqual(restarted.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
});

test("invalid or unreadable config uses the default widget and events and leaves the journal off", async (t) => {
  const invalidConfigs = [
    ['{"emitEvents": false,', /invalid JSON/],
    ['null', /JSON object/],
    ['[]', /JSON object/],
    ['{"emitEvents": false, "showWiget": false}', /unknown.*showWiget/],
    ['{"emitEvents": false, "showWidget": "false"}', /showWidget.*boolean/],
    ['{"emitEvents": 0, "showWidget": false}', /emitEvents.*boolean/],
    ['{"debugLogging": true, "showWidget": 0}', /showWidget.*boolean/],
    // FreeBSD can return directory data instead of rejecting the read.
    [undefined, process.platform === "freebsd" ? /could not read|invalid JSON/ : /could not read/],
  ] as const;
  for (const [contents, reason] of invalidConfigs) {
    if (contents === undefined) {
      rmSync(configPath());
      mkdirSync(configPath());
    } else {
      writeConfig(contents);
    }
    const session = startSession(t);
    assert.equal(session.notices.length, 1);
    const [notice] = session.notices;
    assert.equal(notice.level, "error");
    assert.match(notice.message, /^\[pi-aft-bash-activity\]/);
    assert.ok(notice.message.includes(configPath()));
    assert.match(notice.message, reason);
    session.bashResult({ task_id: first }, { command: "npm test" });
    assert.ok(session.lines().some((line) => line.includes("npm test")));
    assert.deepEqual(session.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
    await session.shutdown();
    assert.equal(existsSync(journalRoot()), false);
  }
});

test("widget puts the command below the description or placeholder for every task", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { idle: true });
  assert.deepEqual(session.lines(), []);
  session.bashResult({ task_id: first }, { command: "npm run build", description: "Build frontend" });
  session.bashResult({ task_id: second }, { command: "cargo test --workspace", description: "\x1b[31m\u2028\u202e" });
  session.bashResult({ task_id: first }, { command: "duplicate" });
  assert.deepEqual(session.lines(), [
    "● AFT Bash tasks",
    "├─ ⠋ 0s  Build frontend",
    "│  └─ npm run build",
    "└─ ⠋ 0s  <no description>",
    "   └─ cargo test --workspace",
  ]);
  const initial = session.lines();
  const renders = session.renderRequests;
  await clock.advance(80);
  assert.notDeepEqual(session.lines(), initial);
  assert.ok(session.renderRequests > renders);
  assert.deepEqual(session.statusCalls, []);

  session.statuses.set(first, { success: true, status: "running", command: "AFT wrapper", elapsed_ms: 134_900 });
  session.statuses.set(second, { success: true, status: "running", started_at: Date.now() - 60_000 });
  await clock.advance(3_920);
  assert.deepEqual(session.statusCalls, [first, second]);
  assert.deepEqual(session.lines().map((line) => line.replace(/[\u2800-\u28ff]/gu, "◌")), [
    "● AFT Bash tasks",
    "├─ ◌ 4s  Build frontend",
    "│  └─ npm run build",
    "└─ ◌ 4s  <no description>",
    "   └─ cargo test --workspace",
  ]);
  await clock.advance(1_000);
  assert.match(session.lines()[1], /5s  Build frontend$/);
  assert.match(session.lines()[3], /5s  <no description>$/);
  assert.deepEqual(session.statusCalls, [first, second]);

  session.statuses.set(first, { success: true, status: "completed" });
  await clock.advance(3_000);
  assert.deepEqual(session.lines().map((line) => line.replace(/[\u2800-\u28ff]/gu, "◌")), [
    "● AFT Bash tasks",
    "└─ ◌ 8s  <no description>",
    "   └─ cargo test --workspace",
  ]);
  assert.deepEqual(session.emitted, [{ channel: ACTIVITY, data: { active: true } }]);

  session.statuses.set(second, { success: true, status: "completed" });
  await clock.advance(4_000);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.statusCalls, [first, second, first, second, second]);
  assert.deepEqual(session.emitted, [
    { channel: ACTIVITY, data: { active: true } }, { channel: ACTIVITY, data: { active: false } },
  ]);
  const stoppedRenders = session.renderRequests;
  await clock.advance(12_000);
  assert.equal(session.renderRequests, stoppedRenders);
  assert.equal(session.statusCalls.length, 5);
});

test("widget freezes uncertain time, resumes from the same handoff on recovery, and clears on expiry", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }, { command: "sleep 120" });
  await clock.advance(4_000);
  assert.match(session.lines().join("\n"), /4s\?  <no description>\n   └─ sleep 120$/);
  await clock.advance(4_000);
  assert.match(session.lines().join("\n"), /4s\?  <no description>\n   └─ sleep 120$/);
  session.statuses.set(first, { success: true, status: "running" });
  await clock.advance(8_000);
  assert.match(session.lines().join("\n"), /16s  <no description>\n   └─ sleep 120$/);
  session.statuses.delete(first);
  await clock.advance(4_000);
  assert.match(session.lines().join("\n"), /20s\?  <no description>\n   └─ sleep 120$/);
  await clock.advance(60_000);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
});

test("busy Pi shows independent elapsed times while AFT reports the tasks are running", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { initialStatuses: new Map([[first, running], [second, running]]) });
  await clock.advance(8_000);
  session.bashResult({ task_id: first }, { command: "first command" });
  assert.match(session.lines().join("\n"), /0s  <no description>\n   └─ first command$/m);
  await clock.advance(5_000);
  session.bashResult({ task_id: second }, { command: "second command" });
  assert.match(session.lines().join("\n"), /5s  <no description>\n│  └─ first command$/m);
  assert.match(session.lines().join("\n"), /0s  <no description>\n   └─ second command$/m);
  const redraws = session.renderRequests;
  await clock.advance(60_000);
  assert.ok(session.renderRequests > redraws);
  assert.match(session.lines().join("\n"), /1m 05s  <no description>\n│  └─ first command$/m);
  assert.match(session.lines().join("\n"), /1m 00s  <no description>\n   └─ second command$/m);
  await clock.advance(3_600_000);
  assert.match(session.lines().join("\n"), /1h 01m 05s  <no description>\n│  └─ first command$/m);
  assert.match(session.lines().join("\n"), /1h 01m 00s  <no description>\n   └─ second command$/m);
  assert.deepEqual(session.statusCalls.slice(0, 3), [first, first, second]);
});

test("busy Pi removes completed tasks promptly and releases activity only when the last one leaves", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { initialStatuses: new Map([[first, running], [second, running]]) });
  session.bashResult({ task_id: first }, { command: "first command" });
  session.bashResult({ task_id: second }, { command: "second command" });
  assert.equal(session.lines().length, 5);

  session.statuses.set(first, completed);
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [first, second]);
  assert.equal(session.lines().length, 3);
  assert.equal(session.lines()[2], "   └─ second command");
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }]);

  session.statuses.set(second, completed);
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [first, second, second]);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
  session.setIdle(true);
  session.settled();
  await clock.advance(4_000);
  assert.equal(session.statusCalls.length, 3);
  assert.equal(session.emitted.length, 2);
});

test("widget uses theme roles for the tree, text, and status without changing line widths", async (t) => {
  const clock = controlClock(t);
  const colors: Record<string, number> = { toolTitle: 36, accent: 35, muted: 37, warning: 31, text: 97, mdCode: 33, dim: 90 };
  const theme = {
    fg: (color: string, text: string) => `\x1b[${colors[color]}m${text}\x1b[39m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
  };
  const session = startSession(t, { idle: true, theme });
  session.bashResult({ task_id: first }, { command: "printf '🙂界'", description: "Build frontend" });
  session.bashResult({ task_id: second }, { command: "cargo test --workspace" });
  const { fg, bold } = theme;
  assert.deepEqual(session.lines(), [
    fg("toolTitle", bold("● AFT Bash tasks")),
    `${fg("dim", "├─")} ${fg("accent", "⠋")} ${fg("muted", "0s")}  ${fg("text", "Build frontend")}`,
    `${fg("dim", "│  └─")} ${fg("mdCode", "printf '🙂界'")}`,
    `${fg("dim", "└─")} ${fg("accent", "⠋")} ${fg("muted", "0s")}  ${fg("text", "<no description>")}`,
    `${fg("dim", "   └─")} ${fg("mdCode", "cargo test --workspace")}`,
  ]);
  const narrow = session.lines(16);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 16));
  assert.match(stripTerminalSequences(narrow[2]), /^│  └─ printf .*…$/);
  assert.match(narrow[2], /\x1b\[33mprintf [^\x1b]*\x1b\[(?:0|39)m…/u);
  assert.equal(stripTerminalSequences(session.lines(1)[1]), "⠋");

  session.statuses.set(second, { success: true, status: "running" });
  await clock.advance(4_000);
  const [, uncertain, , live] = session.lines();
  assert.ok(uncertain.includes(`${fg("muted", "4s")}${fg("warning", "?")}`));
  assert.ok(!live.includes(fg("warning", "?")));
  assert.match(stripTerminalSequences(uncertain), /4s\?  Build frontend$/);
  assert.match(stripTerminalSequences(live), /4s {3}<no description>$/);
});

test("spinner frames reuse the tree until visible tasks, elapsed seconds, width or theme change", async (t) => {
  const clock = controlClock(t);
  let builds = 0;
  let accent = 35;
  const theme = {
    fg: (role: string, text: string) => {
      if (role === "toolTitle") builds++;
      return role === "accent" ? `\x1b[${accent}m${text}\x1b[39m` : text;
    },
    bold: (text: string) => text,
  };
  const session = startSession(t, { idle: true, theme });
  session.bashResult({ task_id: first }, { command: "echo ⠋", description: "Print ⠋" });
  const initial = session.lines();
  assert.equal(builds, 1);
  for (let i = 0; i < 12; i++) {
    await clock.advance(80);
    const lines = session.lines();
    assert.strictEqual(session.lines(), lines);
    assert.match(stripTerminalSequences(lines[1]), /0s  Print ⠋$/);
    assert.equal(lines[2], initial[2]);
  }
  assert.notEqual(session.lines()[1], initial[1]);
  assert.equal(builds, 1);
  assert.deepEqual(session.statusCalls, []);

  await clock.advance(40);
  assert.match(session.lines()[1], /1s  Print ⠋$/);
  assert.equal(builds, 2);
  await clock.advance(250);
  session.bashResult({ task_id: second }, { command: "echo second" });
  assert.match(stripTerminalSequences(session.lines().join("\n")), /0s  <no description>\n   └─ echo second$/);
  assert.equal(builds, 3);
  assert.ok(session.lines(8).every((line) => visibleWidth(line) <= 8));
  assert.equal(builds, 4);
  assert.strictEqual(session.lines(8), session.lines(8));
  assert.equal(builds, 4);

  accent = 36;
  session.invalidateWidgets();
  assert.match(session.lines(8)[1], /\x1b\[36m/);
  assert.equal(builds, 5);
  assert.match(stripTerminalSequences(session.lines()[1]), /1s  Print ⠋$/);
  assert.equal(builds, 6);
  await clock.advance(750);
  assert.match(stripTerminalSequences(session.lines()[1]), /2s  Print ⠋$/);
  assert.match(stripTerminalSequences(session.lines().join("\n")), /0s  <no description>\n   └─ echo second$/);
  assert.equal(builds, 7);
  await clock.advance(250);
  assert.match(stripTerminalSequences(session.lines().join("\n")), /1s  <no description>\n   └─ echo second$/);
  assert.equal(builds, 8);
});

test("a frozen clock and unchanged status checks do not rebuild the tree", async (t) => {
  const clock = controlClock(t);
  let builds = 0;
  const theme = {
    fg: (role: string, text: string) => { if (role === "toolTitle") builds++; return text; },
    bold: (text: string) => text,
  };
  const session = startSession(t, { idle: true, theme });
  session.bashResult({ task_id: first }, { command: "sleep 120" });
  session.statuses.set(first, { success: true, status: "running" });
  await clock.advance(3_960);
  assert.match(session.lines().join("\n"), /3s  <no description>\n   └─ sleep 120$/);
  await clock.advance(40);
  assert.match(session.lines().join("\n"), /4s  <no description>\n   └─ sleep 120$/);
  assert.equal(builds, 2);
  assert.deepEqual(session.statusCalls, [first]);
  session.statuses.delete(first);
  await clock.advance(4_000);
  const frozen = session.lines();
  assert.match(frozen.join("\n"), /8s\?  <no description>\n   └─ sleep 120$/);
  assert.equal(builds, 3);
  await clock.advance(12_080);
  assert.match(session.lines().join("\n"), /8s\?  <no description>\n   └─ sleep 120$/);
  assert.notEqual(session.lines()[1], frozen[1]);
  assert.equal(builds, 3);
  assert.deepEqual(session.statusCalls, [first, first, first]);
  session.statuses.set(first, { success: true, status: "running" });
  await clock.advance(11_920);
  assert.match(session.lines().join("\n"), /32s  <no description>\n   └─ sleep 120$/);
  assert.equal(builds, 4);
});

test("widget fits single lines in a narrow pane without hiding tasks", (t) => {
  controlClock(t);
  const session = startSession(t);
  for (let i = 0; i < 11; i++) {
    session.bashResult({ task_id: `bash-${i.toString(16)}` }, { command: `echo ${i}\u2028🙂界\x1b[31m\nlong\x1b[0m` });
  }
  const full = session.lines();
  assert.equal(full.length, 23);
  assert.equal(full[2], "│  └─ echo 0 🙂界 long");
  assert.doesNotMatch(full.join(""), /[\x1b\u2028\n]/u);
  const narrow = session.lines(16);
  assert.equal(narrow.length, full.length);
  assert.match(stripTerminalSequences(narrow[1]), /^├─ ⠋ 0s  <no.*…$/);
  assert.match(stripTerminalSequences(narrow[2]), /^│  └─ echo 0.*…$/);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 16));
  const tiny = session.lines(1);
  assert.equal(tiny.length, full.length);
  assert.ok(tiny.every((line) => visibleWidth(line) <= 1));
  assert.deepEqual(session.statusCalls, []);
});

test("missing invocation text does not invent a row or release the Herdr hold", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }, { description: "Unusable" });
  session.statuses.set(first, { success: true, status: "running", command: "AFT wrapper", elapsed_ms: 2_000 });
  await clock.advance(4_000);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
  assert.deepEqual(session.statusCalls, [first]);
});

test("shutdown disposes animation and a pending status reply cannot restore the widget", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { idle: true });
  let resolveReply!: (value: unknown) => void;
  const reply = new Promise((resolve) => { resolveReply = resolve; });
  session.bashResult({ task_id: first }, { command: "sleep 120" });
  session.statuses.set(first, reply);
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [first]);
  assert.equal(session.lines().length, 3);
  session.shutdown();
  assert.deepEqual(session.lines(), []);
  const stoppedRenders = session.renderRequests;
  resolveReply({ success: true, status: "running", elapsed_ms: 8_000 });
  await clock.advance(4_000);
  assert.deepEqual(session.lines(), []);
  assert.equal(session.renderRequests, stoppedRenders);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
});


test("widget removes complete terminal sequences without swallowing later command text", (t) => {
  controlClock(t);
  const session = startSession(t);
  session.bashResult({ task_id: first }, {
    command: "printf \x1b[2Amore\x9b2K text\x1b]0;title\x1b\\\x1bPprivate\x1b\\",
    description: "\x1b[2A",
  });
  assert.deepEqual(session.lines().map(stripTerminalSequences), [
    "● AFT Bash tasks",
    "└─ ⠋ 0s  <no description>",
    "   └─ printf more text",
  ]);
});

test("host widget disposal before reload shutdown is not undone by a pending poll", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { idle: true });
  let resolveReply!: (value: unknown) => void;
  const reply = new Promise((resolve) => { resolveReply = resolve; });
  session.bashResult({ task_id: first }, { command: "sleep 120" });
  session.statuses.set(first, reply);
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [first]);
  assert.match(session.lines()[2], /sleep 120$/);
  assert.equal(clock.activeIntervals, 2);
  session.clearWidgets();
  assert.equal(clock.activeIntervals, 1);
  const renders = session.renderRequests;
  resolveReply({ success: false });
  await new Promise<void>((resolve) => setImmediate(resolve));
  await clock.advance(80);
  assert.deepEqual(session.lines(), []);
  assert.equal(session.renderRequests, renders);
  session.shutdown();
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
});

test("ordinary empty-state removal permits a later handoff to show the widget again", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }, { command: "sleep 1" });
  session.statuses.set(first, { success: true, status: "completed" });
  await clock.advance(4_000);
  assert.deepEqual(session.lines(), []);
  session.bashResult({ task_id: second }, { command: "sleep 120" });
  assert.match(session.lines()[2], /sleep 120$/);
});


test("regular mode renders no task rows and switching modes preserves tracking", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { tuiMode: "regular", idle: true, herdr: true, bridge: herdrBridge });
  session.bashResult({ task_id: first }, { command: "sleep 120", description: "Run in background" });
  session.statuses.set(first, { success: true, status: "running", elapsed_ms: 4_000 });
  const unchanged = session.renderRequests;
  assert.deepEqual(session.lines(), []);
  assert.equal(clock.activeIntervals, 1); // Only the AFT poll timer.
  await clock.advance(4_000);
  assert.equal(session.renderRequests, unchanged);
  assert.deepEqual(session.statusCalls, [first]);
  assert.deepEqual(session.emitted, [
    { channel: ACTIVITY, data: { active: true } }, { channel: HERDR, data: { active: true } },
  ]);

  session.setTuiMode("fullscreen");
  const firstFrame = session.lines();
  assert.equal(firstFrame.length, 3);
  assert.match(firstFrame[1], /4s  Run in background$/);
  assert.equal(clock.activeIntervals, 2);
  const beforeAnimation = session.renderRequests;
  await clock.advance(80);
  assert.ok(session.renderRequests > beforeAnimation);
  assert.notDeepEqual(session.lines(), firstFrame);
  assert.deepEqual(session.statusCalls, [first]);

  session.setTuiMode("regular");
  assert.deepEqual(session.lines(), []);
  assert.equal(clock.activeIntervals, 1);
  const beforeSecondPoll = session.renderRequests;
  await clock.advance(3_920);
  assert.equal(session.renderRequests, beforeSecondPoll);
  assert.deepEqual(session.statusCalls, [first, first]);
  session.shutdown();
  assert.equal(clock.activeIntervals, 0);
  assert.deepEqual(session.emitted, [
    { channel: ACTIVITY, data: { active: true } }, { channel: HERDR, data: { active: true } },
    { channel: ACTIVITY, data: { active: false } }, { channel: HERDR, data: { active: false } },
  ]);
});


test("same-session reload rechecks only the snapshot, includes tasks older than the history limit, and preserves display", async (t) => {
  const history = sessionHistory();
  for (let i = 0; i < 220; i++) history.filler();
  const old = startSession(t, { history });
  await waitUntil(() => history.reads >= 200);
  await nextTurn();
  old.bashResult({ task_id: first }, { command: "old command", description: "Preserved description" });
  old.bashResult({ task_id: second }, { command: "already done" });
  old.shutdown("reload");
  const reads = history.reads;
  const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running], [second, completed]]) });
  assert.deepEqual(restored.emitted, []);
  await waitUntil(() => restored.statusCalls.length === 2);
  await nextTurn();
  assert.equal(history.reads, reads);
  assert.deepEqual(restored.statusCalls, [first, second]);
  assert.deepEqual(restored.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
  assert.match(restored.lines().join("\n"), /Preserved description\n.*old command/);
  assert.doesNotMatch(restored.lines().join("\n"), /already done/);
});

test("re-enabling after a disabled reload merges the stale snapshot with new history", async (t) => {
  const history = sessionHistory();
  const old = startSession(t, { history });
  await nextTurn();
  old.bashResult({ task_id: first }, { command: "known before disabling" });
  old.shutdown("reload");
  writeConfig('{"emitEvents":false,"showWidget":false}');
  const disabled = startSession(t, { history, reason: "reload", idle: true });
  history.record(second, "started while off");
  disabled.shutdown("reload");
  assert.deepEqual(disabled.statusCalls, []);
  writeConfig('{}');
  const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running], [second, running]]) });
  await waitUntil(() => restored.lines().join("\n").includes("started while off"));
  assert.deepEqual(restored.statusCalls, [first, second]);
  assert.match(restored.lines().join("\n"), /known before disabling/);
  assert.deepEqual(restored.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
});

test("history restore bounds entry reads, probes every retained distinct ID serially and yields between probes", async (t) => {
  const history = sessionHistory();
  history.record(first, "beyond the search window");
  for (let i = 0; i < 220; i++) history.filler();
  const ids = Array.from({ length: 25 }, (_, i) => `bash-${(i + 100).toString(16)}`);
  for (const id of ids) history.record(id, `command ${id}`);
  history.record(ids[24], "duplicate");
  history.record(second, "inline", { task_id: second, duration_ms: 5 });
  let finish!: (result: unknown) => void;
  const gate = new Promise((resolve) => { finish = resolve; });
  const restored = startSession(t, { history, idle: true, initialStatuses: new Map<string, unknown>([
    ...ids.map((id) => [id, completed] as const), [ids[24], gate], [ids[23], running],
  ]) });
  await waitUntil(() => restored.statusCalls.length > 0);
  await nextTurn();
  assert.deepEqual(restored.statusCalls, [ids[24]]);
  assert.equal(history.reads, 200);
  assert.deepEqual(restored.emitted, []);
  restored.setIdle(false);
  finish(completed);
  await nextTurn();
  assert.deepEqual(restored.statusCalls, [ids[24]]);
  restored.setIdle(true);
  restored.settled();
  await waitUntil(() => restored.statusCalls.length > 1);
  assert.ok(restored.statusCalls.length < ids.length);
  await waitUntil(() => restored.statusCalls.length === ids.length);
  assert.deepEqual(restored.statusCalls, [...ids].reverse());
  assert.match(restored.lines().join("\n"), new RegExp(`command ${ids[23]}`));
});

test("a second reload retries in-flight recovery without publishing its old reply", async (t) => {
  const history = sessionHistory();
  history.record(first, "restore in progress");
  let finish!: (result: unknown) => void;
  const gate = new Promise((resolve) => { finish = resolve; });
  const old = startSession(t, { history, idle: true, initialStatuses: new Map([[first, gate]]) });
  await waitUntil(() => old.statusCalls.length === 1);
  old.shutdown("reload");
  finish(running);
  await nextTurn();
  assert.deepEqual(old.emitted, []);
  const reads = history.reads;
  const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running]]) });
  await waitUntil(() => restored.emitted.length === 1);
  assert.equal(history.reads, reads);
  assert.deepEqual(restored.statusCalls, [first]);
  assert.match(restored.lines().join("\n"), /restore in progress/);
});

test("history restore keeps widget and event switches independent", async (t) => {
  for (const [emitEvents, showWidget] of [[true, false], [false, true]]) {
    writeConfig(JSON.stringify({ emitEvents, showWidget }));
    const history = sessionHistory();
    history.record(first, "restored command");
    const restored = startSession(t, { history, idle: true, initialStatuses: new Map([[first, running]]) });
    await waitUntil(() => restored.statusCalls.length === 1);
    await nextTurn();
    assert.equal(restored.emitted.some(({ channel }) => channel === ACTIVITY), emitEvents);
    assert.equal(restored.lines().join("\n").includes("restored command"), showWidget);
    restored.shutdown();
  }
});


test("a delayed idle restore does not overlap or delay a due busy poll once the restore replies", async (t) => {
  const clock = controlClock(t);
  const history = sessionHistory();
  history.record(first, "older restore ID");
  history.record(second, "newer restore ID");
  const live = "bash-12345";
  let finish!: (result: unknown) => void;
  const gate = new Promise((resolve) => { finish = resolve; });
  const session = startSession(t, { history, idle: true, initialStatuses: new Map<string, unknown>([[second, gate], [first, completed], [live, running]]) });
  await waitUntil(() => session.statusCalls.length === 1);
  session.bashResult({ task_id: live }, { command: "live handoff" });
  session.setIdle(false);
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [second]);
  finish(completed);
  await waitUntil(() => session.statusCalls.length === 2);
  await nextTurn();
  assert.deepEqual(session.statusCalls, [second, live]);
  session.setIdle(true);
  session.settled();
  await waitUntil(() => session.statusCalls.length === 3);
  assert.deepEqual(session.statusCalls, [second, live, first]);
});

test("a slow tracked check does not trigger another check outside the normal timer", async (t) => {
  const clock = controlClock(t);
  let finish!: (result: unknown) => void;
  const slow = new Promise((resolve) => { finish = resolve; });
  const session = startSession(t, { idle: true, initialStatuses: new Map([[first, slow]]) });
  session.bashResult({ task_id: first }, { command: "tracked task" });
  await clock.advance(9_000);
  assert.deepEqual(session.statusCalls, [first]);
  session.statuses.set(first, running);
  finish(running);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(session.statusCalls, [first]);
  assert.equal(session.lines().length, 3);
  await clock.advance(1_000);
  session.statuses.set(first, completed);
  await clock.advance(2_000);
  assert.deepEqual(session.statusCalls, [first, first]);
  assert.deepEqual(session.lines(), []);
});

test("a recovery check selected while idle is not dispatched after Pi becomes busy", async (t) => {
  const clock = controlClock(t);
  const history = sessionHistory();
  history.record(first, "recovery candidate");
  const session = startSession(t, { history, idle: true, initialStatuses: new Map([[first, { success: false }]]) });
  await waitUntil(() => session.statusCalls.length === 1);
  await nextTurn();
  session.bashResult({ task_id: second }, { command: "tracked task" });
  session.statuses.set(second, running);
  await clock.advance(8_000);
  let finish!: (result: unknown) => void;
  session.statuses.set(second, new Promise((resolve) => { finish = resolve; }));
  await clock.advance(4_000);
  assert.deepEqual(session.statusCalls, [first, second, second, second]);
  session.setIdle(false);
  session.statuses.set(first, completed);
  finish(running);
  await nextTurn();
  assert.deepEqual(session.statusCalls, [first, second, second, second]);
  session.setIdle(true);
  session.settled();
  await waitUntil(() => session.statusCalls.length === 5);
  assert.equal(session.statusCalls.at(-1), first);
});

test("busy polling expires uncertain tracked tasks but leaves recovery expiry for idle", async (t) => {
  const clock = controlClock(t);
  const history = sessionHistory();
  history.record(first, "uncertain recovery");
  const session = startSession(t, { history, idle: true });
  await waitUntil(() => session.statusCalls.length === 1);
  await nextTurn();
  session.setIdle(false);
  session.bashResult({ task_id: second }, { command: "uncertain tracked task" });
  await clock.advance(4_000);
  assert.match(session.lines().join("\n"), /4s\? .*uncertain tracked task/s);
  await clock.advance(60_000);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
  assert.equal(session.statusCalls.filter((id) => id === first).length, 1);
  assert.ok(!session.notices.some(({ message }) => message.includes("Could not restore")));
  session.setIdle(true);
  session.settled();
  await waitUntil(() => session.notices.some(({ message }) => message.includes("Could not restore")));
  assert.equal(session.statusCalls.filter((id) => id === first).length, 1);
});

test("an interrupted scan yields before reading the remaining entries and is retried on reload", async (t) => {
  const history = sessionHistory();
  history.record(first, "discover after rescan");
  for (let i = 0; i < 50; i++) history.filler();
  // Simulate expensive entries without depending on the machine's speed.
  let now = 0;
  t.mock.method(performance, "now", () => ++now);
  const interrupted = startSession(t, { history, idle: true });
  await nextTurn();
  assert.ok(history.reads > 1 && history.reads < 52);
  interrupted.shutdown("reload");
  const reads = history.reads;
  await nextTurn();
  assert.equal(history.reads, reads);
  assert.deepEqual(interrupted.statusCalls, []);
  const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running]]) });
  await waitUntil(() => restored.emitted.length === 1);
  assert.deepEqual(restored.statusCalls, [first]);
});


test("a background result at the edge of the history window is checked even without its original call", async (t) => {
  const history = sessionHistory();
  history.record(first, "outside the history window");
  for (let i = 0; i < 199; i++) history.filler();
  const session = startSession(t, { history, idle: true, initialStatuses: new Map([[first, running]]) });
  await waitUntil(() => session.emitted.length === 1);
  assert.equal(history.reads, 200);
  assert.deepEqual(session.statusCalls, [first]);
  assert.deepEqual(session.emitted, [{ channel: ACTIVITY, data: { active: true } }]);
  assert.deepEqual(session.lines(), []);
});


test("reloading after tree navigation discovers the newly selected branch even when the previous scan finished", async (t) => {
  const history = sessionHistory();
  history.record(first, "handoff on another branch");
  const otherLeaf = history.getLeafId();
  history.branch(null);
  history.filler();
  const original = startSession(t, { history, idle: true });
  await nextTurn();
  assert.equal(history.reads, 1);
  await original.branch(otherLeaf);
  original.shutdown("reload");
  const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running]]) });
  await waitUntil(() => restored.emitted.length === 1);
  assert.match(restored.lines().join("\n"), /handoff on another branch/);
  assert.deepEqual(restored.statusCalls, [first]);
});

test("tree navigation during discovery cancels the old scan and leaves the next reload free to read the new branch", async (t) => {
  const history = sessionHistory();
  history.record(first, "first branch");
  const firstLeaf = history.getLeafId();
  history.branch(null);
  history.record(second, "old branch");
  const original = startSession(t, { history, idle: true, initialStatuses: new Map([[second, running]]) });
  await original.branch(firstLeaf);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(original.statusCalls, []);
  original.shutdown("reload");
  const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running]]) });
  await waitUntil(() => restored.emitted.length === 1);
  assert.deepEqual(restored.statusCalls, [first]);
});

test("unavailable AFT recovery does not poll; activating both tools resumes the retained IDs", async (t) => {
  const clock = controlClock(t);
  for (const tools of [{ statusCallable: false }, { helperActive: false }]) {
    const history = sessionHistory();
    history.record(first, "recover when tools return");
    const session = startSession(t, { ...tools, history, idle: true, initialStatuses: new Map([[first, running]]) });
    await nextTurn();
    assert.equal(clock.activeIntervals, 0);
    await clock.advance(64_000);
    assert.deepEqual(session.statusCalls, []);
    assert.deepEqual(session.emitted, []);
    session.selectTools(true, true);
    await waitUntil(() => session.emitted.length === 1);
    assert.deepEqual(session.statusCalls, [first]);
    session.shutdown();
  }
});

test("history fills missing snapshot display without probing the same ID again", async (t) => {
  const history = sessionHistory();
  history.record(first, "original invocation");
  const resultLeaf = history.getLeafId();
  for (let i = 0; i < 199; i++) history.filler();
  const original = startSession(t, { history, idle: true, initialStatuses: new Map([[first, running]]) });
  await waitUntil(() => original.emitted.length === 1);
  assert.deepEqual(original.lines(), []);
  original.shutdown("reload");
  history.branch(resultLeaf);
  const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running]]) });
  await waitUntil(() => restored.lines().join("\n").includes("original invocation"));
  assert.deepEqual(restored.statusCalls, [first]);
});

test("an unrelated recovery expiry does not hide a newly uncertain visible task", async (t) => {
  const clock = controlClock(t);
  const history = sessionHistory();
  history.record(second, "never confirmed");
  let finishRecovery!: (result: unknown) => void;
  const initial = new Promise((resolve) => { finishRecovery = resolve; });
  const session = startSession(t, { history, idle: true, initialStatuses: new Map<string, unknown>([[first, running], [second, initial]]) });
  await waitUntil(() => session.statusCalls.length === 1);
  await clock.advance(1_000);
  finishRecovery({ success: false });
  session.bashResult({ task_id: first }, { command: "visible" });
  await nextTurn();
  await clock.advance(58_000);
  let finishNormal!: (result: unknown) => void;
  session.statuses.set(first, new Promise((resolve) => { finishNormal = resolve; }));
  await clock.advance(1_000);
  assert.equal(session.statusCalls.at(-1), first);
  await clock.advance(1_000);
  finishNormal({ success: false });
  await waitUntil(() => session.notices.some(({ message }) => message.includes("Could not restore")));
  assert.match(session.lines().join("\n"), /\?  <no description>\n   └─ visible$/);
});

test("fresh forks do not query inherited handoffs and do not consume another context's snapshot", async (t) => {
  const originalHistory = sessionHistory();
  const original = startSession(t, { history: originalHistory });
  original.bashResult({ task_id: second }, { command: "original session task" });
  original.shutdown("reload");
  const inherited = sessionHistory();
  inherited.record(first, "inherited command");
  const fork = startSession(t, { history: inherited, reason: "fork", idle: true, initialStatuses: new Map([[first, running], [second, running]]) });
  await nextTurn();
  await nextTurn();
  assert.equal(inherited.reads, 0);
  assert.deepEqual(fork.statusCalls, []);
  assert.deepEqual(fork.emitted, []);
  const other = startSession(t, { reason: "reload", idle: true, initialStatuses: new Map([[second, running]]) });
  await nextTurn();
  assert.deepEqual(other.statusCalls, []);
  const restored = startSession(t, { history: originalHistory, reason: "reload", idle: true, initialStatuses: new Map([[second, running]]) });
  await waitUntil(() => restored.emitted.length === 1);
  assert.deepEqual(restored.statusCalls, [second]);
  assert.match(restored.lines().join("\n"), /original session task/);
});


test("reload after Pi switches the leaf need not wait for preceding session_tree listeners", async (t) => {
  const history = sessionHistory();
  history.record(first, "handoff on selected branch");
  const otherLeaf = history.getLeafId();
  history.branch(null);
  history.filler();
  const original = startSession(t, { history, idle: true });
  await nextTurn();
  let release!: () => void;
  const listener = new Promise<void>((resolve) => { release = resolve; });
  const navigation = original.branch(otherLeaf, listener);
  try {
    original.shutdown("reload");
    const restored = startSession(t, { history, reason: "reload", idle: true, initialStatuses: new Map([[first, running]]) });
    await waitUntil(() => restored.emitted.length === 1);
    assert.match(restored.lines().join("\n"), /handoff on selected branch/);
    assert.deepEqual(restored.statusCalls, [first]);
  } finally {
    release();
    await navigation;
  }
});

function journalRoot() { return join(tmpdir(), "pi-aft-bash-activity"); }
function sessionLogs() {
  const dir = join(journalRoot(), String(process.getuid?.() ?? "user"), "test-session");
  return readdirSync(dir).filter((name) => name.endsWith(".log")).sort().map((name) => readFileSync(join(dir, name), "utf8"));
}

test("journal stays off by default, on invalid config, and outside the main interactive Pi", async (t) => {
  for (const [config, options] of [
    [undefined, {}], ['{"debugLogging":false}', {}], ['{"debugLogging":"true"}', {}],
    ['{"debugLogging":true}', { worker: true }], ['{"debugLogging":true}', { mode: 'rpc' }],
  ] as const) {
    if (config) writeConfig(config);
    const session = startSession(t, options);
    session.bashResult({ task_id: first }, { command: 'private command' });
    await session.shutdown();
    assert.equal(existsSync(journalRoot()), false);
    if (config?.includes('"true"')) assert.match(session.notices[0].message, /debugLogging.*boolean/);
  }
});

test("a journal explains disabled tracking without activating it; separate opens share the ID directory only", async (t) => {
  writeConfig('{"debugLogging":true,"emitEvents":false,"showWidget":false}');
  for (const reason of ['startup', 'reload'] as const) {
    const session = startSession(t, { idle: true, reason });
    session.bashResult({ task_id: first });
    await session.shutdown();
    assert.deepEqual(session.statusCalls, []);
    assert.deepEqual(session.emitted, []);
    assert.deepEqual(session.notices, []);
  }
  const logs = sessionLogs();
  assert.equal(logs.length, 2);
  for (const reason of ['startup', 'reload']) {
    const log = logs.find((text) => text.includes(`session.start reason=${reason}`));
    assert.ok(log);
    assert.match(log, /tracking.disabled/);
    assert.match(log, /session.end reason=quit/);
  }
});

test("cold recovery confirms retained task statuses when AFT no longer has the output", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  const history = sessionHistory();
  history.record(first, "finished successfully");
  history.record(second, "finished with an error");
  const confirmed: string[] = [];
  const session = startSession(t, { history, idle: true, readStatus(request) {
    if (request.output_offset !== undefined || request.stderr_offset !== undefined) {
      if (request.task_id === first) throw Object.assign(new Error('PRIVATE_EXCEPTION'), { name: 'BridgeError', code: 'artifact_refused' });
      return { success: false, code: 'artifact_refused', message: 'PRIVATE_ERROR_MESSAGE' };
    }
    confirmed.push(request.task_id);
    return { success: true, status: request.task_id === first ? 'completed' : 'failed', output_preview: 'PRIVATE_OUTPUT' };
  } });
  await waitUntil(() => session.statusCalls.includes(first));
  await clock.advance(72_000);
  assert.deepEqual(confirmed.sort(), [first, second].sort());
  assert.deepEqual(session.notices, []);
  assert.deepEqual(session.emitted, []);
  assert.deepEqual(session.lines(), []);
  assert.equal(clock.activeIntervals, 0);
  await session.shutdown();
  const [log] = sessionLogs();
  assert.match(log, /outcome=terminal status=completed/);
  assert.match(log, /outcome=terminal status=failed/);
  assert.match(log, /outcome=exception error=BridgeError code=artifact_refused/);
  assert.match(log, /outcome=tool_error code=artifact_refused/);
  assert.match(log, /status\.request .*phase=recovery query=snapshot/);
  assert.doesNotMatch(log, /status\.expired|PRIVATE_/);
});

test("a missing output file does not release a live task or make healthy PTY polls replay output", async (t) => {
  const clock = controlClock(t);
  let fileMissing = false, terminal = false, fullPtyReads = 0;
  const session = startSession(t, { readStatus(request) {
    const paged = request.output_offset !== undefined;
    if (fileMissing && paged) throw Object.assign(new Error(), { code: 'artifact_refused' });
    if (!fileMissing && !paged) fullPtyReads++;
    return { success: true, mode: 'pty', status: terminal ? 'completed' : 'running' };
  } });
  session.bashResult({ task_id: first }, { command: 'interactive fixture', pty: true });
  await clock.advance(8_000);
  fileMissing = true;
  await clock.advance(4_000);
  assert.match(session.lines()[1], /12s\?/);
  await clock.advance(4_000);
  assert.match(session.lines()[1], /16s\s+<no description>$/);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }]);
  assert.deepEqual(session.notices, []);
  fileMissing = false;
  await clock.advance(8_000);
  assert.equal(fullPtyReads, 0);
  fileMissing = true;
  terminal = true;
  await clock.advance(8_000);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
});

test("a recovery snapshot waits for Pi and the AFT helper after an in-flight output refusal", async (t) => {
  const clock = controlClock(t);
  const history = sessionHistory();
  history.record(first, 'historical handoff');
  let finish!: (result: object) => void;
  const refusal = new Promise((resolve) => { finish = resolve; });
  const requests: string[] = [];
  const session = startSession(t, { history, idle: true, readStatus(request) {
    const paged = request.output_offset !== undefined;
    requests.push(paged ? 'page' : 'snapshot');
    return paged ? refusal : completed;
  } });
  await waitUntil(() => requests.length === 1);
  session.setIdle(false);
  finish({ success: false, code: 'artifact_refused' });
  await clock.advance(8_000);
  session.selectTools(false, false);
  session.setIdle(true);
  session.settled();
  await clock.advance(4_000);
  assert.deepEqual(requests, ['page']);
  session.selectTools(true, true);
  await waitUntil(() => clock.activeIntervals === 0 && requests.length === 2);
  assert.deepEqual(requests, ['page', 'snapshot']);
  assert.deepEqual(session.notices, []);
  assert.deepEqual(session.emitted, []);
});

test("a tracked task keeps its pending snapshot while the status helper is unavailable", async (t) => {
  const clock = controlClock(t);
  const session = startSession(t, { readStatus(request) {
    if (request.output_offset !== undefined) return { success: false, code: 'artifact_refused' };
    return new Promise((resolve) => {
      const reply = setInterval(() => { clearInterval(reply); resolve(completed); }, 5_000);
    });
  } });
  session.bashResult({ task_id: first }, { command: 'retained task' });
  await clock.advance(4_000);
  session.selectTools(false, true);
  await clock.advance(48_000);
  assert.deepEqual(session.statusCalls, [first]);
  session.selectTools(true, true);
  await clock.advance(16_000);
  assert.ok(!session.notices.some(({ message }) => message.includes('Stopped tracking')),
    'the first available check can confirm completion before the original deadline');
  assert.deepEqual(session.statusCalls, [first, first]);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
  assert.equal(clock.activeIntervals, 0);
});

test("a pending snapshot cannot extend the uncertainty deadline or revive an expired task", async (t) => {
  const clock = controlClock(t);
  let finish!: (result: object) => void;
  const requests: string[] = [];
  const session = startSession(t, { readStatus(request) {
    const paged = request.output_offset !== undefined;
    requests.push(paged ? 'page' : 'snapshot');
    if (paged) return { success: false, code: 'artifact_refused' };
    return new Promise((resolve) => { finish = resolve; });
  } });
  session.bashResult({ task_id: first }, { command: 'uncertain task' });
  await clock.advance(8_000);
  assert.deepEqual(requests, ['page', 'snapshot']);
  assert.match(session.lines().join('\n'), /4s\?/);
  await clock.advance(52_000);
  assert.equal(session.notices.length, 0);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }]);
  await clock.advance(4_000);
  assert.ok(session.notices.some(({ message }) => message.includes('Stopped tracking 1')));
  finish(running);
  await nextTurn();
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
  assert.equal(clock.activeIntervals, 0);
});

test("unavailable status still expires; only a structured artifact refusal warrants another request shape", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  const history = sessionHistory();
  history.record(first, 'missing output and unavailable status');
  history.record(second, 'unrelated missing file');
  const snapshots: { id: string; at: number }[] = [];
  const session = startSession(t, { history, idle: true, readStatus(request) {
    if (request.output_offset === undefined) snapshots.push({ id: request.task_id, at: performance.now() });
    const code = request.task_id === second ? 'ENOENT' : 'artifact_refused';
    throw Object.assign(new Error('artifact_refused'), { code });
  } });
  await waitUntil(() => session.statusCalls.includes(first));
  await clock.advance(80_000);
  assert.ok(snapshots.length >= 2);
  assert.ok(snapshots.every(({ id }) => id === first));
  assert.ok(snapshots.slice(1).every(({ at }, i) => at - snapshots[i].at >= 12_000), 'a refused snapshot must back off');
  assert.deepEqual(session.emitted, []);
  assert.ok(session.notices.some(({ message }) => message.includes('Could not restore')));
  assert.equal(clock.activeIntervals, 0);
  await session.shutdown();
  const [log] = sessionLogs();
  for (const id of [first, second]) assert.ok(log.includes(`status.expired id=${id} phase=recovery`));
});

test("cold journal attributes each failed recovery attempt and expiry without copying private AFT data", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  const history = sessionHistory();
  const ids = [first, second, 'bash-ac', 'bash-ad', 'bash-ae', 'bash-af'];
  for (const id of ids) history.record(id, 'PRIVATE_SHELL_COMMAND');
  const session = startSession(t, { idle: true, history, initialStatuses: new Map<string, unknown>([
    [first, { ...completed, output: 'PRIVATE_SHELL_OUTPUT' }],
    [second, { success: false, code: 'ENOENT', message: 'PRIVATE_ERROR_MESSAGE' }],
    [ids[2], Object.assign(new TypeError('PRIVATE_EXCEPTION'), { code: 'ETIMEDOUT' })],
    [ids[3], { status: 'running' }], [ids[4], { success: true }], [ids[5], { success: true, status: 'PRIVATE_STATUS' }],
  ]) });
  await waitUntil(() => session.statusCalls.length === ids.length);
  for (let i = 0; i < 6 && !session.notices.length; i++) await clock.advance(12_000);
  await waitUntil(() => session.notices.some(({ message }) => /Could not restore/.test(message)));
  await session.shutdown();
  assert.deepEqual(session.emitted, []);
  assert.deepEqual(session.lines(), []);
  const [log] = sessionLogs();
  assert.match(log, /recovery.source source=history count=6/);
  for (const [i, id] of ids.entries()) {
    const lines = log.split('\n').filter((line) => line.includes(`id=${id} `));
    const requests = lines.filter((line) => line.includes('status.request'));
    assert.equal(requests.length, session.statusCalls.filter((value) => value === id).length);
    assert.ok(requests.length > (i ? 1 : 0));
    assert.ok(requests.every((line) => line.includes('phase=recovery')));
    assert.equal(lines.filter((line) => line.includes('status.result')).length, requests.length);
    const outcome = ['terminal', 'tool_error', 'exception', 'missing_success', 'missing_status', 'unknown_status'][i];
    assert.ok(lines.some((line) => line.includes(`outcome=${outcome}`)), `missing ${outcome}`);
    assert.equal(lines.filter((line) => line.includes('status.expired')).length, i ? 1 : 0);
  }
  assert.match(log, /outcome=tool_error .*code=ENOENT/);
  assert.match(log, /outcome=exception .*error=TypeError code=ETIMEDOUT/);
  assert.doesNotMatch(log, /PRIVATE_/);
});

test("stable tracked polls and widget redraws are quiet; slow requests and coalesced counts stay diagnosable", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }, { command: 'PRIVATE_COMMAND', description: 'PRIVATE_DESCRIPTION' });
  session.statuses.set(first, running);
  await clock.advance(16_000);
  const rows = session.lines();
  assert.ok(rows.some((line) => line.includes('PRIVATE_DESCRIPTION')));
  for (let i = 0; i < 10; i++) session.lines();
  let finish!: (value: unknown) => void;
  session.statuses.set(first, new Promise((resolve) => { finish = resolve; }));
  await clock.advance(12_000);
  finish(completed);
  await nextTurn();
  await session.shutdown();
  assert.equal(session.statusCalls.length, 5);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
  assert.deepEqual(session.notices, []);
  const [log] = sessionLogs();
  assert.match(log, /handoff.accept/);
  assert.match(log, /loadout.*statusCallable=true/);
  assert.equal((log.match(/status=running\b/g) ?? []).length, 1);
  assert.match(log, /status.result[^\n]*status=completed[^\n]*unchanged=3/);
  assert.equal((log.match(/status.waiting/g) ?? []).length, 1);
  assert.equal((log.match(/activity.emit/g) ?? []).length, 2);
  assert.match(log, /widget.rows[^\n]*count=1/);
  assert.match(log, /widget.rows[^\n]*count=0/);
  assert.doesNotMatch(log, /PRIVATE_/);
});

test('a recovery reply after expiry is recorded as ignored, never applied to activity', async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  const history = sessionHistory(); history.record(first, 'private command');
  const session = startSession(t, { history, idle: true, initialStatuses: new Map([[first, { success: false }]]) });
  await waitUntil(() => session.statusCalls.length === 1); await nextTurn();
  let finish!: (value: unknown) => void;
  session.statuses.set(first, new Promise((resolve) => { finish = resolve; }));
  await clock.advance(12_000);
  assert.equal(session.statusCalls.length, 2);
  await clock.advance(52_000);
  assert.ok(session.notices.some(({ message }) => message.includes('Could not restore 1')));
  finish(completed); await nextTurn(); await session.shutdown();
  assert.deepEqual(session.emitted, []);
  const [log] = sessionLogs();
  assert.match(log, /status.expired[^\n]*\n[\s\S]*status.result[^\n]*phase=recovery outcome=terminal status=completed[^\n]*ignored=not_tracked/);
});

test('an unavailable journal warns once without interrupting tracking, widget removal or events', async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  writeFileSync(journalRoot(), 'not a journal directory');
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }, { command: 'test command' });
  assert.match(session.lines().join('\n'), /test command/);
  await waitUntil(() => session.notices.length > 0);
  session.statuses.set(first, completed); await clock.advance(4_000); await session.shutdown();
  assert.equal(session.notices.length, 1);
  assert.equal(session.notices[0].level, 'warning');
  assert.deepEqual(session.statusCalls, [first]);
  assert.deepEqual(session.lines(), []);
  assert.deepEqual(session.emitted.map(({ data }) => data), [{ active: true }, { active: false }]);
});

test("tool availability diagnostics distinguish mismatched AFT sources and changes to the active helper", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  const different = "/PRIVATE_SOURCE_PATH/index.js";
  for (const options of [{ bashPath: different }, { statusPath: different }]) {
    await startSession(t, options).shutdown();
  }
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first });
  session.selectTools(false, true);
  await clock.advance(4_000);
  session.selectTools(true, true);
  session.statuses.set(first, completed);
  await clock.advance(12_000);
  await session.shutdown();
  assert.deepEqual(session.statusCalls, [first]);
  const logs = sessionLogs();
  assert.ok(logs.some((log) => /bashFromAFT=false .*fromSameAFT=false/.test(log)));
  assert.ok(logs.some((log) => /bashFromAFT=true .*fromSameAFT=false/.test(log)));
  assert.ok(logs.some((log) => /loadout.helper active=true[\s\S]*loadout.helper active=false[\s\S]*loadout.helper active=true/.test(log)));
  assert.ok(logs.every((log) => !log.includes(different)));
});

test("a failed history read is not reported as cancelled at shutdown", async (t) => {
  writeConfig('{"debugLogging":true}');
  const history = sessionHistory();
  t.mock.method(history, "getLeafEntry", () => { throw new Error("PRIVATE_FAILURE"); });
  const session = startSession(t, { history, idle: true });
  await waitUntil(() => session.notices.some(({ message }) => message.includes("Could not read session history")));
  await session.shutdown();
  const [log] = sessionLogs();
  assert.match(log, /recovery.scan action=failed/);
  assert.doesNotMatch(log, /recovery.scan action=cancel|PRIVATE_FAILURE/);
});

test("a slow but unchanged live reply ends the wait and still counts toward the next transition", async (t) => {
  const clock = controlClock(t);
  writeConfig('{"debugLogging":true}');
  const session = startSession(t, { idle: true });
  session.bashResult({ task_id: first }); session.statuses.set(first, running);
  await clock.advance(4_000);
  let finish!: (value: unknown) => void;
  session.statuses.set(first, new Promise((resolve) => { finish = resolve; }));
  await clock.advance(12_000);
  finish(running); await nextTurn();
  session.statuses.set(first, completed); await clock.advance(4_000);
  await session.shutdown();
  assert.deepEqual(session.statusCalls, [first, first, first]);
  const [log] = sessionLogs();
  assert.equal((log.match(/status=running\b/g) ?? []).length, 1);
  assert.match(log, /status.waiting[^\n]*id=bash-0123456789abcdef[\s\S]*status.returned[^\n]*id=bash-0123456789abcdef/);
  assert.match(log, /status=completed[^\n]*unchanged=1/);
});

test("recording issues exactly the same recovery calls for the same AFT replies and clock", async (t) => {
  const clock = controlClock(t);
  const ids = Array.from({ length: 15 }, (_, i) => `bash-${(i + 1).toString(16)}`);
  const missing = Object.assign(new Error("not in fixture"), { name: "BridgeError", code: "task_not_found" });
  const traces: unknown[][] = [];
  for (const debugLogging of [false, true]) {
    writeConfig(JSON.stringify({ debugLogging }));
    const history = sessionHistory();
    for (const id of ids) history.record(id, "test command");
    const initialStatuses = new Map(ids.map((id, i) => [id, i < 8 ? completed : missing]));
    const session = startSession(t, { history, idle: true, initialStatuses });
    await waitUntil(() => session.statusCalls.length === 15);
    for (let retry = 1; retry <= 4; retry++) {
      await clock.advance(12_000);
      await waitUntil(() => session.statusCalls.length === 15 + retry * 7);
    }
    await clock.advance(12_000);
    assert.ok(session.notices.some(({ message }) => message.includes("Could not restore 7")));
    assert.deepEqual(session.emitted, []);
    await session.shutdown();
    traces.push(session.statusCalls);
    assert.equal(existsSync(journalRoot()), debugLogging);
  }
  assert.equal(traces[0].length, 43);
  assert.deepEqual(traces[1], traces[0]);
});
