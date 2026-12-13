import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type AgentSession, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const repo = resolve(import.meta.dirname, "..");

function sawLiveStatus(journalDir: string): boolean {
  let files: string[];
  try {
    files = readdirSync(journalDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return files.some((file) => readFileSync(join(journalDir, file), "utf8").includes(" phase=tracked outcome=live "));
}

async function closeSession(session: AgentSession) {
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    session.dispose();
  }
}

test("tracks a real AFT background task until it exits", { timeout: 45_000 }, async (t) => {
  assert.ok(process.env.AFT_PACKAGE_DIR, "Set AFT_PACKAGE_DIR to the installed @cortexkit/aft-pi package directory");
  const aft = resolve(process.env.AFT_PACKAGE_DIR);
  const pkg = JSON.parse(readFileSync(join(aft, "package.json"), "utf8"));
  assert.equal(pkg.name, "@cortexkit/aft-pi");
  t.diagnostic(`AFT Pi package: ${pkg.version}`);

  const sandbox = mkdtempSync(join(tmpdir(), "aft-compat-"));
  // If setup times out, AFT can still log from its beforeExit hook.
  process.once("exit", () => rmSync(sandbox, { recursive: true, force: true }));
  const originalCwd = process.cwd();
  const cwd = join(sandbox, "workspace");
  const agentDir = join(sandbox, "agent");
  const release = join(cwd, "release-task");
  const finished = join(cwd, "task-finished");
  let session: AgentSession | undefined;
  t.after(async () => {
    try {
      if (session) {
        try {
          writeFileSync(release, "");
        } finally {
          await closeSession(session);
        }
      }
    } finally {
      process.chdir(originalCwd);
    }
  });
  Object.assign(process.env, {
    HOME: sandbox,
    PI_CODING_AGENT_DIR: agentDir,
    TMPDIR: sandbox,
    XDG_CACHE_HOME: join(sandbox, "cache"),
    XDG_CONFIG_HOME: join(sandbox, "config"),
    XDG_DATA_HOME: join(sandbox, "data"),
    XDG_STATE_HOME: join(sandbox, "state"),
  });
  // This test only needs Bash, not the runtime download for semantic indexing.
  const aftConfig = join(cwd, ".cortexkit");
  mkdirSync(aftConfig, { recursive: true });
  writeFileSync(join(aftConfig, "aft.jsonc"), '{"indexes":{"semantic":false}}');
  const config = join(agentDir, "extensions", "pi-aft-bash-activity");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.json"), '{"debugLogging":true,"showWidget":false}');
  process.chdir(cwd);

  const activity: unknown[] = [];
  const errors: string[] = [];
  const sessionManager = SessionManager.inMemory();
  const journalDir = join(sandbox, "pi-aft-bash-activity", String(process.getuid?.()), sessionManager.getSessionId());
  async function waitFor(check: () => boolean, message: string) {
    const deadline = performance.now() + 15_000;
    while (!errors.length && !check() && performance.now() < deadline) await delay(100, undefined, { signal: t.signal });
    assert.deepEqual([...errors], [], message);
    assert.ok(check(), message);
  }
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, additionalExtensionPaths: [aft, repo],
    extensionFactories: [(pi) => {
      pi.events.on("aft-bash:background-activity", (event) => { activity.push(event); });
    }],
  });
  await resourceLoader.reload();
  t.signal.throwIfAborted();
  const loaded = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager });
  // If creation finished after timeout cleanup, close this session without starting it.
  if (t.signal.aborted) {
    await closeSession(loaded.session);
    t.signal.throwIfAborted();
  }
  session = loaded.session;
  assert.deepEqual(loaded.extensionsResult.errors, [], "Pi could not load the extensions");
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      notify: (message, type) => { if (type === "error") errors.push(message); },
    },
    onError: ({ extensionPath, event, error }) => { errors.push(`${extensionPath} (${event}): ${error}`); },
  });
  t.signal.throwIfAborted();

  // Pi's tool pipeline requires a preceding assistant message, but no model request.
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  session.agent.state.messages = [{
    role: "assistant", content: [], api: "openai-completions", provider: "openai", model: "offline",
    usage: { ...counts, totalTokens: 0, cost: { ...counts, total: 0 } },
    stopReason: "toolUse", timestamp: Date.now(),
  }];
  const { isError, result } = await session.extensionRunner.createToolContext("aft-compat", t.signal).executeTool("bash", {
    command: "while [ ! -f release-task ]; do sleep 0.1; done; printf done > task-finished",
    background: true,
    timeout: 60_000,
    description: "Check AFT background task tracking",
  });
  t.signal.throwIfAborted();
  assert.equal(isError, false, JSON.stringify(result));
  assert.deepEqual([...activity], [{ active: true }], `Background handoff was not tracked. ${errors.join("\n")}`);

  // The start event precedes the first status check. Hold the command until the tracker accepts a live reply.
  await waitFor(() => sawLiveStatus(journalDir), "Background task was not confirmed running");
  assert.equal(existsSync(finished), false, "The background command finished before it was released");
  writeFileSync(release, "");

  await waitFor(() => activity.length >= 2, "Background exit was not confirmed");
  assert.deepEqual([...activity], [{ active: true }, { active: false }]);
  assert.equal(readFileSync(finished, "utf8"), "done", "The background command did not finish");
});
