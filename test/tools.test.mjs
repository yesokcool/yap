// tools/backup.mjs and tools/restore.mjs against a fake Yap admin API (no
// server needed): a file erased mid-backup, keeping only the files someone
// still needs, and restoring only the files a backup uses.
//   node test/tools.test.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yap-tools-'));
const idOf = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
/** A stored file: content-addressed like the real thing. */
const file = (label, mime = 'image/png') => {
  const bytes = Buffer.concat([mime === 'image/png' ? PNG : Buffer.alloc(0), Buffer.from(label)]);
  return { id: idOf(bytes), mime, bytes };
};

// ── A fake Yap admin API ──────────────────────────────────────────────────
const server = {
  tables: {}, // emojis, users, reactions, drawings, sounds…
  messages: [],
  blobs: new Map(), // id → file
  erasedMidway: new Set(), // listed, but gone by the time it's fetched
  uploads: [],
  phases: [],
  parts: [],
  paged: null, // { tables, more } = answer like a server that pages the tables that grow
};
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.headers.authorization !== 'Bearer test-admin') return json({ ok: false }, 401);
    if (url.pathname === '/api/admin/export' && server.paged) {
      // Like the real one since 2026-12-24, with three rows to a page.
      const { tables, more } = server.paged;
      const after = Number(url.searchParams.get('after'));
      const table = url.searchParams.get('table');
      const rows = table ? more[table] : server.messages;
      const page = rows.slice(after, after + 3);
      const next = after + 3 < rows.length ? after + 3 : null;
      if (table) return json({ rows: page, next });
      return json({ schema: 22, ...(after ? {} : { ...tables, more: Object.keys(more) }), messages: page, next });
    }
    if (url.pathname === '/api/admin/export') return json({ schema: 18, channels: [], ...server.tables, messages: url.searchParams.get('after') === '0' ? server.messages : [], next: null });
    if (url.pathname === '/api/admin/stats') return json({ hub: { databaseBytes: 1, messages: server.messages.length }, media: { blobs: [...server.blobs.keys()].filter((id) => !server.erasedMidway.has(id)).length, databaseBytes: 1 } });
    if (url.pathname === '/api/admin/media') return json([...server.blobs.values()].map((b) => ({ id: b.id, mime: b.mime, size: b.bytes.length })));
    const one = url.pathname.match(/^\/api\/admin\/media\/([a-f0-9]{32})$/);
    if (one) {
      const b = server.blobs.get(one[1]);
      if (!b || server.erasedMidway.has(b.id)) return res.writeHead(404).end('Gone.');
      return res.writeHead(200, { 'Content-Type': b.mime }).end(b.bytes);
    }
    if (url.pathname === '/api/admin/media-put') {
      server.uploads.push(idOf(body));
      return json({ ok: true, id: idOf(body) });
    }
    if (url.pathname === '/api/admin/import') {
      const part = JSON.parse(body);
      server.phases.push(part.phase);
      server.parts.push(part);
      return json({ ok: true, count: (part.messages ?? part.rows)?.length ?? 0 });
    }
    return json({ ok: false }, 404);
  });
});
await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${fake.address().port}`;
/** Run a tool against the fake server; returns its output (throws if it fails). */
const tool = async (name, args = [], env = {}) => {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(ROOT, 'tools', name), ...args], {
    env: { ...process.env, YAP_URL: BASE, YAP_ADMIN_KEY: 'test-admin', ...env },
  });
  return stdout + stderr;
};
const backupDir = path.join(tmp, 'backups');
const saved = () => fs.readdirSync(path.join(backupDir, 'media')).map((f) => f.split('.')[0]).sort();
const ids = (...files) => files.map((f) => f.id).sort();

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(['✓', name]);
  } catch (err) {
    results.push(['✗', name, err]);
  }
}

const emoji = file('party');
const picture = file('a picture in a post');
const sealed = file('sealed bytes', 'application/octet-stream');
const orphan = file('uploaded, never sent');
const ghost = file('erased while the backup ran');
const fresh = file('uploaded to the emptied server');

await test('backup: every file the server lists; one erased in between is skipped, not a failure', async () => {
  server.tables = { emojis: [{ id: emoji.id, name: 'party' }], users: [], reactions: [], drawings: [], sounds: [] };
  server.messages = [{ id: 'm1', channelId: 'general', uid: 'u1', body: 'look', ts: 1, image: { id: picture.id, width: 1, height: 1 }, deletedAt: null }];
  for (const b of [emoji, picture, sealed, orphan, ghost]) server.blobs.set(b.id, b);
  server.erasedMidway.add(ghost.id);
  const out = await tool('backup.mjs', [], { YAP_BACKUP_DIR: backupDir });
  assert.match(out, /backup ok .*1 erased meanwhile/);
  assert.deepEqual(saved(), ids(emoji, picture, sealed, orphan));
  assert.ok(fs.existsSync(path.join(backupDir, 'media', `${sealed.id}.bin`)), 'sealed pictures are kept as .bin');
});

await test('backup: a file stays while the server or a kept snapshot needs it, and goes after', async () => {
  // An older snapshot still shows the picture (restoring it needs the file).
  fs.writeFileSync(path.join(backupDir, 'yap-2000-01-01.json.gz'), zlib.gzipSync(JSON.stringify({ format: 'yap-backup', messages: server.messages, emojis: [] })));
  // Today the post is deleted (its picture erased), and the sealed picture's owner deleted it.
  server.messages = [{ id: 'm1', channelId: 'general', uid: 'u1', body: '', ts: 1, deletedAt: 2 }];
  server.blobs.delete(picture.id);
  server.blobs.delete(sealed.id);
  server.blobs.delete(ghost.id);
  await tool('backup.mjs', [], { YAP_BACKUP_DIR: backupDir });
  assert.deepEqual(saved(), ids(emoji, picture, orphan), 'the picture stays (an older snapshot needs it), the sealed one goes');
  fs.unlinkSync(path.join(backupDir, 'yap-2000-01-01.json.gz'));
  const out = await tool('backup.mjs', [], { YAP_BACKUP_DIR: backupDir });
  assert.match(out, /1 no longer needed removed/);
  assert.deepEqual(saved(), ids(emoji, orphan), 'nothing needs the picture any more');
});

/** A backup folder with 60 older snapshots, and last night's from a server with 8 messages and 6 files (2 of them sealed). */
const DAY = 86_400_000;
const nights = async (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  server.tables = { emojis: [{ id: emoji.id, name: 'party' }] };
  server.messages = Array.from({ length: 8 }, (_, i) => ({ id: `m${i}`, body: 'hi', ts: i + 1, deletedAt: null }));
  server.blobs = new Map([emoji, picture, orphan, file('one more'), sealed, file('sealed too', 'application/octet-stream')].map((b) => [b.id, b]));
  const old = zlib.gzipSync(JSON.stringify({ format: 'yap-backup', messages: server.messages.slice(0, 5), emojis: [], stats: { media: { blobs: 4 } } }));
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, `yap-${new Date(Date.UTC(2000, 0, 1) + i * DAY).toISOString().slice(0, 10)}.json.gz`), old);
  const list = () => fs.readdirSync(dir).filter((f) => f.endsWith('.json.gz')).sort();
  const files = () => fs.readdirSync(path.join(dir, 'media')).sort();
  const run = () => tool('backup.mjs', [], { YAP_BACKUP_DIR: dir });
  const out = await run();
  assert.doesNotMatch(out, /WARNING/);
  assert.deepEqual([list().length, list()[0], files().length], [60, 'yap-2000-01-02.json.gz', 6], 'a normal night: the oldest snapshot goes');
  // A day passes: the snapshot just made becomes an earlier day's.
  let day = 0;
  const nextDay = () => fs.renameSync(path.join(dir, list().at(-1)), path.join(dir, `yap-2010-01-0${++day}.json.gz`));
  return { dir, list, files, run, nextDay };
};

await test('backup: a server that lost everything: the backup keeps every snapshot and file, night after night, and says so', async () => {
  const { dir, list, files, run, nextDay } = await nights('emptied');
  const before = files();
  const good = fs.readFileSync(path.join(dir, list().at(-1)));
  server.tables = { emojis: [] };
  server.messages = [];
  server.blobs = new Map();
  await assert.rejects(run(), (err) => /backup FAILED: the server has only 0 messages, and today's earlier copy .* has 8/.test(err.stderr));
  assert.ok(good.equals(fs.readFileSync(path.join(dir, list().at(-1)))), 'the same day: that copy is not replaced');
  for (let night = 1; night <= 3; night++) {
    nextDay();
    if (night === 2) {
      // Someone has said hi on the emptied server, with a picture.
      server.blobs.set(fresh.id, fresh);
      server.messages = [{ id: 'new', body: 'hi?', ts: 1, image: { id: fresh.id, width: 1, height: 1 }, deletedAt: null }];
    }
    const lines = (await run()).trim().split('\n');
    assert.match(lines[0], /backup ok/);
    assert.match(lines[1], /WARNING: the server has [01] messages and [01] stored files, down from 8 and 6 in yap-/);
    assert.ok(lines[1].length <= 300, `${lines[1].length} characters`);
    assert.equal(list().length, 60 + night);
    assert.deepEqual(files().filter((f) => !f.startsWith(fresh.id)), before);
  }
  // Emptied on purpose: everything moved elsewhere, as the warning says. The next night starts afresh, and the old files stay with their snapshots.
  const moved = path.join(tmp, 'moved');
  fs.mkdirSync(moved);
  for (const f of fs.readdirSync(dir)) fs.renameSync(path.join(dir, f), path.join(moved, f));
  assert.doesNotMatch(await run(), /WARNING/);
  assert.deepEqual([list().length, files().length], [1, 1]);
  assert.deepEqual(fs.readdirSync(path.join(moved, 'media')).filter((f) => !f.startsWith(fresh.id)).sort(), before);
});

await test('backup: only the stored files are lost: none leave the backup; back to normal, one its owner deleted does', async () => {
  const { list, files, run, nextDay } = await nights('files-lost');
  const all = server.blobs;
  server.blobs = new Map([[fresh.id, fresh]]);
  nextDay();
  assert.match(await run(), /WARNING: the server has 8 messages and 1 stored files, down from 8 and 6 /);
  assert.deepEqual([list().length, files().length], [61, 7]);
  // The files are back, but for one sealed picture its owner deleted.
  server.blobs = new Map([...all].filter(([id]) => id !== sealed.id));
  nextDay();
  const out = await run();
  assert.doesNotMatch(out, /WARNING/);
  assert.match(out, /2 no longer needed removed/);
  assert.deepEqual([list().length, files().length, files().includes(`${sealed.id}.bin`)], [60, 5, false]);
});

await test('backup: a damaged snapshot: the night’s backup still works, and no file it may need goes', async () => {
  const { dir, list, files, run, nextDay } = await nights('damaged');
  nextDay();
  const damaged = list()[30];
  fs.writeFileSync(path.join(dir, damaged), 'half a fi');
  assert.doesNotMatch(await run(), /WARNING/, 'nothing to say while nothing would go');
  server.blobs.delete(orphan.id);
  const out = await run();
  assert.match(out, /backup ok/);
  assert.ok(out.includes(`WARNING: ${damaged} can't be read`), out);
  assert.deepEqual([list().length, files().length], [60, 6]);
});

