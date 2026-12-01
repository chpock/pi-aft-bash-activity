import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createDebugJournal } from "../extensions/debug-journal.ts";

function setup(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'aft-journal-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const shared = join(temp, 'pi-aft-bash-activity');
  const user = join(shared, String(process.getuid?.() ?? 'user'));
  const warnings: string[] = [];
  const open = (id: string, fileBytes?: number) => createDebugJournal(id, (line) => warnings.push(line), { temp, fileBytes });
  return { temp, shared, user, warnings, open };
}

test('separate concurrent runs in the same ID directory; rotation keeps two byte-bounded, private, readable parts', async (t) => {
  const { open, user, warnings } = setup(t);
  const id = 'Pi.custom-Run_123';
  const first = open(id, 512), second = open(id, 512);
  for (let i = 0; i < 48; i++) first.record(`status.sample n=${i} ${'é'.repeat(40)}`);
  second.record('other-run');
  await Promise.all([first.close(), second.close()]);
  assert.deepEqual(warnings, []);
  const dir = join(user, id);
  const files = readdirSync(dir);
  assert.equal(files.length, 3);
  const previous = files.find((name) => name.endsWith('.log.1'))!;
  assert.ok(previous);
  const current = previous.slice(0, -2);
  const text = (name: string) => readFileSync(join(dir, name), 'utf8');
  assert.match(text(current), /status.sample n=47 /);
  assert.doesNotMatch(text(previous) + text(current), /status.sample n=0 |other-run|\uFFFD/);
  assert.match(text(files.find((name) => name !== previous && name !== current)!), /other-run/);
  for (const name of files) {
    const stat = lstatSync(join(dir, name));
    assert.ok(stat.size <= 512 && stat.size > 0);
    if (process.getuid) assert.equal(stat.mode & 0o777, 0o600);
  }
  if (process.getuid) for (const path of [user, dir]) assert.equal(lstatSync(path).mode & 0o777, 0o700);
});

test('cleanup bounds inactive runs across session IDs, removes expired pairs and empty session directories but leaves active/foreign files', async (t) => {
  const { open, user, warnings } = setup(t);
  const active = open('active'); active.record('still-open');
  const old = open('old', 512);
  for (let i = 0; i < 30; i++) old.record('old record ' + 'x'.repeat(60));
  await old.close();
  const oldDir = join(user, 'old');
  const aged = new Date(Date.now() - 8 * 86400_000);
  for (const name of readdirSync(oldDir)) utimesSync(join(oldDir, name), aged, aged);
  for (let i = 0; i < 21; i++) {
    const item = open(`session-${i}`); item.record('hello'); await item.close();
    if (!i) writeFileSync(join(user, 'session-0', 'unrelated.txt'), 'keep');
  }
  assert.deepEqual(warnings, []);
  assert.equal(existsSync(oldDir), false);
  assert.equal(readFileSync(join(user, 'session-0', 'unrelated.txt'), 'utf8'), 'keep');
  const files = readdirSync(user).flatMap((dir) => readdirSync(join(user, dir)));
  assert.equal(files.filter((name) => name.endsWith('.log')).length, 17);
  active.record('still-writable'); await active.close();
  assert.ok(readdirSync(join(user, 'active')).some((name) => readFileSync(join(user, 'active', name), 'utf8').includes('still-writable')));
  assert.deepEqual(warnings, []);
});

test('an unsafe session ID or a symlinked journal directory disables only that writer and warns once', async (t) => {
  const { open, temp, shared, warnings } = setup(t);
  const outside = join(temp, 'elsewhere'); mkdirSync(outside);
  const invalid = open('../elsewhere'); invalid.record('private'); await invalid.close();
  assert.equal(warnings.length, 1);
  if (process.platform === 'win32') return;
  symlinkSync(outside, shared, 'dir');
  const failed = open('legitimate');
  failed.record('private'); failed.record('another'); await failed.close(); await failed.close();
  assert.equal(warnings.length, 2);
  assert.deepEqual(readdirSync(outside), []);
});

test('a private user directory must not be writable by another user', { skip: !process.getuid }, async (t) => {
  const { open, shared, user, warnings } = setup(t);
  mkdirSync(shared); mkdirSync(user); chmodSync(user, 0o777);
  const log = open('session'); log.record('private'); await log.close();
  assert.equal(warnings.length, 1);
  assert.deepEqual(readdirSync(user), []);
});

test('a burst before storage is ready stays bounded and every omitted record is accounted for', async (t) => {
  const { open, user, warnings } = setup(t);
  const log = open('burst');
  log.record('oversize ' + 'X'.repeat(10_000));
  for (let i = 0; i < 5000; i++) log.record(`fixture.row number=${i}`);
  await log.close(); log.record('after-close');
  const dir = join(user, 'burst'); const files = readdirSync(dir);
  assert.equal(files.length, 1); assert.deepEqual(warnings, []);
  const bytes = readFileSync(join(dir, files[0]));
  assert.ok(bytes.length < 66 * 1024);
  const text = bytes.toString();
  const admitted = text.match(/fixture\.row /g)?.length ?? 0;
  const dropped = Number(text.match(/journal\.omitted count=(\d+) reason=buffer_full/)?.[1]);
  assert.ok(admitted > 0 && dropped > 0); assert.equal(admitted + dropped, 5000);
  assert.match(text, /journal.omitted reason=oversize_record/);
  assert.doesNotMatch(text, /XXXX|after-close/);
});

test('pruning during a two-part close keeps the pair together even if the writer exits', async (t) => {
  const { open, user, warnings } = setup(t);
  const pair = open('closing', 512);
  for (let i = 0; i < 20; i++) pair.record('example ' + 'x'.repeat(80));
  await pair.close();
  const dir = join(user, 'closing');
  const current = join(dir, readdirSync(dir).find((name) => name.endsWith('.log'))!);
  const previous = current + '.1';
  // The writer has renamed its predecessor, but has not yet renamed the current part.
  const live = current.replace(/\.log$/, '.open.log');
  renameSync(current, live);
  const aged = new Date(Date.now() - 8 * 86_400_000); utimesSync(previous, aged, aged);
  const other = open('other'); await other.close();
  assert.ok(existsSync(live)); assert.ok(existsSync(previous));

  // A process which exited between the two renames also owns one run, not two.
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  const withExitedPid = (path: string) => path.replace(`-${process.pid}-`, `-${exited.pid}-`);
  renameSync(live, withExitedPid(live)); renameSync(previous, withExitedPid(previous));
  await open('after-exit').close();
  assert.ok(existsSync(withExitedPid(live))); assert.ok(existsSync(withExitedPid(previous)));
  assert.deepEqual(warnings, []);
});

test('a new run still opens if concurrent retention removes its empty session directory during creation', async (t) => {
  const { open, user, warnings } = setup(t);
  const dir = join(user, 'reopening');
  let cleaned = false;
  const lstat = fsPromises.lstat;
  const hook = t.mock.method(fsPromises, 'lstat', async (path: string) => {
    if (path === dir && !cleaned) {
      await fsPromises.rmdir(dir);
      cleaned = true;
    }
    return lstat(path);
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  const journal = open('reopening'); journal.record('after-cleanup'); await journal.close();
  assert.ok(cleaned, 'the empty directory was removed before verification');
  assert.deepEqual(warnings, []);
  assert.match(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'), /after-cleanup/);
});
