import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MiB = 1024 * 1024;
const BUFFER = 64 * 1024;
const BATCH = 16 * 1024;
const WEEK = 7 * 86_400_000;
const KEEP = 16;
const sessionKey = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const logName = /^(\d{8}T\d{9}Z-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.open)?\.log(?:\.1)?$/;

function code(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code;
}

async function directory(path: string, shared = false) {
  try { await mkdir(path, { mode: shared ? 0o755 : 0o700 }); }
  catch (e) { if (code(e) !== 'EEXIST') throw e; }
  const stat = await lstat(path);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && (shared
    ? (stat.uid !== uid && stat.uid !== 0) || ((stat.mode & 0o022) !== 0 && !(stat.mode & 0o1000))
    : stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
    throw Object.assign(new Error('Unsafe journal directory'), { code: 'UNSAFE_DIRECTORY' });
  }
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return code(e) !== 'ESRCH'; }
}

// Consider each rotated pair one run. A crashed process cannot mark its files closed.
async function prune(user: string) {
  const runs: { dir: string; files: string[]; mtime: number }[] = [];
  for (const session of await readdir(user, { withFileTypes: true })) {
    if (!session.isDirectory() || !sessionKey.test(session.name)) continue;
    const dir = join(user, session.name);
    try {
      const pairs = new Map<string, typeof runs[number]>();
      const active = new Set<string>();
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const match = entry.isFile() && logName.exec(entry.name);
        if (!match) continue;
        const [, key, pid, openPart] = match;
        if (openPart && running(Number(pid))) {
          active.add(key);
          continue;
        }
        const file = join(dir, entry.name);
        let stat;
        try { stat = await lstat(file); } catch (e) { if (code(e) === 'ENOENT') continue; throw e; }
        if (!stat.isFile()) continue;
        const pair = pairs.get(key) ?? { dir, files: [], mtime: 0 };
        pair.files.push(file); pair.mtime = Math.max(pair.mtime, stat.mtimeMs);
        pairs.set(key, pair);
      }
      // Close renames the two parts separately. Either open part protects the whole run.
      for (const [key, pair] of pairs) if (!active.has(key)) runs.push(pair);
    } catch (e) { if (code(e) !== 'ENOENT') throw e; }
  }
  const cutoff = Date.now() - WEEK;
  runs.sort((a, b) => b.mtime - a.mtime);
  const cleaned = new Set<string>();
  for (const [index, run] of runs.entries()) {
    if (index < KEEP && run.mtime >= cutoff) continue;
    for (const file of run.files) {
      try { await unlink(file); } catch (e) { if (code(e) !== 'ENOENT') throw e; }
    }
    cleaned.add(run.dir);
  }
  for (const dir of cleaned) {
    try { await rmdir(dir); }
    catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code(e) ?? '')) throw e; }
  }
}

type Options = { temp?: string; fileBytes?: number; startLine?: string };

export function createDebugJournal(id: string, warn: (line: string) => void, options: Options = {}) {
  const started = new Date().toISOString();
  const common = join(options.temp ?? tmpdir(), 'pi-aft-bash-activity');
  const user = join(common, String(process.getuid?.() ?? 'user'));
  const dir = join(user, id);
  const basename = `${started.replace(/[-:.]/g, '')}-${process.pid}-${randomUUID()}`;
  const path = join(dir, `${basename}.open.log`);
  const closedPath = join(dir, `${basename}.log`);
  const limit = options.fileBytes ?? MiB;
  const header = `${started} ${options.startLine ?? 'session.start'} sessionId=${id} pid=${process.pid}\n`;
  let bytes = 0, queued = 0, inFlight = 0, omitted = 0;
  let failed = false, ending = false, rotated = false;
  let file: FileHandle | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pump: Promise<void> | undefined, closing: Promise<void> | undefined;
  const queue: Buffer[] = [];

  function fail(error: unknown) {
    if (failed) return;
    failed = true; queue.length = queued = omitted = 0;
    clearTimeout(timer);
    const handle = file; file = undefined;
    void handle?.close().catch(() => {});
    try { warn(`Debug logging stopped (${code(error) ?? 'I/O error'}). Tracking is unchanged.`); }
    catch { /* A retired Pi UI cannot receive a warning. */ }
  }
  async function newPart() {
    file = await open(path, 'wx', 0o600);
    await file.writeFile(header);
    bytes = Buffer.byteLength(header);
  }
  async function initialize() {
    if (!sessionKey.test(id) || Buffer.byteLength(header) + 80 > limit) throw Object.assign(new Error(), { code: 'INVALID_ID_OR_LIMIT' });
    await directory(common, true);
    await directory(user);
    await prune(user);
    async function openInSession() {
      await directory(dir);
      await newPart();
    }
    // Another run may prune the empty directory between mkdir, verification and open.
    try { await openInSession(); } catch (e) {
      if (code(e) !== 'ENOENT' || file) throw e;
      await openInSession();
    }
  }
  const ready = initialize().catch(fail);

  async function drain() {
    await ready;
    while (!failed && (queue.length || omitted)) {
      if (!queue.length && omitted) {
        const notice = Buffer.from(`${new Date().toISOString()} journal.omitted count=${omitted} reason=buffer_full\n`);
        queue.push(notice); queued += notice.length; omitted = 0;
      }
      if (bytes + queue[0].length > limit) {
        await file!.close(); file = undefined;
        await rename(path, `${path}.1`); rotated = true;
        await newPart();
      }
      let n = 0, size = 0;
      for (const row of queue) {
        if (bytes + size + row.length > limit || size + row.length > BATCH) break;
        size += row.length; n++;
      }
      const batch = Buffer.concat(queue.splice(0, n), size);
      queued -= size; inFlight = size;
      await file!.writeFile(batch);
      bytes += size; inFlight = 0;
    }
  }
  function flush() {
    clearTimeout(timer); timer = undefined;
    return pump ??= drain().catch(fail).finally(() => {
      pump = undefined;
      if (!failed && !ending && (queue.length || omitted)) schedule();
    });
  }
  function schedule() {
    if (pump) return;
    if (queued >= BATCH) { void flush(); return; }
    timer ??= setTimeout(flush, 250).unref();
  }
  function record(line: string) {
    if (ending || failed) return;
    const time = new Date().toISOString();
    const max = Math.min(4096, limit - Buffer.byteLength(header));
    const row = Buffer.from(line.length > max || Buffer.byteLength(line) + time.length + 2 > max
      ? `${time} journal.omitted reason=oversize_record\n` : `${time} ${line}\n`);
    if (queued + inFlight + row.length > BUFFER) { omitted++; return; }
    queue.push(row); queued += row.length;
    schedule();
  }
  async function finish() {
    do { await flush(); } while (!failed && (queue.length || omitted));
    if (failed) return;
    await file!.close(); file = undefined;
    if (rotated) await rename(`${path}.1`, `${closedPath}.1`);
    await rename(path, closedPath);
    await prune(user);
  }
  function close() {
    if (!closing) {
      ending = true;
      const done = finish().catch(fail);
      closing = new Promise<void>((resolve) => {
        const deadline = setTimeout(resolve, 2000);
        void done.then(() => { clearTimeout(deadline); resolve(); });
      });
    }
    return closing;
  }
  return { record, close };
}