await test('restore: the files the backup uses, and sealed pictures; nothing else', async () => {
  const dir = path.join(tmp, 'restore');
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  const used = { emoji: file('e'), avatar: file('a'), postPicture: file('p'), doodle: file('d'), drawing: file('w'), clip: file('RIFF clip', 'audio/wav') };
  const deletedPicture = file('a deleted post’s picture');
  const unused = file('nobody uses this');
  const sealedNote = file('encrypted', 'application/octet-stream');
  const ext = { 'image/png': 'png', 'audio/wav': 'wav', 'application/octet-stream': 'bin' };
  for (const b of [...Object.values(used), deletedPicture, unused, sealedNote]) fs.writeFileSync(path.join(dir, 'media', `${b.id}.${ext[b.mime]}`), b.bytes);
  const backup = {
    format: 'yap-backup', schema: 18,
    emojis: [{ id: used.emoji.id, name: 'e', deleted_at: 5 }], // deleted emojis too: old messages still show them
    users: [{ id: 'u1', avatar: used.avatar.id }],
    messages: [
      { id: 'live', body: 'hi', ts: 1, image: { id: used.postPicture.id, width: 1, height: 1 }, deletedAt: null },
      { id: 'gone', body: '', ts: 2, image: { id: deletedPicture.id, width: 1, height: 1 }, deletedAt: 3 },
    ],
    reactions: [{ message_id: 'live', user_id: 'u2', emoji: `<d:${used.doodle.id}>` }, { message_id: 'gone', user_id: 'u2', emoji: `<d:${unused.id}>` }],
    drawings: [{ id: 'dr', media_id: used.drawing.id }],
    sounds: [{ id: 's', media_id: used.clip.id }],
  };
  const backupFile = path.join(dir, 'yap-2026-01-01.json.gz');
  fs.writeFileSync(backupFile, zlib.gzipSync(JSON.stringify(backup)));
  server.uploads = [];
  server.phases = [];
  const out = await tool('restore.mjs', [backupFile, '--to', BASE]);
  assert.deepEqual(server.uploads.sort(), ids(...Object.values(used), sealedNote));
  assert.match(out, /files: 7 \(2 this backup doesn't use left out\)/);
  assert.deepEqual(server.phases, ['check', 'begin', 'rows', 'messages', 'finish']);
});

await test('a server whose tables come in pages: the backup has every row, and a restore sends big tables in pieces', async () => {
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  // Strokes: 5 MB of them, more than one request should carry.
  const more = { strokes: many(10, (i) => ({ id: `s${i}`, data: 'x'.repeat(500_000) })), reactions: many(4, (i) => ({ message_id: `m${i}`, emoji: '👍' })), edits: [] };
  server.paged = { tables: { emojis: [], users: [{ id: 'u1' }], channels: [], drawings: [], sounds: [] }, more };
  server.messages = many(7, (i) => ({ id: `m${i}`, body: `hi ${i}`, ts: i + 1 }));
  const dir = path.join(tmp, 'paged');
  await tool('backup.mjs', [], { YAP_BACKUP_DIR: dir });
  const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.json.gz')));
  const backup = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
  for (const table of Object.keys(more)) assert.deepEqual(backup[table], more[table], table);
  assert.deepEqual(backup.messages, server.messages);
  assert.deepEqual([backup.users, backup.more, backup.next], [[{ id: 'u1' }], undefined, undefined]);
  server.parts = [];
  await tool('restore.mjs', [file, '--to', BASE]);
  const [begin] = server.parts.filter((p) => p.phase === 'begin');
  assert.deepEqual([begin.data.strokes, begin.data.users], [undefined, [{ id: 'u1' }]]);
  const strokes = server.parts.filter((p) => p.phase === 'rows' && p.table === 'strokes');
  assert.ok(strokes.length >= 3 && strokes.every((p) => JSON.stringify(p).length < 2.2 * 1024 * 1024), `${strokes.length} pieces`);
  assert.deepEqual(strokes.flatMap((p) => p.rows), more.strokes);
  assert.deepEqual(server.parts.filter((p) => p.table === 'reactions').flatMap((p) => p.rows), more.reactions);
  server.paged = null;
});

await test('publish-desktop: the v2 update signature signs exactly what the apps check', async () => {
  const { updateMessage } = await import('../tools/lib.mjs');
  const hash = 'AB'.repeat(32);
  // The same string desktop/src/update.rs › signed_message_format expects.
  assert.equal(updateMessage('linux-x86_64', '1.2.3', hash), `yap-update-v2\nlinux-x86_64\n1.2.3\n${'ab'.repeat(32)}`);
  // A throwaway key: what it signs for one version or platform doesn't verify for another.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const sig = crypto.sign(null, Buffer.from(updateMessage('linux-x86_64', '1.2.3', hash)), privateKey);
  assert.ok(crypto.verify(null, Buffer.from(updateMessage('linux-x86_64', '1.2.3', hash)), publicKey, sig));
  assert.ok(!crypto.verify(null, Buffer.from(updateMessage('linux-x86_64', '9.9.9', hash)), publicKey, sig));
  assert.ok(!crypto.verify(null, Buffer.from(updateMessage('windows-x86_64', '1.2.3', hash)), publicKey, sig));
  const script = fs.readFileSync(path.join(ROOT, 'tools/publish-desktop.mjs'), 'utf8');
  assert.match(script, /sig2: sig2\.toString\('base64'\)/, 'latest.json carries sig2');
  assert.match(script, /sig: sig\.toString\('base64'\)/, 'and still sig, for apps from before v2');
});

await test('emoji data: the iPhone/Mac app bundles the same file the web serves', async () => {
  const web = fs.readFileSync(path.join(ROOT, 'web/emoji-data.json'));
  const apple = fs.readFileSync(path.join(ROOT, 'apple/YapKit/Sources/YapCore/Resources/emoji-data.json'));
  assert.ok(web.equals(apple), 'run node tools/build-emoji-data.mjs: it writes both');
});

fake.close();
fs.rmSync(tmp, { recursive: true, force: true });
for (const [mark, name, err] of results) {
  console.log(`${mark} ${name}`);
  if (err) console.log(`    ${err.stack ?? err}`);
}
const failed = results.filter((r) => r[0] === '✗').length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
