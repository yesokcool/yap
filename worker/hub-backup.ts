// Backups and restores (PROTOCOL.md › Backups): the full export the
// owner's tools page through, and rebuilding an empty server from one.
import { toMessage, type MessageRow } from './rows';
import { MIGRATIONS, eraseDeletedPosts, fillDrawPages } from './schema';
import type { HubHost } from './hub-host';

/**
 * A Durable Object's answer to its Worker may be 32 MiB at most: past that the
 * call fails, and so would every backup from then on. A page stops at this many
 * characters, far under it, so it's also little work for one request.
 */
const PAGE_CHARS = 2 * 1024 * 1024;

/** The tables that grow with use: their name in a backup, the table, the order a whole backup lists it in. */
const GROWING = {
  reactions: ['reactions', 'ts'],
  edits: ['message_edits', 'edited_at'],
  strokes: ['strokes', 'ts'],
  drawVersions: ['draw_versions', 'ts'],
  pollVotes: ['poll_votes', 'ts'],
  modLog: ['mod_log', 'id'],
} as const;
type Growing = keyof typeof GROWING;
const isGrowing = (name: string): name is Growing => Object.hasOwn(GROWING, name);

/** Rows up to `limit` or about `chars` characters, at least one; `more` = it stopped before the end. */
function takeRows<T extends Record<string, SqlStorageValue>>(rows: Iterable<T>, limit: number, chars: number): { rows: T[]; more: boolean } {
  const out: T[] = [];
  let size = 0;
  for (const row of rows) {
    if (out.length === limit || (out.length && size >= chars)) return { rows: out, more: true };
    out.push(row);
    for (const value of Object.values(row)) size += typeof value === 'string' ? value.length : 8;
  }
  return { rows: out, more: false };
}

/** One growing table, a page at a time, in the order its rows were stored: `next` (null at the end) goes in `after`. */
export function exportRows(hub: HubHost, name: string, after: number, limit = 20_000, chars = PAGE_CHARS) {
  if (!isGrowing(name)) return null;
  const { rows, more } = takeRows(hub.sql.exec<Record<string, SqlStorageValue>>(`SELECT rowid AS _row, * FROM ${GROWING[name][0]} WHERE rowid > ? ORDER BY rowid`, after), limit, chars);
  return { rows: rows.map(({ _row, ...row }) => row), next: more ? Number(rows[rows.length - 1]._row) : null };
}

/**
 * Everything, including archived channels, deleted messages and deleted
 * emojis — this is the backup. Messages are paged by ts. `paged`: the tables
 * that grow come from exportRows instead (`more` names them); an older
 * backup.mjs doesn't ask for that and gets them all with the first page.
 */
