#!/usr/bin/env node
// Pull a full Yap backup: the chat database (channels, people, messages,
// deleted ones as empty tombstones, emojis, reactions, drawings, …; not
// When's good or browser push subscriptions: PROTOCOL.md › Backups) into a
// dated .json.gz, plus every stored file (emojis, pictures, avatars, drawings,
// doodles, clips, sealed pictures) into a content-addressed media folder.
// Safe to run any time; files are only downloaded once. Keeps the newest 60
// daily snapshots, and only the files the server or one of them still uses
// (a deleted post's picture goes once no kept snapshot shows it). When the
// server suddenly has less than half of what a kept snapshot had, it may have
// been emptied by mistake: then nothing is deleted here, and a WARNING says so.
//
//   node tools/backup.mjs                 # server + admin key: see tools/instance.mjs
//   YAP_URL=… YAP_ADMIN_KEY=… YAP_BACKUP_DIR=… node tools/backup.mjs
//   node tools/backup.mjs --check         # only say which server and folder (install-backup.sh)
//
// Restore paths: PROTOCOL.md › Backups.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { adminKey, serverUrl } from './instance.mjs';
import { ROOT, fail, orFail, referencedMedia } from './lib.mjs';

const BASE = orFail(serverUrl);
const DIR = process.env.YAP_BACKUP_DIR ?? path.join(ROOT, 'backups');
const KEEP = 60;
const EXT = { 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/jpeg': 'jpg', 'audio/wav': 'wav' };

async function get(pathname, key) {
  const res = await fetch(`${BASE}${pathname}`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status} ${await res.text()}`);
  return res;
}

/** What a kept snapshot had: its messages, the server's stored files that day, and the files it needs. Null when it can't be read. */
function openSnapshot(name) {
  try {
    const old = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DIR, name))));
    return { name, messages: old.messages.length, files: old.stats?.media?.blobs ?? 0, needs: referencedMedia(old) };
  } catch {
    return null;
  }
}

async function main() {
  const key = adminKey();
  if (process.argv.includes('--check')) return console.log(`backs up ${BASE} into ${DIR}`);
  const started = Date.now();
  const media = path.join(DIR, 'media');
  fs.mkdirSync(media, { recursive: true });

  // Chat data, paged.
  const backup = { format: 'yap-backup', version: 1, server: BASE, exportedAt: new Date().toISOString(), messages: [] };
  let after = 0;
  for (;;) {
    const page = await (await get(`/api/admin/export?paged=1&after=${after}`, key)).json();
    // First page: every table but messages (channels, users, emojis, drawings, …), and the names of the
    // ones that grow (`more`: strokes, reactions, …), which come in pages of their own. A server from
    // before 2026-12-24 sends those with the rest.
    if (after === 0) {
      for (const [k, v] of Object.entries(page)) if (!['messages', 'next', 'more'].includes(k) && v !== undefined) backup[k] = v;
      for (const table of page.more ?? []) {
        backup[table] = [];
        for (let from = 0; from !== null;) {
          const { rows, next } = await (await get(`/api/admin/export?table=${table}&after=${from}`, key)).json();
          for (const row of rows) backup[table].push(row);
          from = next;
        }
      }
    }
    for (const m of page.messages) backup.messages.push(m);
    if (page.next === null) break;
    after = page.next;
  }
  const stats = await (await get('/api/admin/stats', key)).json();
  backup.stats = stats;

  const stamp = new Date().toISOString().slice(0, 10);
  const file = path.join(DIR, `yap-${stamp}.json.gz`);
  // A second run on the same day replaces that day's snapshot, but never with one from a server that lost its messages since.
  const earlier = fs.existsSync(file) ? openSnapshot(path.basename(file)) : null;
  if (earlier && backup.messages.length < earlier.messages / 2) {
    throw new Error(`the server has only ${backup.messages.length} messages, and today's earlier copy (${earlier.name}) has ${earlier.messages}. That copy was kept, and nothing was deleted from the backup.`);
  }
  fs.writeFileSync(`${file}.tmp`, zlib.gzipSync(JSON.stringify(backup)));
  fs.renameSync(`${file}.tmp`, file);

  // Stored files (emojis, pictures, avatars, drawings, doodles, clips, sealed
  // pictures): content-addressed, so only new ones are fetched. Through the
  // admin route, which nothing caches (a picture may be erased tomorrow).
  let fetched = 0;
  let gone = 0;
  const listed = await (await get('/api/admin/media', key)).json();
  for (const blob of listed) {
    const out = path.join(media, `${blob.id}.${EXT[blob.mime] ?? 'bin'}`);
    if (fs.existsSync(out)) continue;
    const res = await fetch(`${BASE}/api/admin/media/${blob.id}`, { headers: { Authorization: `Bearer ${key}` } });
    if (res.status === 404) {
      gone++; // erased (its post deleted) since the list was made
      continue;
    }
    if (!res.ok) throw new Error(`media ${blob.id}: HTTP ${res.status}`);
    fs.writeFileSync(`${out}.tmp`, Buffer.from(await res.arrayBuffer()));
    fs.renameSync(`${out}.tmp`, out);
    fetched++;
  }

  // Did the server lose things? (Not by people deleting posts: those stay in the export as empty rows.)
  const snapshots = fs.readdirSync(DIR).filter((f) => /^yap-\d{4}-\d{2}-\d{2}\.json\.gz$/.test(f)).sort();
  const opened = new Map(snapshots.map((name) => [name, openSnapshot(name)]));
  const fuller = [...opened.values()].filter((s) => s && (backup.messages.length < s.messages / 2 || listed.length < s.files / 2)).pop();

  // Keep the newest KEEP snapshots (all of them, if it did).
  const old = fuller ? [] : snapshots.slice(0, Math.max(0, snapshots.length - KEEP));
  for (const name of old) fs.unlinkSync(path.join(DIR, name));

  // And only the files someone still needs: the server's, or a kept snapshot's
  // (to restore it). A deleted post's picture, or a sealed picture its owner
  // deleted, goes once nothing refers to it. All stay if the server lost things
  // (no snapshot names the sealed ones), or if a snapshot can't say what it needs.
  let pruned = 0;
  const onServer = new Set(listed.map((b) => b.id));
  const unlisted = fs.readdirSync(media).filter((f) => !onServer.has(f.split('.')[0]));
  const kept = snapshots.slice(old.length);
  const unreadable = kept.find((name) => !opened.get(name));
  if (!fuller && !unreadable) {
    const needed = new Set(kept.flatMap((name) => [...opened.get(name).needs]));
    for (const f of unlisted) {
      if (needed.has(f.split('.')[0]) && !f.endsWith('.tmp')) continue;
      fs.unlinkSync(path.join(media, f));
      pruned++;
    }
  }

  const mb = (n) => `${(n / 1e6).toFixed(2)} MB`;
  console.log(
    `${new Date().toISOString()} backup ok → ${path.relative(ROOT, file)} ` +
      `(${backup.messages.length} messages, ${backup.emojis.length} emojis, +${fetched} files${gone ? `, ${gone} erased meanwhile` : ''}${pruned ? `, ${pruned} no longer needed removed` : ''}; ` +
      `chat db ${mb(stats.hub.databaseBytes)} / 1 GB, media db ${mb(stats.media.databaseBytes)} / 1 GB; ${Date.now() - started} ms)`,
  );
  const warn = (text) => console.log(`${new Date().toISOString()} WARNING: ${text}`);
  if (fuller) {
    warn(
      `the server has ${backup.messages.length} messages and ${listed.length} stored files, down from ${fuller.messages} and ${fuller.files} in ${fuller.name}. ` +
        'Nothing was deleted from the backup. If they were removed on purpose, move everything in the backups folder somewhere else; if not, restore the server from it.',
    );
  } else if (unreadable && unlisted.length) {
    warn(`${unreadable} can't be read (it may be damaged), so no stored files were deleted from the backup.`);
  }
  // Heads-up well before a database fills (Yap also warns the owner/mods in the app).
  for (const [name, bytes] of [['chat', stats.hub.databaseBytes], ['media', stats.media.databaseBytes]]) {
    if (bytes > 0.8 * 1024 ** 3) console.log(`${new Date().toISOString()} WARNING: the ${name} database is ${mb(bytes)} — over 80% of its 1 GB.`);
  }
}

main().catch((err) => fail(`${new Date().toISOString()} backup FAILED: ${err.message}`));