export async function exportPage(hub: HubHost, afterTs: number, limit: number, paged = false, chars = PAGE_CHARS) {
  const page = takeRows(
    hub.sql.exec<MessageRow & { deleted_at: number | null }>(
      'SELECT id, channel_id, user_id, body, ts, gif, image, edited_at, deleted_at, reply_to, pinned_at, pinned_by, extra FROM messages WHERE ts > ? ORDER BY ts',
      afterTs,
    ),
    limit, chars,
  );
  const messages = page.rows
    .map((r) => ({ ...toMessage(r), deletedAt: r.deleted_at, ...(r.reply_to ? { replyTo: r.reply_to } : {}), ...(r.pinned_by ? { pinnedBy: r.pinned_by } : {}), ...(r.extra ? { extra: r.extra } : {}) }));
  const first = afterTs <= 0;
  const all = (sql: string) => (first ? hub.sql.exec(sql).toArray() : undefined);
  const growing = (name: Growing) => (paged ? undefined : all(`SELECT * FROM ${GROWING[name][0]} ORDER BY ${GROWING[name][1]}`));
  return {
    ...(first && paged ? { more: Object.keys(GROWING) } : {}),
    schema: Number(hub.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema'").one().value),
    channels: all('SELECT * FROM channels ORDER BY kind, position'),
    aliases: all('SELECT * FROM user_aliases ORDER BY created_at'),
    users: all('SELECT * FROM users ORDER BY created_at'),
    emojis: all('SELECT * FROM emojis ORDER BY created_at'),
    // Everything else, so a backup can rebuild the server on its own (tools/restore.mjs).
    reactions: growing('reactions'),
    edits: growing('edits'),
    strokes: growing('strokes'),
    drawings: all('SELECT * FROM drawings ORDER BY ts'),
    drawPages: all('SELECT * FROM draw_pages ORDER BY id'),
    drawVersions: growing('drawVersions'),
    pollVotes: growing('pollVotes'),
    sounds: all('SELECT * FROM sounds ORDER BY created_at'),
    hangs: all('SELECT * FROM hangs ORDER BY created_at'),
    invites: all('SELECT * FROM invites ORDER BY created_at'),
    links: all('SELECT * FROM links ORDER BY position'),
    modLog: growing('modLog'),
    devices: all('SELECT * FROM devices ORDER BY created_at'),
    // Draw's page number, and the main invite key if the owner reset it (a restore keeps the link people have now).
    meta: all("SELECT * FROM meta WHERE key IN ('canvas', 'main_key')"),
    messages,
    next: page.more ? messages[messages.length - 1].ts : null,
  };
}

export type ImportPart = { phase: string; data?: Record<string, unknown>; table?: string; rows?: Record<string, unknown>[]; messages?: Record<string, unknown>[] };

/**
 * Disaster recovery: rebuild this server from a backup file, step by step
 * (tools/restore.mjs drives them). Only ever into an EMPTY server
 * (no users, no messages), so it can't overwrite anyone's real data.
 *   begin    — every table but messages (replaces the seeded channels/links)
 *   rows     — more of one growing table (`table`, as a backup calls it), when it's too big to go with begin
 *   messages — a page of messages, as exported
 *   finish   — done; everyone reconnects
 */
export async function importBackup(hub: HubHost, part: ImportPart): Promise<{ ok: boolean; message?: string; count?: number }> {
  const importing = hub.sql.exec("SELECT 1 FROM meta WHERE key = 'importing'").toArray().length > 0;
  const users = hub.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM users').one().n;
  const messages = hub.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages').one().n;
  const occupied = !importing && (users > 0 || messages > 0);
  if (occupied && (part.phase === 'check' || part.phase === 'begin')) {
    return { ok: false, message: 'This server already has people or messages. Restore only into a fresh, empty server.' };
  }
  if (part.phase === 'check') return { ok: true };
  if (part.phase === 'begin') {
    const data = part.data ?? {};
    if (Number(data.schema) > MIGRATIONS.length) return { ok: false, message: `Backup is schema ${data.schema}; this server only knows ${MIGRATIONS.length}. Deploy newer code first.` };
    hub.sql.exec('DELETE FROM channels');
    hub.sql.exec('DELETE FROM links');
    hub.sql.exec('DELETE FROM draw_pages'); // (the empty server's blank easel; the backup's drawings come next, or fillDrawPages makes them)
    let count = 0;
    for (const [key, table] of [['channels', 'channels'], ['aliases', 'user_aliases'], ['users', 'users'], ['emojis', 'emojis'], ['reactions', 'reactions'], ['edits', 'message_edits'], ['strokes', 'strokes'], ['drawings', 'drawings'], ['drawPages', 'draw_pages'], ['drawVersions', 'draw_versions'], ['pollVotes', 'poll_votes'], ['sounds', 'sounds'], ['hangs', 'hangs'], ['invites', 'invites'], ['links', 'links'], ['modLog', 'mod_log'], ['devices', 'devices'], ['meta', 'meta']] as const) {
      count += insertRows(hub, table, (data[key] as Record<string, unknown>[] | undefined) ?? []);
    }
    hub.sql.exec("INSERT INTO meta (key, value) VALUES ('importing', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
    hub.aliases = null;
    return { ok: true, count };
  }
  if (!importing) return { ok: false, message: 'Send phase "begin" first.' };
  if (part.phase === 'rows') {
    if (!isGrowing(part.table ?? '')) return { ok: false, message: 'Unknown table.' };
    return { ok: true, count: insertRows(hub, GROWING[part.table as Growing][0], part.rows ?? []) };
  }
  if (part.phase === 'messages') {
    const rows = (part.messages ?? []).map((m) => ({
      id: m.id, channel_id: m.channelId, user_id: m.uid, body: m.body ?? '', ts: m.ts,
      gif: m.gif ? JSON.stringify(m.gif) : null, image: m.image ? JSON.stringify(m.image) : null, edited_at: m.editedAt ?? null, deleted_at: m.deletedAt ?? null, reply_to: m.replyTo ?? null,
      pinned_at: m.pinnedAt ?? null, pinned_by: m.pinnedBy ?? null, extra: m.extra ?? null,
    }));
    const count = insertRows(hub, 'messages', rows);
    // Deleted posts stay erased, even from a backup taken before they were (schema < 15).
    eraseDeletedPosts(hub.sql);
    return { ok: true, count };
  }
  if (part.phase === 'finish') {
    eraseDeletedPosts(hub.sql);
    fillDrawPages(hub.sql); // a backup from before v21 has pages of strokes but no drawings
    hub.sql.exec("DELETE FROM meta WHERE key = 'importing'");
    hub.lastTs = 0;
    hub.aliases = null;
    await hub.armAlarm();
    hub.ctx.waitUntil(hub.emptyTrash());
    hub.reconnectEveryone();
    return { ok: true };
  }
  return { ok: false, message: 'Unknown phase.' };
}

/** INSERT OR IGNORE rows, keeping only columns this table really has. */
function insertRows(hub: HubHost, table: string, rows: Record<string, unknown>[]): number {
  if (!rows.length) return 0;
  const columns = new Set(hub.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((c) => c.name));
  let n = 0;
  for (const row of rows) {
    const keys = Object.keys(row).filter((k) => columns.has(k));
    if (!keys.length) continue;
    hub.sql.exec(`INSERT OR IGNORE INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, ...keys.map((k) => row[k] as SqlStorageValue));
    n++;
  }
  return n;
}
