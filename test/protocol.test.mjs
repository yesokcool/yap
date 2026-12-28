// End-to-end protocol test against a running server. Easiest: npm run test:all
// (it starts a server with everything below). By hand:
//   YAP_URL=http://localhost:8787 YAP_KEY=testkey YAP_ADMIN_KEY=testadmin node test/protocol.test.mjs
// with the server started as CLAUDE.md › Commands says; the fake ntfy and Web
// Push services listen on YAP_TEST_NTFY_PORT (8790) and YAP_TEST_PUSH_PORT (8791).
// Uses Node 22's built-in WebSocket. Each run uses fresh random user ids, so
// it is safe against a dev server with existing data.
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

const BASE = process.env.YAP_URL ?? 'http://localhost:8787';
const KEY = process.env.YAP_KEY ?? '';
// Needed: new users wait in the waiting room until let in (the tests use the admin API).
const ADMIN = process.env.YAP_ADMIN_KEY ?? '';
const admin = (path, init = {}) => fetch(`${BASE}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${ADMIN}` } });
const WS_BASE = BASE.replace(/^http/, 'ws');
const rid = () => Math.random().toString(36).slice(2, 10);
// Names are unique per server now, so every run uses fresh ones.
const RUN = rid().slice(0, 4);
const ALICE = `Alice ${RUN}`;
const BOB = `Bob ${RUN}`;

// The made-up password every suite signs up with (CLAUDE.md › Commands).
const TEST_PASSWORD = 'correct-horse-582039';
// Old 6-digit PINs still sign in. Only a test server makes new ones: POST
// /api/admin/test-pin, there when it runs with --var TEST_PINS:1 (npm run test:all does).
const TEST_PIN = '582039';
/** Give an account an old PIN like the ones from before 2026-10-11 (the test server's TEST_PINS). */
const makePinAccount = async (uid, pin = TEST_PIN) => {
  const res = await admin(`/api/admin/test-pin?uid=${uid}&pin=${pin}`, { method: 'POST' });
  if (res.status === 404) skip('start the server with --var TEST_PINS:1 to test old PIN accounts');
  const body = await res.json();
  assert.equal(body.ok, true, JSON.stringify(body));
};

class Client {
  constructor(name) {
    this.name = name;
    this.uid = null; // known after hello
    this.token = null; // device token; set to reconnect as the same account
    this.inbox = [];
    this.waiters = [];
  }
  /** Key travels in the WebSocket subprotocol like the web client does (or ?key= with `query`). */
  async open(key = KEY, { query = false } = {}) {
    this.ws = query || !key
      ? new WebSocket(`${WS_BASE}/ws?key=${encodeURIComponent(key)}`)
      : new WebSocket(`${WS_BASE}/ws`, ['yap', `key.${key}`]);
    this.ws.addEventListener('message', (e) => {
      if (e.data === 'pong') return;
      const msg = JSON.parse(e.data);
      const i = this.waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(msg);
      else this.inbox.push(msg);
    });
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error(`${this.name}: socket failed`)), { once: true });
    });
    return this;
  }
  send(msg) {
    this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  next(pred, ms = 3000) {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const j = this.waiters.indexOf(w);
        if (j >= 0) {
          this.waiters.splice(j, 1);
          reject(new Error(`${this.name}: timed out waiting (inbox: ${JSON.stringify(this.inbox.map((m) => m.t))})`));
        }
      }, ms);
    });
  }
  /** Reconnect with the device token, or sign up (name + password) and get let in via the admin API. */
  async hello() {
    if (this.token) this.send({ t: 'hello', v: 1, token: this.token, client: 'test' });
    else this.send({ t: 'hello', v: 1, signup: { name: this.name, pin: TEST_PASSWORD, color: '#ff8800' }, client: 'test' });
    const first = await this.next((m) => m.t === 'ready' || m.t === 'pending' || (m.t === 'error' && m.re === 'hello'));
    if (first.t === 'error') throw new Error(`${this.name}: ${first.code} ${first.message}`);
    if (first.token) this.token = first.token;
    this.uid = first.uid;
    if (first.t === 'pending') {
      if (!ADMIN) throw new Error('new users wait to be let in: set YAP_ADMIN_KEY');
      await admin(`/api/admin/role?uid=${this.uid}&role=member`, { method: 'POST' });
      this.ready = await this.next((m) => m.t === 'ready');
    } else {
      this.ready = first;
    }
    return this.ready;
  }
  close() {
    this.ws.close();
  }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** [code, reason] once the server closes this client's socket. */
const closeOf = (c) => new Promise((resolve) => c.ws.addEventListener('close', (e) => resolve([e.code, e.reason]), { once: true }));

/** A test that can't run here says so (and why) instead of passing without checking anything. */
class Skip extends Error {}
const skip = (why) => {
  throw new Skip(why);
};
// npm run test:all sets this: everything a test needs is there, so a skip is a failure.
const STRICT = process.env.YAP_TEST_STRICT === '1';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(['✓', name]);
  } catch (err) {
    results.push(err instanceof Skip ? ['○', `${name} (skipped: ${err.message})`] : ['✗', name, err]);
  }
}

// ── Auth ────────────────────────────────────────────────────────────────
await test('/api/check reports key state', async () => {
  const good = await (await fetch(`${BASE}/api/check?key=${encodeURIComponent(KEY)}`)).json();
  assert.equal(good.ok, true);
  assert.equal(good.protocol, 1);
  if (KEY) {
    const bad = await (await fetch(`${BASE}/api/check?key=nope`)).json();
    assert.equal(bad.ok, false);
    assert.equal(bad.keyRequired, true);
  }
});

if (KEY) {
  // PROTOCOL.md › Resetting the main link: signed-in devices with an old key keep working, nobody else gets in.
  await test('a wrong key opens a socket that may only say hello with a device token; anything else closes it (4003)', async () => {
    const tries = [
      { t: 'typing', channelId: 'general' },
      { t: 'hello', v: 1, signup: { name: `Intruder ${RUN}`, pin: TEST_PASSWORD, color: '#ff8800' } },
      { t: 'hello', v: 1, login: { name: `Intruder ${RUN}`, pin: TEST_PASSWORD } },
      { t: 'hello', v: 1, token: 'not-a-device-token' },
    ];
    for (const first of tries) {
      const c = await new Client('Intruder').open('nope');
      const closed = closeOf(c);
      c.send(first);
      assert.deepEqual(await closed, [4003, 'wrong invite key'], JSON.stringify(first));
      assert.deepEqual(c.inbox, [], 'and nothing else');
    }
  });
}

await test('/api/ice returns at least STUN', async () => {
  const body = await (await fetch(`${BASE}/api/ice?key=${encodeURIComponent(KEY)}`)).json();
  assert.ok(Array.isArray(body.iceServers) && body.iceServers.length > 0);
});

await test('web client is served at /', async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<title>Yap<\/title>/);
});

// ── Session & text ──────────────────────────────────────────────────────
const a = await new Client(ALICE).open();
const b = await new Client(BOB).open();

await test('commands before hello are rejected', async () => {
  a.send({ t: 'typing', channelId: 'general' });
  const err = await a.next((m) => m.t === 'error');
  assert.equal(err.code, 'no_hello');
});

await test('heartbeat ping gets pong', async () => {
  const got = new Promise((resolve) => a.ws.addEventListener('message', (e) => e.data === 'pong' && resolve(), { once: false }));
  a.send('ping');
  await Promise.race([got, new Promise((_, r) => setTimeout(() => r(new Error('no pong')), 2000))]);
});

await test('a frame over the size limit is refused, saying what the limit is', async () => {
  a.send(JSON.stringify({ t: 'typing', pad: 'x'.repeat(400_000) }));
  const err = await a.next((m) => m.t === 'error');
  assert.equal(err.code, 'bad_frame');
  assert.match(err.message, /384 KB/);
});

await test('valid JSON that isn’t an object gets bad_json, and the socket keeps working', async () => {
  for (const frame of ['null', '42', '"hi"', '[1,2]']) {
    a.send(frame);
    assert.equal((await a.next((m) => m.t === 'error')).code, 'bad_json', frame);
  }
});

await test('hello → ready with seeded channels', async () => {
  const ready = await a.hello();
  // Alice lets people in in the tests below: only the owner and mods can. She's the owner on a
  // fresh server (the first person); on one that kept its data, she claims it.
  if (ADMIN && ready.users.find((u) => u.id === a.uid)?.role !== 'owner') {
    a.send({ t: 'owner.claim', key: ADMIN });
    await a.next((m) => m.t === 'user' && m.user.id === a.uid && m.user.role === 'owner');
  }
  assert.equal(ready.v, 1);
  assert.ok(ready.sid);
  const ids = ready.channels.map((c) => c.id);
  for (const id of ['general', 'lounge', 'gaming']) assert.ok(ids.includes(id), `missing ${id}`);
  assert.ok(ready.users.some((u) => u.id === a.uid && u.name === ALICE));
  assert.equal(ready.uid, a.uid, 'ready echoes the canonical uid');
  assert.ok(ready.sessions.some((s) => s.sid === ready.sid));
  // The live web build, so open pages can update themselves (PROTOCOL.md › Updates).
  assert.match(ready.build?.app ?? '', /^[0-9a-f]{12}$/);
  assert.match(ready.build?.style ?? '', /^[0-9a-f]{12}$/);
});

await test('no presence: connecting is never announced; joining voice is (session.join, then voice)', async () => {
  await b.hello();
  const user = await a.next((m) => m.t === 'user' && m.user.id === b.uid);
  assert.equal(user.user.name, BOB, 'a brand-new member is introduced');
  assert.equal(user.user.lastSeen, 0, 'no last-seen');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!a.inbox.some((m) => m.t === 'session.join'), 'coming online tells nobody');
  assert.ok(!b.ready.sessions.some((s) => s.uid === a.uid), 'idle sessions are not listed');
  assert.ok(b.ready.sessions.some((s) => s.sid === b.ready.sid), 'but your own is');
  b.send({ t: 'voice.join', channelId: 'lounge' });
  const join = await a.next((m) => m.t === 'session.join' && m.session.sid === b.ready.sid);
  assert.equal(join.session.voice, null, 'announced as it was, then the voice change');
  assert.equal((await a.next((m) => m.t === 'voice' && m.sid === b.ready.sid)).channelId, 'lounge');
  b.send({ t: 'voice.leave' });
  assert.equal((await a.next((m) => m.t === 'voice' && m.sid === b.ready.sid)).channelId, null);
  await a.next((m) => m.t === 'session.leave' && m.sid === b.ready.sid);
  await b.next((m) => m.t === 'voice' && m.sid === b.ready.sid && m.channelId === null);
});

let sentId;
await test('send → echo with nonce to sender, broadcast to others', async () => {
  a.send({ t: 'send', channelId: 'general', body: 'hello **world**  ', nonce: 'n1' });
  const echo = await a.next((m) => m.t === 'message' && m.nonce === 'n1');
  assert.equal(echo.message.body, 'hello **world**', 'trailing whitespace trimmed');
  assert.equal(echo.message.uid, a.uid);
  const other = await b.next((m) => m.t === 'message' && m.message.id === echo.message.id);
  assert.equal(other.nonce, undefined);
  sentId = echo.message.id;
});

await test('history returns the message, oldest first', async () => {
  b.send({ t: 'history', channelId: 'general', limit: 5 });
  const h = await b.next((m) => m.t === 'history');
  assert.equal(h.messages.at(-1).id, sentId);
  for (let i = 1; i < h.messages.length; i++) assert.ok(h.messages[i - 1].ts <= h.messages[i].ts);
});

await test('history paging with before/beforeId', async () => {
  // A channel of its own, so nothing else posting can shift the pages.
  a.send({ t: 'channel.create', name: `paging-${RUN}`, kind: 'text' });
  const { channel } = await a.next((m) => m.t === 'channel' && m.channel.name === `paging-${RUN}`);
  await b.next((m) => m.t === 'channel' && m.channel.id === channel.id);
  for (let i = 0; i < 4; i++) {
    a.send({ t: 'send', channelId: channel.id, body: `page ${i}`, nonce: `p${i}` });
    await a.next((m) => m.t === 'message' && m.nonce === `p${i}`);
  }
  a.send({ t: 'history', channelId: channel.id, limit: 2 });
  const first = await a.next((m) => m.t === 'history' && m.channelId === channel.id);
  assert.deepEqual(first.messages.map((m) => m.body), ['page 2', 'page 3']);
  assert.equal(first.hasMore, true);
  const oldest = first.messages[0];
  a.send({ t: 'history', channelId: channel.id, limit: 2, before: oldest.ts, beforeId: oldest.id });
  const second = await a.next((m) => m.t === 'history' && m.channelId === channel.id);
  assert.deepEqual(second.messages.map((m) => m.body), ['page 0', 'page 1']);
  assert.equal(second.hasMore, false);
  a.send({ t: 'channel.archive', channelId: channel.id });
  await a.next((m) => m.t === 'channel.archived' && m.channelId === channel.id);
  await b.next((m) => m.t === 'channel.archived' && m.channelId === channel.id);
  for (const c of [a, b]) c.inbox = c.inbox.filter((m) => !(m.t === 'message' && m.message.channelId === channel.id));
});

await test('a send repeated after a reconnect (same nonce) gets the message it made: stored once, heard once', async () => {
  const body = `only once ${RUN}`;
  const frame = { t: 'send', channelId: 'general', body, nonce: `again-${RUN}` };
  const reconnect = async () => {
    const c = new Client(ALICE);
    c.token = a.token;
    await c.open();
    await c.hello();
    return c;
  };
  const gone = await reconnect();
  gone.send(frame);
  gone.close(); // the socket goes before its echo is read
  const first = await b.next((m) => m.t === 'message' && m.message.body === body);
  const c = await reconnect();
  c.send(frame); // the outbox again, after ready
  const echo = await c.next((m) => m.t === 'message' && m.nonce === frame.nonce);
  assert.equal(echo.message.id, first.message.id, 'the message it already made');
  assert.equal(echo.message.body, body);
  assert.equal('nonce' in echo.message, false, 'the nonce stays out of the message');
  await assert.rejects(b.next((m) => m.t === 'message' && m.message.body === body, 500), 'nobody hears it twice');
  b.send({ t: 'history', channelId: 'general', limit: 20 });
  const h = await b.next((m) => m.t === 'history' && m.channelId === 'general');
  assert.equal(h.messages.filter((m) => m.body === body).length, 1, 'stored once');
  assert.equal(h.messages.some((m) => 'nonce' in m), false);
  // A new nonce is a new message, even with the same words.
  c.send({ ...frame, nonce: `again2-${RUN}` });
  const second = await c.next((m) => m.t === 'message' && m.nonce === `again2-${RUN}`);
  assert.notEqual(second.message.id, first.message.id);
  // Deleted meanwhile: sending it again doesn't bring it back.
  c.send({ t: 'delete', id: second.message.id });
  await b.next((m) => m.t === 'deleted' && m.id === second.message.id);
  c.send({ ...frame, nonce: `again2-${RUN}` });
  assert.equal((await c.next((m) => m.t === 'error' && m.re === 'send')).code, 'no_message');
  c.close();
  for (const x of [a, b]) x.inbox = x.inbox.filter((m) => !(m.t === 'message' && m.message.body === body) && !(m.t === 'deleted' && m.id === second.message.id));
});

await test('a message or poll edited on another device before its send is repeated is still the same one; other words under its nonce are a new one', async () => {
  const phone = new Client(ALICE);
  phone.token = a.token;
  await phone.open();
  await phone.hello();
  for (const extra of [{}, { poll: { options: ['yes', 'no'] } }]) {
    const nonce = crypto.randomUUID();
    const body = `lunch at noon? ${nonce}`;
    const echo = () => a.next((m) => m.t === 'message' && m.nonce === nonce);
    await new Promise((r) => setTimeout(r, 2200)); // the send limit is 1 per second after a burst
    a.send({ t: 'send', channelId: 'general', body, nonce, ...extra });
    const { id } = (await echo()).message;
    for (const later of ['one', 'two']) { // (twice: what it said first is still known)
      phone.send({ t: 'edit', id, body: `lunch at ${later}? ${nonce}` });
      await a.next((m) => m.t === 'edited' && m.id === id && m.body.startsWith(`lunch at ${later}`));
    }
    a.send({ t: 'send', channelId: 'general', body, nonce, ...extra });
    const again = (await echo()).message;
    assert.equal(again.id, id, extra.poll ? 'the poll' : 'the message');
    assert.equal(again.body, `lunch at two? ${nonce}`, 'as it reads now');
    a.send({ t: 'send', channelId: 'general', body: `dinner? ${nonce}`, nonce });
    const other = (await echo()).message;
    assert.notEqual(other.id, id);
    b.send({ t: 'history', channelId: 'general', limit: 20 });
    const h = await b.next((m) => m.t === 'history' && m.channelId === 'general');
    assert.deepEqual(h.messages.filter((m) => m.body.includes(nonce)).map((m) => m.id), [id, other.id]);
  }
  phone.close();
  for (const x of [a, b]) x.inbox = x.inbox.filter((m) => !(m.t === 'message' && /^(lunch|dinner)/.test(m.message.body)) && !(m.t === 'edited' && m.body.startsWith('lunch')));
});

await test('empty and oversized messages are rejected', async () => {
  a.send({ t: 'send', channelId: 'general', body: '   ' });
  assert.equal((await a.next((m) => m.t === 'error')).code, 'empty');
  a.send({ t: 'send', channelId: 'general', body: 'x'.repeat(40_001) });
  const long = await a.next((m) => m.t === 'error');
  assert.equal(long.code, 'too_long');
  assert.match(long.message, /40,000 characters/, 'the real limit, readably');
  a.send({ t: 'send', channelId: 'lounge', body: 'voice channels have no chat' });
  assert.equal((await a.next((m) => m.t === 'error')).code, 'no_channel');
});

const GIF = {
  provider: 'klipy', slug: 'hello-hi-662', title: 'Hello', width: 498, height: 280,
  mp4: 'https://static.klipy.com/ii/abc/14/af/MCCBoQlZ.mp4',
  webp: 'https://static.klipy.com/ii/abc/14/af/eUbp2uNc.webp',
  still: 'https://static1.klipy.com/ii/abc/14/af/LyWpim71.jpg',
};

await test('GIF-only message is accepted, stored and returned by history', async () => {
  a.send({ t: 'send', channelId: 'general', body: '', gif: GIF, nonce: 'g1' });
  const echo = await a.next((m) => m.t === 'message' && m.nonce === 'g1');
  assert.deepEqual(echo.message.gif, GIF);
  assert.equal(echo.message.body, '');
  const seen = await b.next((m) => m.t === 'message' && m.message.id === echo.message.id);
  assert.deepEqual(seen.message.gif, GIF);
  a.send({ t: 'history', channelId: 'general', limit: 1 });
  const h = await a.next((m) => m.t === 'history');
  assert.deepEqual(h.messages[0].gif, GIF);
});

await test('plain messages carry no gif field', async () => {
  a.send({ t: 'send', channelId: 'general', body: 'just text', nonce: 'g2' });
  const echo = await a.next((m) => m.t === 'message' && m.nonce === 'g2');
  assert.equal('gif' in echo.message, false);
});

await test('GIFs pointing anywhere but KLIPY are rejected', async () => {
  const bad = [
    { ...GIF, mp4: 'https://evil.example/pixel.mp4' },
    { ...GIF, webp: 'http://static.klipy.com/x.webp' },
    { ...GIF, still: 'https://static.klipy.com.evil.example/x.jpg' },
    { ...GIF, gif: 'https://static.klipy.com/x" onerror="alert(1).gif' },
    { ...GIF, provider: 'giphy' },
    { ...GIF, width: 0 },
    { ...GIF, slug: '../../etc' },
    { provider: 'klipy', slug: 'x', title: '', width: 10, height: 10 },
  ];
  for (const gif of bad) {
    a.send({ t: 'send', channelId: 'general', body: '', gif });
    const err = await a.next((m) => m.t === 'error');
    assert.equal(err.code, 'bad_gif', JSON.stringify(gif));
  }
});

await test('/api/config hands the GIF key only to invited clients', async () => {
  const ok = await fetch(`${BASE}/api/config?key=${encodeURIComponent(KEY)}`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.ok('gifs' in body);
  if (KEY) assert.equal((await fetch(`${BASE}/api/config?key=nope`)).status, 401);
});

await test('typing reaches others, not the sender', async () => {
  a.send({ t: 'typing', channelId: 'general' });
  const t = await b.next((m) => m.t === 'typing');
  assert.equal(t.uid, a.uid);
});

await test('only the author can delete; delete is broadcast', async () => {
  b.send({ t: 'delete', id: sentId });
  assert.equal((await b.next((m) => m.t === 'error')).code, 'forbidden');
  a.send({ t: 'delete', id: sentId });
  const d = await b.next((m) => m.t === 'deleted');
  assert.equal(d.id, sentId);
  a.send({ t: 'history', channelId: 'general', limit: 10 });
  const h = await a.next((m) => m.t === 'history');
  assert.ok(!h.messages.some((m) => m.id === sentId), 'deleted message hidden from history');
});

await test('profile change is broadcast', async () => {
  a.send({ t: 'profile', name: `  Alice\u0000 Cooper ${RUN}  `, color: '#00AA00' });
  const u = await b.next((m) => m.t === 'user' && m.user.id === a.uid);
  assert.equal(u.user.name, `Alice Cooper ${RUN}`);
  assert.equal(u.user.color, '#00aa00');
});

let created;
await test('channel names are kept as typed; archive hides it', async () => {
  a.send({ t: 'channel.create', name: 'Movie Night!', kind: 'text' });
  created = (await b.next((m) => m.t === 'channel')).channel;
  assert.equal(created.name, 'Movie Night!');
  assert.equal(created.kind, 'text');
  b.send({ t: 'channel.archive', channelId: created.id });
  assert.equal((await a.next((m) => m.t === 'channel.archived')).channelId, created.id);
  // Its messages are kept for backups, but nobody can page them any more.
  a.send({ t: 'history', channelId: created.id });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'history')).code, 'no_channel');
});

await test('personal invites: key works, newcomer shows who invited them, revoke; ready hands members the main key', async () => {
  assert.equal(a.ready.key, KEY || undefined);
  a.send({ t: 'invite.create', label: 'for Cleo' });
  const made = await a.next((m) => m.t === 'invite.created');
  assert.match(made.key, /^yi_[A-Za-z0-9_-]{32}$/);
  assert.equal(made.invite.label, 'for Cleo');
  const check = await (await fetch(`${BASE}/api/check`, { headers: { 'X-Yap-Key': made.key } })).json();
  assert.equal(check.ok, true, 'invite key opens the door');
  const bogus = await (await fetch(`${BASE}/api/check`, { headers: { 'X-Yap-Key': `yi_${'x'.repeat(32)}` } })).json();
  assert.equal(bogus.ok, false);
  const cleo = new Client(`Cleo ${RUN}`);
  await cleo.open(made.key);
  cleo.send({ t: 'hello', v: 1, signup: { name: cleo.name, pin: TEST_PASSWORD, color: '#00aaff' }, client: 'test' });
  const pending = await cleo.next((m) => m.t === 'pending');
  assert.equal(pending.message, 'Waiting for the owner or a mod to let you in.');
  const req = await a.next((m) => m.t === 'join.request' && m.user.id === pending.uid);
  assert.match(req.user.invitedBy, /^Alice .+ \(for Cleo\)$/, 'says whose invite it was');
  a.send({ t: 'member.approve', uid: pending.uid });
  // Bob (a member) never saw the request; join.resolved says who joined and who invited them.
  const joined = await b.next((m) => m.t === 'join.resolved' && m.uid === pending.uid);
  assert.deepEqual([joined.approved, joined.user?.id, joined.user?.name, joined.user?.color], [true, pending.uid, cleo.name, '#00aaff']);
  assert.match(joined.user.invitedBy, /^Alice .+ \(for Cleo\)$/);
  const cleoReady = await cleo.next((m) => m.t === 'ready');
  assert.equal(cleoReady.key, KEY || undefined, 'members get the main key, so revoking the invite never locks them out');
  b.send({ t: 'invite.revoke', id: made.invite.id });
  assert.equal((await b.next((m) => m.t === 'error' && m.re === 'invite.revoke')).code, 'forbidden');
  a.send({ t: 'invite.revoke', id: made.invite.id });
  const list = await a.next((m) => m.t === 'invites');
  const mine = list.invites.find((i) => i.id === made.invite.id);
  assert.equal(mine.revoked, true);
  assert.equal(mine.uses, 1);
  cleo.close();
});

await test('a personal link used twice: the second request says who used it before (links can be passed on)', async () => {
  a.send({ t: 'invite.create', label: 'for Dee' });
  const made = await a.next((m) => m.t === 'invite.created');
  const join = async (name) => {
    const c = new Client(name);
    await c.open(made.key);
    c.send({ t: 'hello', v: 1, signup: { name, pin: TEST_PASSWORD, color: '#00aaff' }, client: 'test' });
    const pending = await c.next((m) => m.t === 'pending');
    const req = await a.next((m) => m.t === 'join.request' && m.user.id === pending.uid);
    return { c, uid: pending.uid, user: req.user };
  };
  const first = await join(`Dee ${RUN}`);
  assert.match(first.user.invite.by, /^Alice /, "the inviter's name");
  assert.deepEqual([first.user.invite.label, first.user.invite.usedBy], ['for Dee', []], 'a first use: nobody before');
  assert.match(first.user.invitedBy, /^Alice .+ \(for Dee\)$/, 'older clients still get invitedBy');
  const second = await join(`Eve ${RUN}`);
  assert.deepEqual(second.user.invite.usedBy, [`Dee ${RUN}`], 'the same link came in before, as Dee');
  // The owner connecting now sees the same in ready.pending.
  const look = new Client(ALICE);
  look.token = a.token;
  await look.open();
  const ready = await look.hello();
  assert.deepEqual(ready.pending.find((u) => u.id === second.uid)?.invite?.usedBy, [`Dee ${RUN}`]);
  assert.deepEqual(ready.pending.find((u) => u.id === first.uid)?.invite?.usedBy, [`Eve ${RUN}`], 'and the other way round');
  look.close();
  for (const p of [first, second]) {
    a.send({ t: 'member.deny', uid: p.uid });
    await a.next((m) => m.t === 'join.resolved' && m.uid === p.uid);
    p.c.close();
  }
  a.send({ t: 'invite.revoke', id: made.invite.id });
  await a.next((m) => m.t === 'invites');
});

await test('hello.client: the iPad app is "Yap for iPad" in Your devices; a client value the server doesn\'t know still gets in', async () => {
  const name = `Tablet ${RUN}`;
  const owner = await new Client(name).open();
  await owner.hello();
  const signIn = async (client) => {
    const c = await new Client(`${name} (${client})`).open();
    c.send({ t: 'hello', v: 1, login: { name, pin: TEST_PASSWORD }, client });
    const ready = await c.next((m) => m.t === 'ready' || (m.t === 'error' && m.re === 'hello'));
    assert.equal(ready.t, 'ready', `${client}: ${JSON.stringify(ready)}`);
    return c;
  };
  const ipad = await signIn('ipad');
  const odd = await signIn('some-new-thing');
  owner.send({ t: 'account.devices' });
  const { devices } = await owner.next((m) => m.t === 'devices');
  assert.equal(devices.find((d) => d.client === 'ipad')?.label, 'Yap for iPad');
  assert.ok(devices.find((d) => d.client === 'some-new-thing')?.label, 'labeled from its User-Agent');
  // An iPad that signed in with an older app (it said "ios", so "Yap for iPhone") is relabeled
  // when it comes back saying "ipad"; a device whose client didn't change keeps its label.
  const old = await new Client(`${name} (old app)`).open();
  old.send({ t: 'hello', v: 1, login: { name, pin: TEST_PASSWORD }, client: 'ios' });
  const first = await old.next((m) => m.t === 'ready');
  old.close();
  const labels = async () => {
    owner.send({ t: 'account.devices' });
    return (await owner.next((m) => m.t === 'devices')).devices;
  };
  const before = (await labels()).find((d) => d.client === 'ios');
  assert.equal(before?.label, 'Yap for iPhone');
  const back = await new Client(`${name} (updated app)`).open();
  back.send({ t: 'hello', v: 1, token: first.token, client: 'ipad' });
  await back.next((m) => m.t === 'ready');
  assert.equal((await labels()).find((d) => d.id === before.id)?.label, 'Yap for iPad', 'the default label follows the new client value');
  back.close();
  const again = await new Client(`${name} (same app)`).open();
  again.send({ t: 'hello', v: 1, token: first.token, client: 'ipad' });
  await again.next((m) => m.t === 'ready');
  assert.equal((await labels()).find((d) => d.id === before.id)?.label, 'Yap for iPad');
  for (const c of [ipad, odd, again, owner]) c.close();
});

await test('sidebar links: in ready, add (https only), remove, everyone sees it', async () => {
  const boardLink = a.ready.links.find((l) => l.view === 'board');
  assert.equal(boardLink?.name, 'Test board', 'the board link is seeded and named by BOARD_NAME');
  assert.equal(boardLink.url, `${BASE}/board`, 'with no address of its own it opens this server’s /board');
  a.send({ t: 'link.add', name: 'Bad', url: 'javascript:alert(1)' });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'link.add')).code, 'bad_url');
  a.send({ t: 'link.add', name: 'Wiki', url: 'https://example.com/wiki' });
  const added = (await b.next((m) => m.t === 'links' && m.links.some((l) => l.name === 'Wiki'))).links.find((l) => l.name === 'Wiki');
  assert.equal(added.url, 'https://example.com/wiki');
  const config = await (await fetch(`${BASE}/api/config`, { headers: { 'X-Yap-Key': KEY } })).json();
  assert.ok(config.links.some((l) => l.id === added.id), '/api/config serves the same links');
  b.send({ t: 'link.remove', id: added.id });
  assert.ok(!(await a.next((m) => m.t === 'links' && !m.links.some((l) => l.id === added.id))).links.some((l) => l.id === added.id));
});

await test('OBS links: listen-only token can join voice (shown as obs) and nothing else; turning it off kicks it', async () => {
  a.send({ t: 'obs.create' });
  const { token } = await a.next((m) => m.t === 'obs.created');
  const obs = new Client('obs');
  await obs.open();
  obs.send({ t: 'hello', v: 1, client: 'web', token });
  const ready = await obs.next((m) => m.t === 'ready');
  assert.equal(ready.uid, a.uid, 'listens as its maker');
  assert.equal(ready.key, undefined, 'no main key for OBS links');
  assert.deepEqual([ready.notify, ready.emojis, ready.links, ready.sounds, ready.hangs, ready.vault], [{ mode: 'off', topic: null, quiet: null }, [], [], [], [], undefined], 'nor the account’s push topic, or the server’s emojis, places, sounds and hangs');
  assert.ok(ready.users.length && ready.channels.some((c) => c.id === 'lounge'), 'it does get who is here and the channels (its page shows the call)');
  obs.send({ t: 'send', channelId: 'general', body: 'hi from obs' });
  assert.equal((await obs.next((m) => m.t === 'error' && m.re === 'send')).code, 'forbidden');
  // It hears nothing of the chat: whoever holds the link can't read along.
  a.send({ t: 'typing', channelId: 'general' });
  a.send({ t: 'send', channelId: 'general', body: 'not for OBS links', nonce: 'obs-quiet' });
  const said = (await b.next((m) => m.t === 'message' && m.message.body === 'not for OBS links')).message;
  a.send({ t: 'react', id: said.id, emoji: '👍', on: true });
  await b.next((m) => m.t === 'reaction' && m.messageId === said.id);
  a.send({ t: 'edit', id: said.id, body: 'still not for OBS links' });
  await b.next((m) => m.t === 'edited' && m.id === said.id);
  a.send({ t: 'notify.quiet', quiet: null });
  await a.next((m) => m.t === 'notify');
  await pause(200);
  assert.deepEqual(obs.inbox.map((m) => m.t).filter((t) => !['ready', 'user', 'session.join', 'session.leave', 'voice', 'signal', 'error'].includes(t)), [], 'only what its page needs');
  // It listens where its account is (next test).
  a.send({ t: 'voice.join', channelId: 'lounge' });
  await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === 'lounge');
  obs.send({ t: 'voice.join', channelId: 'lounge', muted: false });
  const joined = await b.next((m) => m.t === 'session.join' && m.session.sid === ready.sid);
  assert.equal(joined.session.client, 'obs', 'everyone can see it is an OBS link');
  const v = await b.next((m) => m.t === 'voice' && m.sid === ready.sid);
  assert.equal(v.channelId, 'lounge');
  assert.equal(v.muted, true, 'always muted');
  const closed = new Promise((r) => obs.ws.addEventListener('close', r, { once: true }));
  a.send({ t: 'obs.revoke' });
  assert.equal((await a.next((m) => m.t === 'obs.revoked')).count, 1);
  await closed;
  const again = new Client('obs2');
  await again.open();
  again.send({ t: 'hello', v: 1, client: 'web', token });
  assert.equal((await again.next((m) => m.t === 'error')).code, 'bad_token');
  again.close();
  a.send({ t: 'voice.leave' });
  await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === null);
});

// PROTOCOL.md › Voice › OBS links in a call. The test server runs with TEST_OBS_GRACE (seconds) instead of 5 minutes.
await test('OBS links follow their account: refused unless it is in that channel; after it leaves they keep listening for a while, then the server takes them out', async () => {
  a.send({ t: 'obs.create' });
  const { token } = await a.next((m) => m.t === 'obs.created');
  const listen = async (name) => {
    const c = await new Client(name).open();
    c.send({ t: 'hello', v: 1, client: 'obs', token });
    c.ready = await c.next((m) => m.t === 'ready');
    return c;
  };
  const joinLounge = (c) => c.send({ t: 'voice.join', channelId: 'lounge', muted: true });
  const refused = async (c) => {
    joinLounge(c);
    const err = await c.next((m) => m.t === 'error' && m.re === 'voice.join');
    assert.equal(err.code, 'not_in_voice');
    assert.match(err.message, /^Waiting for .+ to join Lounge\.$/);
  };
  const obs = await listen('obs');
  await refused(obs);
  assert.ok(!b.inbox.some((m) => m.t === 'session.join' && m.session.sid === obs.ready.sid), 'nobody saw it');
  // Its account joins: now it may listen.
  a.send({ t: 'voice.join', channelId: 'lounge' });
  await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === 'lounge');
  joinLounge(obs);
  await b.next((m) => m.t === 'voice' && m.sid === obs.ready.sid && m.channelId === 'lounge');
  await obs.next((m) => m.t === 'voice' && m.sid === obs.ready.sid && m.channelId === 'lounge');
  // Its account leaves: it keeps listening (everyone can see an OBS link alone in the channel)…
  const left = Date.now();
  a.send({ t: 'voice.leave' });
  await b.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === null);
  // …and an OBS page that reconnects meanwhile may come back.
  const back = await listen('obs again');
  joinLounge(back);
  await b.next((m) => m.t === 'voice' && m.sid === back.ready.sid && m.channelId === 'lounge');
  // Then the server takes them both out.
  const out = await b.next((m) => m.t === 'voice' && m.sid === obs.ready.sid && m.channelId === null, 20_000).catch(() => null);
  if (!out) skip('start the server with --var TEST_OBS_GRACE:4 to test the OBS links\' 5 minutes end to end');
  const grace = Date.now() - left;
  assert.ok(grace >= 1000, 'not at once');
  await b.next((m) => m.t === 'voice' && m.sid === back.ready.sid && m.channelId === null, 5000);
  assert.equal((await obs.next((m) => m.t === 'voice' && m.sid === obs.ready.sid)).channelId, null, 'the OBS page hears it too');
  await refused(obs);
  // The account comes back: so may the OBS link, at once.
  a.send({ t: 'voice.join', channelId: 'lounge' });
  await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === 'lounge');
  joinLounge(obs);
  await b.next((m) => m.t === 'voice' && m.sid === obs.ready.sid && m.channelId === 'lounge');
  // Coming back in time stops the countdown: leave, rejoin at once, and it's still there after the grace.
  a.send({ t: 'voice.leave' });
  await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === null);
  a.send({ t: 'voice.join', channelId: 'lounge' });
  await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === 'lounge');
  await pause(grace + 1500);
  assert.ok(!b.inbox.some((m) => m.t === 'voice' && m.sid === obs.ready.sid && m.channelId === null), 'still listening');
  a.send({ t: 'obs.revoke' });
  await a.next((m) => m.t === 'obs.revoked');
  a.send({ t: 'voice.leave' });
  await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === null);
  for (const c of [obs, back]) c.close();
});

await test('home-screen sign-in pass: works once, gives the new app its own token', async () => {
  a.send({ t: 'device.handoff' });
  const { token: pass } = await a.next((m) => m.t === 'device.handoff');
  const app = new Client('homescreen');
  await app.open();
  app.send({ t: 'hello', v: 1, client: 'web', token: pass });
  const ready = await app.next((m) => m.t === 'ready');
  assert.equal(ready.uid, a.uid, 'signed in as the same person');
  assert.ok(ready.token && ready.token !== pass, 'gets its own lasting token');
  app.close();
  const again = new Client('homescreen2');
  await again.open();
  again.send({ t: 'hello', v: 1, client: 'web', token: pass });
  assert.equal((await again.next((m) => m.t === 'error')).code, 'bad_token', 'a pass works once');
  again.close();
  const back = new Client('homescreen3');
  await back.open();
  back.send({ t: 'hello', v: 1, client: 'web', token: ready.token });
  assert.equal((await back.next((m) => m.t === 'ready')).uid, a.uid, 'and the new token keeps working');
  back.close();
});

await test('Personal space: yours alone — your other devices get it, nobody else can read, post, react or delete', async () => {
  const mine = a.ready.channels.find((c) => c.kind === 'personal');
  assert.equal(mine.id, `p_${a.uid}`);
  assert.ok(!b.ready.channels.some((c) => c.id === mine.id), "others never see your Personal space");
  // Your other device (same account).
  const other = new Client('a-laptop');
  other.token = a.token;
  await other.open();
  await other.hello();
  a.send({ t: 'send', channelId: mine.id, body: 'link for later https://example.com/x', nonce: 'p1' });
  const sent = (await a.next((m) => m.t === 'message' && m.nonce === 'p1')).message;
  assert.equal((await other.next((m) => m.t === 'message' && m.message.id === sent.id)).message.channelId, mine.id);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!b.inbox.some((m) => m.t === 'message' && m.message?.id === sent.id), 'not broadcast to anyone else');
  for (const [msg, re] of [
    [{ t: 'history', channelId: mine.id }, 'history'],
    [{ t: 'send', channelId: mine.id, body: 'sneaky' }, 'send'],
    [{ t: 'react', id: sent.id, emoji: '👀', on: true }, 'react'],
    [{ t: 'delete', id: sent.id }, 'delete'],
  ]) {
    b.send(msg);
    const err = await b.next((m) => m.t === 'error' && m.re === re);
    assert.ok(['no_channel', 'no_message'].includes(err.code), `${re} refused (${err.code})`);
  }
  other.send({ t: 'history', channelId: mine.id, limit: 5 });
  assert.ok((await other.next((m) => m.t === 'history')).messages.some((m) => m.id === sent.id), 'readable from your other device');
  other.close();
});

await test('voice channel quality is shared; bad values refused', async () => {
  a.send({ t: 'channel.bitrate', channelId: 'lounge', bitrate: 256000 });
  assert.equal((await b.next((m) => m.t === 'channel' && m.channel.id === 'lounge')).channel.bitrate, 256000);
  a.send({ t: 'channel.bitrate', channelId: 'lounge', bitrate: 123 });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'channel.bitrate')).code, 'bad_bitrate');
  a.send({ t: 'channel.bitrate', channelId: 'lounge', bitrate: null });
  assert.equal((await b.next((m) => m.t === 'channel' && m.channel.id === 'lounge')).channel.bitrate, null);
});

await test('moderation log records who did what (no message text); storage is for mods', async () => {
  a.send({ t: 'modlog' });
  const { entries } = await a.next((m) => m.t === 'modlog');
  for (const action of ['invite.create', 'invite.revoke', 'member.approve', 'link.add', 'link.remove', 'channel.bitrate']) {
    assert.ok(entries.some((e) => e.action === action), `logged ${action}`);
  }
  assert.ok(entries.every((e) => !String(e.detail ?? '').includes('react to me')), 'no message text in the log');
  const role = (c) => c.ready.users.find((u) => u.id === c.uid)?.role;
  const member = [a, b].find((c) => role(c) === 'member');
  if (member) {
    member.send({ t: 'stats' });
    assert.equal((await member.next((m) => m.t === 'error' && m.re === 'stats')).code, 'forbidden');
  }
});

await test('edit: your own messages only; everyone sees it; history keeps editedAt', async () => {
  a.send({ t: 'send', channelId: 'general', body: 'tpyo here', nonce: 'ed1' });
  const m = (await a.next((x) => x.t === 'message' && x.nonce === 'ed1')).message;
  a.send({ t: 'edit', id: m.id, body: 'typo fixed' });
  const e = await b.next((x) => x.t === 'edited' && x.id === m.id);
  assert.equal(e.body, 'typo fixed');
  assert.equal(e.channelId, 'general');
  assert.ok(e.editedAt >= m.ts);
  b.send({ t: 'edit', id: m.id, body: 'hijacked' });
  assert.equal((await b.next((x) => x.t === 'error' && x.re === 'edit')).code, 'forbidden');
  a.send({ t: 'edit', id: m.id, body: '   ' });
  assert.equal((await a.next((x) => x.t === 'error' && x.re === 'edit')).code, 'empty');
  a.send({ t: 'history', channelId: 'general', limit: 5 });
  const got = (await a.next((x) => x.t === 'history')).messages.find((x) => x.id === m.id);
  assert.equal(got.body, 'typo fixed');
  assert.ok(got.editedAt);
});

await test('an edit repeated after a reconnect (`was`): stored once, never over a newer edit, a deleted message or a note sealed meanwhile; always answered, with the id', async () => {
  const say = async (body, channelId = 'general') => {
    const nonce = rid();
    a.send({ t: 'send', channelId, body, nonce });
    return (await a.next((x) => x.t === 'message' && x.nonce === nonce)).message.id;
  };
  const edited = (id) => a.next((x) => x.t === 'edited' && x.id === id);
  const refused = (id) => a.next((x) => x.t === 'error' && x.re === 'edit' && x.id === id);
  const id = await say('meet at 7');
  // It never arrived: it goes in now.
  a.send({ t: 'edit', id, body: 'meet at 8', was: 0 });
  const first = await edited(id);
  assert.equal(first.body, 'meet at 8');
  await b.next((x) => x.t === 'edited' && x.id === id);
  // It had arrived, and only the answer was lost: the same answer again, to this device alone.
  a.send({ t: 'edit', id, body: 'meet at 8', was: 0 });
  assert.deepEqual(await edited(id), first);
  await assert.rejects(b.next((x) => x.t === 'edited' && x.id === id, 300));
  // Edited somewhere else since: the newer text stays.
  a.send({ t: 'edit', id, body: 'meet at 9' });
  const newer = await edited(id);
  a.send({ t: 'edit', id, body: 'meet at 10', was: first.editedAt });
  assert.equal((await refused(id)).code, 'edited');
  // Without `was` (every app before this, and an edit's first try) it's as it always was.
  a.send({ t: 'edit', id, body: 'meet at 11' });
  assert.ok((await edited(id)).editedAt >= newer.editedAt);
  a.send({ t: 'delete', id });
  await a.next((x) => x.t === 'deleted' && x.id === id);
  a.send({ t: 'edit', id, body: 'meet at 12', was: 0 });
  assert.equal((await refused(id)).code, 'no_message');
  // A note that was encrypted in the meantime (which isn't an edit) is never plain text again.
  const note = await say('plain note', `p_${a.uid}`);
  const sealed = `e1:${crypto.randomBytes(60).toString('base64url')}`;
  a.send({ t: 'personal.seal', notes: [{ id: note, body: sealed }] });
  assert.equal((await edited(note)).body, sealed);
  a.send({ t: 'edit', id: note, body: 'plain note, longer', was: 0 });
  assert.equal((await refused(note)).code, 'edited');
  a.send({ t: 'delete', id: note });
  await a.next((x) => x.t === 'deleted' && x.id === note);
});

// ── Custom emojis ───────────────────────────────────────────────────────
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
// Same image + unique trailing bytes = a distinct emoji (different content hash).
const png = () => Buffer.concat([PNG_1PX, Buffer.from(rid())]);
const upload = (body, name, sid = a.ready.sid, key = KEY, type = 'image/png', ut = a.ready.uploadToken) =>
  fetch(`${BASE}/api/emoji?${new URLSearchParams({ key, sid, name, ut })}`, { method: 'POST', body, headers: { 'Content-Type': type } });
const emojiName = `e_${rid()}`;
let emoji;

await test('emoji upload → stored, broadcast, served immutable', async () => {
  const img = png();
  const res = await upload(img, emojiName);
  assert.equal(res.status, 200, await res.clone().text());
  emoji = (await res.json()).emoji;
  assert.match(emoji.id, /^[a-f0-9]{32}$/);
  assert.equal(emoji.mime, 'image/png');
  assert.equal(emoji.uid, a.uid);
  const seen = await b.next((m) => m.t === 'emoji' && m.emoji.id === emoji.id);
  assert.equal(seen.emoji.name, emojiName);
  const get = await fetch(`${BASE}/emoji/${emoji.id}`);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.match(get.headers.get('cache-control'), /immutable/);
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), img);
  assert.equal((await fetch(`${BASE}/emoji/${'0'.repeat(32)}`)).status, 404);
  // HEAD: the same headers, no body (it used to be a 500).
  const head = await fetch(`${BASE}/emoji/${emoji.id}`, { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-type'), head.headers.get('content-length'), (await head.arrayBuffer()).byteLength], [200, 'image/png', String(img.length), 0]);
  assert.equal((await fetch(`${BASE}/media/${'0'.repeat(32)}`, { method: 'HEAD' })).status, 404);
  assert.equal((await fetch(`${BASE}/media/${emoji.id}`, { method: 'POST' })).status, 405);
});

await test('emoji upload rejects bad input', async () => {
  const cases = [
    [() => upload(png(), emojiName.toUpperCase()), 409, 'name_taken'],
    [() => upload(png(), 'x'), 400, 'bad_name'],
    [() => upload(png(), 'has space'), 400, 'bad_name'],
    [() => upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), `s_${rid()}`, a.ready.sid, KEY, 'image/svg+xml'), 415, 'bad_type'],
    [() => upload(Buffer.concat([PNG_1PX, Buffer.alloc(513 * 1024)]), `big_${rid()}`), 413, 'too_big'],
    [() => upload(png(), `nosid_${rid()}`, 'not-a-session'), 401, 'no_session'],
  ];
  for (const [run, status, code] of cases) {
    const res = await run();
    assert.equal(res.status, status, `${code}: ${await res.clone().text()}`);
    assert.equal((await res.json()).code, code);
  }
  if (KEY) assert.equal((await upload(png(), `k_${rid()}`, a.ready.sid, 'nope')).status, 401);
});

await test('an emoji upload without a live session stores nothing', async () => {
  const img = png();
  const id = crypto.createHash('sha256').update(img).digest('hex').slice(0, 32);
  assert.equal((await upload(img, `ghost_${rid()}`, 'not-a-session')).status, 401);
  assert.equal((await upload(img, `ghost_${rid()}`, a.ready.sid, KEY, 'image/png', 'f'.repeat(32))).status, 401, 'a real session id with the wrong upload token');
  if (ADMIN) assert.ok(!(await (await admin('/api/admin/media')).json()).some((b) => b.id === id), 'the bytes never reached the media store');
});

await test('same image twice is a duplicate; after delete it can come back renamed', async () => {
  const img = png();
  const first = await (await upload(img, `d_${rid()}`)).json();
  assert.equal(first.ok, true);
  const again = await upload(img, `d_${rid()}`);
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'duplicate');
  b.send({ t: 'emoji.delete', id: first.emoji.id });
  assert.equal((await a.next((m) => m.t === 'emoji.deleted' && m.id === first.emoji.id)).id, first.emoji.id);
  assert.equal((await fetch(`${BASE}/emoji/${first.emoji.id}`)).status, 200, 'image survives a delete (old messages)');
  const back = await (await upload(img, `back_${rid()}`)).json();
  assert.equal(back.ok, true);
  assert.equal(back.emoji.id, first.emoji.id);
});

await test('ready lists live emojis', async () => {
  const c = new Client(`Cara ${RUN}`);
  await c.open();
  const ready = await c.hello();
  assert.ok(ready.emojis.some((e) => e.id === emoji.id && e.name === emojiName));
  c.close();
});

if (ADMIN) {
  await test('admin: stats + export (incl. deleted) need the admin key', async () => {
    assert.equal((await fetch(`${BASE}/api/admin/stats`)).status, 401);
    assert.equal((await fetch(`${BASE}/api/admin/export`, { headers: { Authorization: 'Bearer nope' } })).status, 401);
    const auth = { headers: { Authorization: `Bearer ${ADMIN}` } };
    const stats = await (await fetch(`${BASE}/api/admin/stats`, auth)).json();
    assert.ok(stats.hub.messages > 0 && stats.hub.databaseBytes > 0 && stats.media.blobs > 0);
    let after = 0;
    const messages = [];
    let first;
    for (;;) {
      const page = await (await fetch(`${BASE}/api/admin/export?after=${after}`, auth)).json();
      first ??= page;
      messages.push(...page.messages);
      if (page.next === null) break;
      after = page.next;
    }
    assert.ok(first.channels.length && first.users.length && first.emojis.length);
    assert.ok(first.schema >= 3);
    assert.ok(messages.some((m) => m.id === sentId && m.deletedAt), 'deleted message is in the backup');
    // Paged: the tables that grow come on their own, and hold the very same rows.
    const get = (q) => fetch(`${BASE}/api/admin/export?${q}`, auth);
    const paged = await (await get('paged=1&after=0')).json();
    assert.ok(paged.more.includes('strokes') && paged.more.includes('reactions'));
    assert.deepEqual([...Object.keys(paged).filter((k) => k !== 'more'), ...paged.more].sort(), Object.keys(first).sort(), 'nothing is left out');
    const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
    for (const table of paged.more) {
      assert.equal(paged[table], undefined);
      const { rows, next } = await (await get(`table=${table}&after=0`)).json();
      assert.equal(next, null);
      assert.deepEqual(sorted(rows), sorted(first[table]), table);
      if (rows.length && table !== 'modLog') assert.deepEqual((await (await get(`table=${table}&after=${rows.length + 1_000_000}`)).json()).rows, []);
    }
    assert.equal((await get('table=users&after=0')).status, 400, 'only those tables');
    const media = await (await fetch(`${BASE}/api/admin/media`, auth)).json();
    assert.ok(media.some((m) => m.id === emoji.id));
  });
}

// ── Names & emoji management ────────────────────────────────────────────
await test('a newcomer cannot take an existing name (any case)', async () => {
  const imposter = new Client(BOB.toUpperCase());
  await imposter.open();
  imposter.send({ t: 'hello', v: 1, signup: { name: BOB.toUpperCase(), pin: TEST_PASSWORD } });
  const err = await imposter.next((m) => m.t === 'error');
  assert.equal(err.code, 'name_taken');
  assert.equal(err.re, 'hello');
  imposter.send({ t: 'hello', v: 1, signup: { name: `Not Bob ${RUN}`, pin: TEST_PASSWORD } });
  assert.equal((await imposter.next((m) => m.t === 'pending')).t, 'pending', 'can retry with another name (then waits to be let in)');
  imposter.close();
});

await test('renaming to a taken name is refused', async () => {
  b.send({ t: 'profile', name: `alice cooper ${RUN}` });
  assert.equal((await b.next((m) => m.t === 'error')).code, 'name_taken');
});

await test('emoji rename: broadcast, unique, old tokens still resolve', async () => {
  const renamed = `r_${rid()}`;
  a.send({ t: 'emoji.rename', id: emoji.id, name: renamed });
  const ev = await b.next((m) => m.t === 'emoji' && m.emoji.id === emoji.id);
  assert.equal(ev.emoji.name, renamed);
  const other = await (await upload(png(), `o_${rid()}`)).json();
  a.send({ t: 'emoji.rename', id: other.emoji.id, name: renamed.toUpperCase() });
  assert.equal((await a.next((m) => m.t === 'error')).code, 'name_taken');
  a.send({ t: 'emoji.rename', id: emoji.id, name: 'no spaces allowed' });
  assert.equal((await a.next((m) => m.t === 'error')).code, 'bad_name');
});

if (ADMIN) {
  await test('admin emoji upload needs the admin key, not a session', async () => {
    const post = (auth) => fetch(`${BASE}/api/admin/emoji?name=adm_${rid()}`, { method: 'POST', body: png(), headers: auth ? { Authorization: `Bearer ${ADMIN}` } : {} });
    assert.equal((await post(false)).status, 401);
    const res = await post(true);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).emoji.uid, 'admin');
  });
}

// ── Accounts: name + password (old PINs still sign in), device tokens ───
const PASSWORD = 'hidden-otter-2741';
const raw = async () => new Client(`raw-${rid()}`).open();
const helloWith = (c, extra) => c.send({ t: 'hello', v: 1, client: 'test', ...extra });
const reply = (c) => c.next((m) => m.t === 'ready' || m.t === 'pending' || (m.t === 'error' && m.re === 'hello'));
let acct; // { name, uid, token }

await test('sign up with name + password → waiting room with a device token; let in → ready', async () => {
  const name = `Pinny ${RUN}`;
  const c = await raw();
  helloWith(c, { signup: { name, pin: PASSWORD, color: '#00ff00' } });
  const pending = await reply(c);
  assert.equal(pending.t, 'pending');
  assert.match(pending.token, /^[A-Za-z0-9_-]{40,}$/);
  const req = await a.next((m) => m.t === 'join.request' && m.user.name === name);
  a.send({ t: 'member.approve', uid: req.user.id });
  const ready = await c.next((m) => m.t === 'ready');
  assert.equal(ready.needsPin, false);
  assert.deepEqual([ready.secretKind, ready.weakPin, ready.weakReason], ['password', undefined, undefined], 'a good password: nothing to ask');
  acct = { name, uid: req.user.id, token: pending.token };
  c.close();
});

await test('sign in on a new device with name + password (any case) → same account, new token', async () => {
  const c = await raw();
  helloWith(c, { login: { name: acct.name.toUpperCase(), pin: PASSWORD } });
  const ready = await reply(c);
  assert.equal(ready.t, 'ready', JSON.stringify(ready));
  assert.equal(ready.uid, acct.uid);
  assert.ok(ready.token && ready.token !== acct.token, 'a fresh token for this device');
  c.close();
});

await test('a saved device token reconnects without the password', async () => {
  const c = await raw();
  helloWith(c, { token: acct.token });
  const ready = await reply(c);
  assert.equal(ready.uid, acct.uid);
  assert.equal(ready.token, undefined, 'no new token needed');
  c.close();
});

await test('wrong passwords are refused, then the name locks', async () => {
  for (let i = 0; i < 5; i++) {
    const c = await raw();
    helloWith(c, { login: { name: acct.name, pin: i % 2 ? '000000' : 'not-my-password' } });
    const err = await reply(c);
    assert.deepEqual([err.code, err.message], ['bad_login', 'Wrong name or password.']);
    c.close();
  }
  const c = await raw();
  helloWith(c, { login: { name: acct.name, pin: PASSWORD } });
  const locked = await reply(c);
  assert.equal(locked.code, 'locked', 'even the right password waits out the lock');
  assert.match(locked.message, /^Too many wrong tries\./);
  c.close();
});

await test('signing up with a taken name points you to signing in', async () => {
  const c = await raw();
  helloWith(c, { signup: { name: acct.name, pin: 'a-fine-new-password' } });
  const err = await reply(c);
  assert.equal(err.code, 'name_taken');
  assert.match(err.message, /I have an account/);
  c.close();
});

await test('passwords change only with the current one; a bare uid never signs anyone in; sign-out kills the token', async () => {
  const c = await new Client(`Pinned ${RUN}`).open();
  const ready = await c.hello();
  assert.equal(ready.needsPin, false);
  c.send({ t: 'account.pin', pin: 'banjo-tundra-cove-19' });
  const wrong = await c.next((m) => m.t === 'error');
  assert.deepEqual([wrong.code, wrong.message], ['bad_login', 'Your current password is wrong.'], 'changing needs the current password');
  c.send({ t: 'account.pin', pin: 'banjo-tundra-cove-19', current: TEST_PASSWORD });
  const done = await c.next((m) => m.t === 'account');
  assert.deepEqual([done.hasPin, done.kind, done.token], [true, 'password', undefined], 'device already has a token');
  const imposter = await raw();
  helloWith(imposter, { uid: c.uid, name: c.name, color: '#000000' });
  assert.equal((await reply(imposter)).code, 'pin_required', 'knowing the uid is not enough');
  const stranger = await raw();
  helloWith(stranger, { uid: `nobody-${rid()}`, name: `Nobody ${RUN}`, color: '#000000' });
  assert.equal((await reply(stranger)).code, 'pin_required', 'the uid-only sign-in is gone');
  const back = await raw();
  helloWith(back, { token: c.token });
  assert.equal((await reply(back)).uid, c.uid);
  back.send({ t: 'account.signout' });
  await new Promise((r) => setTimeout(r, 200));
  const after = await raw();
  helloWith(after, { token: c.token });
  assert.equal((await reply(after)).code, 'bad_token', 'signed-out token is dead');
  c.close();
});

if (ADMIN) {
  await test('owner resets a password: a temporary one (three words, two digits) that asks to be replaced; the admin API too', async () => {
    const TEMP = /^[a-z]+-[a-z]+-[a-z]+-\d{2}$/;
    a.send({ t: 'owner.claim', key: ADMIN });
    await a.next((m) => m.t === 'user' && m.user.id === a.uid && m.user.role === 'owner');
    a.send({ t: 'member.resetPin', uid: acct.uid });
    const reset = await a.next((m) => m.t === 'pin.reset');
    assert.equal(reset.uid, acct.uid);
    assert.match(reset.pin, TEMP);
    const c = await raw();
    helloWith(c, { login: { name: acct.name, pin: reset.pin } });
    const ready = await reply(c);
    assert.equal(ready.uid, acct.uid, 'the temporary password works (and clears the lock)');
    assert.deepEqual([ready.secretKind, ready.weakPin, ready.weakReason], ['password', true, 'temporary'], 'and asks for a password of their own');
    c.close();
    // Every device asks until they choose one (a token reconnect too); then nothing more to ask.
    const again = await raw();
    helloWith(again, { token: ready.token });
    const stillTemp = await reply(again);
    assert.deepEqual([stillTemp.weakPin, stillTemp.weakReason], [true, 'temporary']);
    again.send({ t: 'account.pin', pin: PASSWORD, current: reset.pin });
    await again.next((m) => m.t === 'account');
    again.close();
    const after = await raw();
    helloWith(after, { token: ready.token });
    const own = await reply(after);
    assert.deepEqual([own.weakPin, own.weakReason], [undefined, undefined], 'their own password: nothing more to ask');
    after.close();
    const viaApi = await (await admin(`/api/admin/reset-pin?uid=${acct.uid}`, { method: 'POST' })).json();
    assert.equal(viaApi.ok, true);
    assert.match(viaApi.pin, TEMP);
    const log = await (async () => {
      a.send({ t: 'modlog' });
      return (await a.next((m) => m.t === 'modlog')).entries;
    })();
    assert.ok(log.some((e) => e.action === 'member.resetPin' && e.target === acct.uid && e.actor === a.uid), 'in the mod log');
    // Members can't reset anyone.
    b.send({ t: 'member.resetPin', uid: acct.uid });
    assert.equal((await b.next((m) => m.t === 'error' && m.re === 'member.resetPin')).code, 'forbidden');
    // Back to the password the later tests know.
    const back = await raw();
    helloWith(back, { login: { name: acct.name, pin: viaApi.pin } });
    await reply(back);
    back.send({ t: 'account.pin', pin: PASSWORD, current: viaApi.pin });
    await back.next((m) => m.t === 'account');
    back.close();
  });

  await test('an old PIN account: still signs in (asked once to choose a password), sets one, then the PIN stops working', async () => {
    const c = await new Client(`Oldtimer ${RUN}`).open();
    await c.hello();
    await makePinAccount(c.uid);
    const signIn = async (pin) => {
      const d = await raw();
      helloWith(d, { login: { name: c.name, pin } });
      const r = await reply(d);
      d.close();
      return r;
    };
    const old = await signIn(TEST_PIN);
    assert.equal(old.t, 'ready', JSON.stringify(old));
    assert.deepEqual([old.secretKind, old.weakPin, old.weakReason], ['pin', true, 'pin'], 'on a PIN: asked to choose a password');
    // Reconnecting with the device token says the same.
    const back = await raw();
    helloWith(back, { token: old.token });
    const r = await reply(back);
    assert.deepEqual([r.secretKind, r.weakPin, r.weakReason], ['pin', true, 'pin']);
    // A new PIN can't be set; a guessable password neither; a good one, with the PIN as the current one.
    back.send({ t: 'account.pin', pin: '246802', current: TEST_PIN });
    assert.equal((await back.next((m) => m.t === 'error' && m.re === 'account.pin')).code, 'bad_pin');
    back.send({ t: 'account.pin', pin: 'banjo-tundra-cove-19', current: '000000' });
    assert.equal((await back.next((m) => m.t === 'error' && m.re === 'account.pin')).message, 'Your current password or PIN is wrong.');
    back.send({ t: 'account.pin', pin: 'banjo-tundra-cove-19', current: TEST_PIN });
    assert.equal((await back.next((m) => m.t === 'account')).kind, 'password');
    back.close();
    assert.equal((await signIn(TEST_PIN)).code, 'bad_login', 'the PIN no longer works');
    const now = await signIn('banjo-tundra-cove-19');
    assert.deepEqual([now.t, now.secretKind, now.weakPin, now.weakReason], ['ready', 'password', undefined, undefined]);
    c.close();
  });
}

// ── Waiting room & moderation ───────────────────────────────────────────
/** Sign up without being let in yet; fills in uid + token from the waiting-room reply. */
const signUp = async (c) => {
  c.send({ t: 'hello', v: 1, signup: { name: c.name, pin: TEST_PASSWORD, color: '#123456' }, client: 'test' });
  const pending = await c.next((m) => m.t === 'pending' || m.t === 'ready');
  Object.assign(c, { uid: pending.uid, token: pending.token });
  return pending;
};

await test('waiting room: a newcomer waits and can do nothing; only the owner and mods see them and let them in', async () => {
  const n = await new Client(`New ${RUN}`).open();
  const pending = await signUp(n);
  assert.deepEqual([pending.t, pending.message], ['pending', 'Waiting for the owner or a mod to let you in.']);
  const req = await a.next((m) => m.t === 'join.request' && m.user.id === n.uid);
  assert.equal(req.user.role, 'pending');
  n.send({ t: 'send', channelId: 'general', body: 'spam' });
  const err = await n.next((m) => m.t === 'error');
  assert.deepEqual([err.code, err.message], ['pending', 'Waiting for the owner or a mod to let you in.']);
  // Bob is a member: no request, nothing in ready.pending, and he can't answer one.
  await assert.rejects(b.next((m) => m.t === 'join.request' && m.user.id === n.uid, 400), 'members never hear about it');
  const bob = new Client(BOB);
  bob.token = b.token;
  await bob.open();
  assert.deepEqual((await bob.hello()).pending, [], 'members get an empty ready.pending');
  bob.close();
  for (const t of ['member.approve', 'member.deny']) {
    b.send({ t, uid: n.uid });
    const no = await b.next((m) => m.t === 'error' && m.re === t);
    assert.deepEqual([no.code, no.message], ['forbidden', 'Only the owner and mods can let people in.']);
  }
  a.send({ t: 'member.approve', uid: n.uid });
  const ready = await n.next((m) => m.t === 'ready');
  assert.ok(ready.channels.length > 0);
  const resolved = await a.next((m) => m.t === 'join.resolved' && m.uid === n.uid);
  assert.deepEqual([resolved.approved, resolved.by], [true, a.uid]);
  const seen = await b.next((m) => m.t === 'join.resolved' && m.uid === n.uid);
  assert.deepEqual(seen.user, { id: n.uid, name: n.name, color: '#123456' }, 'members meet them here (no invite: no invitedBy)');
  n.close();
});

await test('a new mod sees who is already waiting, and lets them in; the mod log says who', async () => {
  const w = await new Client(`Waiting ${RUN}`).open();
  await signUp(w);
  await a.next((m) => m.t === 'join.request' && m.user.id === w.uid);
  a.send({ t: 'member.role', uid: b.uid, role: 'mod' });
  assert.equal((await b.next((m) => m.t === 'join.request' && m.user.id === w.uid)).user.name, w.name, 'as if they had just knocked');
  b.send({ t: 'member.approve', uid: w.uid });
  await w.next((m) => m.t === 'ready');
  a.send({ t: 'modlog' });
  const { entries } = await a.next((m) => m.t === 'modlog');
  assert.ok(entries.some((e) => e.action === 'member.approve' && e.actor === b.uid && e.target === w.uid));
  a.send({ t: 'member.role', uid: b.uid, role: 'member' });
  await b.next((m) => m.t === 'user' && m.user.id === b.uid && m.user.role === 'member');
  w.close();
});

await test('turning someone away keeps them out for good', async () => {
  const x = await new Client(`Stranger ${RUN}`).open();
  await signUp(x);
  await a.next((m) => m.t === 'join.request' && m.user.id === x.uid);
  a.send({ t: 'member.deny', uid: x.uid });
  assert.equal((await x.next((m) => m.t === 'error')).code, 'denied');
  assert.equal((await a.next((m) => m.t === 'join.resolved' && m.uid === x.uid)).user, undefined, 'nobody joined');
  const again = new Client(`Stranger ${RUN}`);
  again.token = x.token;
  await again.open();
  again.send({ t: 'hello', v: 1, token: x.token });
  assert.equal((await again.next((m) => m.t === 'error')).code, 'banned');
});

if (ADMIN) {
  await test('owner claim needs the admin key', async () => {
    b.send({ t: 'owner.claim', key: 'wrong' });
    assert.equal((await b.next((m) => m.t === 'error')).code, 'bad_key');
    a.send({ t: 'owner.claim', key: ADMIN });
    assert.equal((await b.next((m) => m.t === 'user' && m.user.id === a.uid && m.user.role === 'owner')).user.role, 'owner');
  });

  await test('owner makes mods; mods delete anything and ban; nobody bans the owner', async () => {
    a.send({ t: 'member.role', uid: b.uid, role: 'mod' });
    await b.next((m) => m.t === 'user' && m.user.id === b.uid && m.user.role === 'mod');
    const t = await new Client(`Troll ${RUN}`).open();
    await t.hello();
    t.send({ t: 'send', channelId: 'general', body: 'something awful', nonce: 'troll' });
    const bad = (await t.next((m) => m.t === 'message' && m.nonce === 'troll')).message;
    b.send({ t: 'delete', id: bad.id });
    assert.equal((await a.next((m) => m.t === 'deleted' && m.id === bad.id)).id, bad.id);
    b.send({ t: 'member.ban', uid: t.uid });
    assert.equal((await t.next((m) => m.t === 'error')).code, 'banned');
    assert.equal((await a.next((m) => m.t === 'user' && m.user.id === t.uid && m.user.role === 'banned')).user.role, 'banned');
    b.send({ t: 'member.ban', uid: a.uid });
    assert.equal((await b.next((m) => m.t === 'error')).code, 'forbidden');
    a.send({ t: 'member.role', uid: b.uid, role: 'member' });
    await b.next((m) => m.t === 'user' && m.user.id === b.uid && m.user.role === 'member');
  });

  await test('banned through the admin API: told why, and out of voice for everyone at once', async () => {
    const t = await new Client(`Banned ${RUN}`).open();
    await t.hello();
    t.send({ t: 'voice.join', channelId: 'gaming' });
    await b.next((m) => m.t === 'voice' && m.sid === t.ready.sid && m.channelId === 'gaming');
    const closed = new Promise((r) => t.ws.addEventListener('close', (e) => r(e.code), { once: true }));
    await admin(`/api/admin/role?uid=${t.uid}&role=banned`, { method: 'POST' });
    assert.equal((await t.next((m) => m.t === 'error')).code, 'banned', 'told why');
    assert.equal(await closed, 4003);
    const left = await b.next((m) => m.t === 'voice' && m.sid === t.ready.sid && m.channelId === null);
    assert.equal('lost' in left, false, 'gone, not lost: nobody keeps the call for them');
    await b.next((m) => m.t === 'session.leave' && m.sid === t.ready.sid);
  });

  await test('a burst of messages gets slowed down', async () => {
    const s = await new Client(`Spammer ${RUN}`).open();
    await s.hello();
    for (let i = 0; i < 16; i++) s.send({ t: 'send', channelId: 'general', body: `spam ${i}` });
    await new Promise((r) => setTimeout(r, 600));
    const slowed = s.inbox.filter((m) => m.t === 'error' && m.code === 'slow_down').length;
    const sent = s.inbox.filter((m) => m.t === 'message' && m.message.uid === s.uid).length;
    assert.ok(slowed >= 4 && sent <= 12, `slowed ${slowed}, sent ${sent}`);
    s.close();
  });
}

await test('board view presence + cursors go only to people on the board', async () => {
  a.send({ t: 'view', view: 'board' });
  assert.equal((await b.next((m) => m.t === 'view' && m.sid === a.ready.sid)).view, 'board');
  b.send({ t: 'cursor', view: 'board', a: { k: 'card', id: 'g0_0', x: 0.5, y: 0.25 } });
  const c1 = await a.next((m) => m.t === 'cursor');
  assert.deepEqual([c1.sid, c1.a], [b.ready.sid, { k: 'card', id: 'g0_0', x: 0.5, y: 0.25 }]);
  a.send({ t: 'cursor', view: 'board', a: { k: 'lane', id: 'l0', x: 0.1, y: 0.1 } });
  await assert.rejects(b.next((m) => m.t === 'cursor', 400), 'b is not on the board, so no cursors');
  b.send({ t: 'view', view: 'board' });
  await a.next((m) => m.t === 'view' && m.sid === b.ready.sid);
  a.send({ t: 'cursor', view: 'board', a: { k: 'lane', id: 'l0', x: 9, y: -9, extra: 'dropped' } });
  assert.deepEqual((await b.next((m) => m.t === 'cursor')).a, { k: 'lane', id: 'l0', x: 1.5, y: -0.5 });
  a.send({ t: 'cursor', view: 'board', a: { k: 'card', id: '<img onerror=x>', x: 0, y: 0 } });
  assert.equal((await b.next((m) => m.t === 'cursor')).a, null, 'bad ids are dropped');
  a.send({ t: 'view', view: 'not-a-view' });
  assert.equal((await b.next((m) => m.t === 'view' && m.sid === a.ready.sid)).view, null);
  b.send({ t: 'view', view: null });
});

await test('Minecraft status + config', async () => {
  // test/wrangler.test.jsonc: MINECRAFT_SERVER is a port nobody answers on, and there's a board.
  const cfg = await (await fetch(`${BASE}/api/config?key=${encodeURIComponent(KEY)}`)).json();
  assert.equal(cfg.minecraft.address, '127.0.0.1:9');
  assert.ok(cfg.links.some((l) => l.view === 'board'), 'the board link');
  const mc = await (await fetch(`${BASE}/api/minecraft?key=${encodeURIComponent(KEY)}`)).json();
  assert.equal(mc.address, '127.0.0.1:9');
  assert.equal(mc.online, false);
  if (KEY) assert.equal((await fetch(`${BASE}/api/minecraft?key=nope`)).status, 401);
});

await test('the board is served through Yap; only the paths in BOARD_PATHS reach it', async () => {
  assert.match(await (await fetch(`${BASE}/board`)).text(), /<title>Test board<\/title>/);
  const board = await (await fetch(`${BASE}/api/board`)).json();
  assert.ok(Array.isArray(board.board.lanes));
  const other = await fetch(`${BASE}/api/tidy`, { method: 'POST', body: '{}' });
  assert.notEqual(other.status, 200);
});

// ── Pings, pushes, avatars, drawing, space ──────────────────────────────
/** A fake service on a fixed port; a busy port ends the run with a clear message. */
const fakeService = (name, port, host, handler) => {
  const server = http.createServer(handler);
  server.on('error', (err) => {
    console.error(`The fake ${name} can't listen on port ${port} (${err.code ?? err.message}). Pick another with ${name === 'ntfy' ? 'YAP_TEST_NTFY_PORT (and the server\'s NTFY_SERVER)' : 'YAP_TEST_PUSH_PORT'}, or use npm run test:all.`);
    process.exit(1);
  });
  return server.listen(port, host);
};
// The server's NTFY_SERVER must point here: --var NTFY_SERVER:http://127.0.0.1:<this port>.
const NTFY_PORT = Number(process.env.YAP_TEST_NTFY_PORT ?? 8790);
const pushes = [];
const ntfy = fakeService('ntfy', NTFY_PORT, undefined, (req, res) => {
  let body = '';
  req.on('data', (c) => (body += c)).on('end', () => {
    try { pushes.push(JSON.parse(body)); } catch {}
    res.end('{}');
  });
});
const pushFor = (topic, pred = () => true, ms = 3000) => new Promise((resolve, reject) => {
  const started = Date.now();
  const tick = () => {
    const hit = pushes.find((p) => p.topic === topic && pred(p));
    if (hit) return resolve(hit);
    if (Date.now() - started > ms) return reject(new Error(`no push for ${topic} (got ${pushes.length})`));
    setTimeout(tick, 50);
  };
  tick();
});

let bTopic;
await test('phone pushes: pick a mode → private ntfy topic (kept when turned off); /api/config says which ntfy', async () => {
  const config = await (await fetch(`${BASE}/api/config`, { headers: { 'X-Yap-Key': KEY } })).json();
  assert.equal(config.ntfy.server, `http://127.0.0.1:${NTFY_PORT}`, 'the server’s NTFY_SERVER, so people subscribe where pushes go');
  b.send({ t: 'notify.settings', mode: 'pings' });
  const n = await b.next((m) => m.t === 'notify');
  assert.match(n.topic, /^yap-[a-z0-9]{24}$/);
  b.send({ t: 'notify.settings', mode: 'off' });
  assert.equal((await b.next((m) => m.t === 'notify')).topic, n.topic);
  b.send({ t: 'notify.settings', mode: 'pings' });
  bTopic = (await b.next((m) => m.t === 'notify')).topic;
});

await test('📣 ping: everyone hears it, pushes go out, and it is rate limited', async () => {
  a.send({ t: 'ping', text: 'game night!' });
  const heard = await b.next((m) => m.t === 'ping');
  assert.deepEqual([heard.from, heard.text], [a.uid, 'game night!']);
  const push = await pushFor(bTopic, (p) => /pinged everyone/.test(p.title));
  assert.equal(push.message, 'game night!');
  assert.equal(new URL(push.click).hash, '', 'a ping opens Yap itself, not a message');
  // One a minute per person: the next one right away is turned away.
  a.send({ t: 'ping' });
  const err = await a.next((m) => m.t === 'error');
  assert.deepEqual([err.code, err.message, err.re], ['slow_down', 'You can ping again in a minute.', 'ping']);
});

await test('@mention pushes to the person mentioned; tapping it opens that message', async () => {
  a.send({ t: 'send', channelId: 'general', body: `hey @${BOB} check this`, nonce: 'mention' });
  const sent = (await a.next((m) => m.t === 'message' && m.nonce === 'mention')).message;
  const push = await pushFor(bTopic, (p) => /mentioned you/.test(p.title));
  assert.match(push.message, /check this/);
  const click = new URL(push.click);
  assert.equal(click.hash, `#channel=general&message=${sent.id}`, 'the click link opens the message');
  assert.ok(!push.click.includes(KEY), 'never the invite key');
});

await test('@mentions push to exactly who is named: "@Sam Lee" is never also "@Sam"; code mentions nobody', async () => {
  const sam = await new Client(`Sam${RUN}`).open();
  const lee = await new Client(`Sam${RUN} Lee`).open();
  const topics = [];
  for (const c of [sam, lee]) {
    await c.hello();
    c.send({ t: 'notify.settings', mode: 'pings' });
    topics.push((await c.next((m) => m.t === 'notify')).topic);
  }
  const [samTopic, leeTopic] = topics;
  const mark = pushes.length;
  a.send({ t: 'send', channelId: 'general', body: `hey @Sam${RUN} Lee! (and \`@Sam${RUN}\` in code)`, nonce: 'mention2' });
  await a.next((m) => m.t === 'message' && m.nonce === 'mention2');
  await pushFor(leeTopic, (p) => /mentioned you/.test(p.title));
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(!pushes.slice(mark).some((p) => p.topic === samTopic), 'Sam was not mentioned');
  sam.close();
  lee.close();
});

await test('"every message" pushes: none while you have Yap open; they come once you close it, also with your OBS link still connected', async () => {
  const eve = await new Client(`Eve${RUN}`).open();
  await eve.hello();
  eve.send({ t: 'notify.settings', mode: 'all' });
  const { topic } = await eve.next((m) => m.t === 'notify');
  eve.send({ t: 'obs.create' });
  const { token } = await eve.next((m) => m.t === 'obs.created');
  const obs = await new Client('obs-all').open();
  obs.send({ t: 'hello', v: 1, client: 'web', token });
  await obs.next((m) => m.t === 'ready');
  const mark = pushes.length;
  a.send({ t: 'send', channelId: 'general', body: 'anyone around?', nonce: 'all1' });
  await a.next((m) => m.t === 'message' && m.nonce === 'all1');
  await pause(500);
  assert.ok(!pushes.slice(mark).some((p) => p.topic === topic), 'no push while Yap is open');
  const closed = closeOf(eve);
  eve.close();
  await closed;
  await pause(200);
  a.send({ t: 'send', channelId: 'general', body: 'gone already?', nonce: 'all2' });
  await a.next((m) => m.t === 'message' && m.nonce === 'all2');
  const push = await pushFor(topic, (p) => p.message === 'gone already?');
  assert.match(push.title, / in general$/);
  obs.close();
});

// A fake Web Push service: records what the Worker POSTs to subscriptions.
const PUSH_PORT = Number(process.env.YAP_TEST_PUSH_PORT ?? 8791);
const webPushes = [];
const pushServer = fakeService('Web Push service', PUSH_PORT, '127.0.0.1', (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    webPushes.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(201).end();
  });
});
const b64u = (buf) => Buffer.from(buf).toString('base64url');
/** What a browser does with a Web Push body (RFC 8291). */
function openWebPush(body, ua, auth) {
  const salt = body.subarray(0, 16);
  const asPublic = body.subarray(21, 21 + body[20]);
  const ct = body.subarray(21 + body[20]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ua.computeSecret(asPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.length - 1).toString());
}

await test('browser pushes: subscribe, an @mention arrives encrypted + VAPID-signed, unsubscribe stops it', async () => {
  const config = await (await fetch(`${BASE}/api/config`, { headers: { 'X-Yap-Key': KEY } })).json();
  if (!config.push) throw new Error('start the dev server with --var VAPID_PRIVATE_JWK:<jwk>');
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const endpoint = `http://127.0.0.1:${PUSH_PORT}/push/${rid()}`;
  b.send({ t: 'push.subscribe', endpoint: 'javascript:alert(1)', keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } });
  assert.equal((await b.next((m) => m.t === 'error' && m.re === 'push.subscribe')).code, 'bad_subscription');
  b.send({ t: 'push.subscribe', endpoint, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) }, on: true });
  assert.notEqual((await b.next((m) => m.t === 'notify')).mode, 'off', 'subscribing turns pushes on');
  a.send({ t: 'send', channelId: 'general', body: `@${BOB} browser push?`, nonce: 'wp' });
  const sent = (await a.next((m) => m.t === 'message' && m.nonce === 'wp')).message;
  let got;
  for (let i = 0; i < 40 && !got; i++) {
    got = webPushes.find((p) => endpoint.endsWith(p.path));
    if (!got) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(got, 'the Worker POSTed to the subscription');
  assert.equal(got.headers['content-encoding'], 'aes128gcm');
  assert.match(got.headers.authorization, new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${config.push.publicKey}$`));
  // The VAPID JWT verifies with the server's public key (ES256), for this push service, not expired.
  const [, jwt] = got.headers.authorization.match(/^vapid t=([^,]+),/);
  const [h, c, sig] = jwt.split('.');
  const raw = Buffer.from(config.push.publicKey, 'base64url');
  const vapidKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: vapidKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), 'VAPID signature');
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.aud, `http://127.0.0.1:${PUSH_PORT}`);
  assert.ok(claims.exp * 1000 > Date.now() && claims.exp * 1000 < Date.now() + 24 * 3600 * 1000, 'exp within 24 h (push services require it)');
  const msg = openWebPush(got.body, ua, auth);
  assert.match(msg.title, /mentioned you/);
  assert.match(msg.body, /browser push\?/);
  assert.deepEqual([msg.channelId, msg.messageId], ['general', sent.id], 'the message it opens');
  // A mention in a very long message still arrives: a push is one record of at most 4096 bytes, so the text is cut.
  a.send({ t: 'send', channelId: 'general', body: `@${BOB} ${'long story 📜 '.repeat(2000)}`, nonce: 'wp-long' });
  await a.next((m) => m.t === 'message' && m.nonce === 'wp-long');
  let long;
  for (let i = 0; i < 40 && !long; i++) {
    long = webPushes.filter((p) => endpoint.endsWith(p.path))[1];
    if (!long) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(long, 'a push for the long message');
  assert.ok(long.body.length <= 4096, `fits one Web Push record (${long.body.length} bytes)`);
  const longMsg = openWebPush(long.body, ua, auth);
  assert.ok(longMsg.body.startsWith(`@${BOB} long story 📜 long story`), longMsg.body.slice(0, 60));
  assert.match(longMsg.body, /…$/);
  assert.ok(longMsg.body.length <= 401);
  b.send({ t: 'push.unsubscribe', endpoint });
  await new Promise((r) => setTimeout(r, 200));
  const before = webPushes.length;
  a.send({ t: 'send', channelId: 'general', body: `@${BOB} still there?`, nonce: 'wp2' });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(webPushes.filter((p) => endpoint.endsWith(p.path)).length, 2, 'no more after unsubscribing');
  assert.ok(webPushes.length >= before);
});

await test('pushes turned off stay off, though the browser sends its subscription again on every connect', async () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const subscribe = { t: 'push.subscribe', endpoint: `http://127.0.0.1:${PUSH_PORT}/push/${rid()}`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } };
  b.send({ t: 'notify.settings', mode: 'off' });
  assert.equal((await b.next((m) => m.t === 'notify')).mode, 'off');
  b.send(subscribe);
  assert.equal((await b.next((m) => m.t === 'notify')).mode, 'off', 'a browser that only says it has a subscription turns nothing on');
  b.send({ ...subscribe, on: true }); // the switch in Settings
  assert.equal((await b.next((m) => m.t === 'notify')).mode, 'pings', 'turning on browser pushes turns pushes on');
  b.send({ t: 'notify.settings', mode: 'off' });
  assert.equal((await b.next((m) => m.t === 'notify')).mode, 'off');
  b.send(subscribe); // what the page does after every reconnect
  assert.equal((await b.next((m) => m.t === 'notify')).mode, 'off', 'still off');
  b.send({ t: 'push.unsubscribe', endpoint: subscribe.endpoint });
  b.send({ t: 'notify.settings', mode: 'pings' }); // back as the later tests expect
  assert.equal((await b.next((m) => m.t === 'notify')).topic, bTopic);
});

await test('the push mode changed on one device shows on your others that are open, and nobody else hears of it', async () => {
  const other = new Client('b-laptop');
  other.token = b.token;
  await other.open();
  await other.hello();
  assert.equal(other.ready.notify.mode, 'pings');
  const heard = async (mode) => {
    for (const device of [b, other]) assert.deepEqual(await device.next((m) => m.t === 'notify'), { t: 'notify', mode, topic: bTopic, quiet: null }, `${device.name}: ${mode}`);
  };
  b.send({ t: 'notify.settings', mode: 'all' });
  await heard('all');
  other.send({ t: 'notify.settings', mode: 'off' });
  await heard('off');
  // Switching browser pushes on turns pushes on: the others hear that too. Sent again on a reconnect, it changes nothing for them.
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const subscribe = { t: 'push.subscribe', endpoint: `http://127.0.0.1:${PUSH_PORT}/push/${rid()}`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } };
  other.send({ ...subscribe, on: true });
  await heard('pings');
  other.send(subscribe);
  assert.equal((await other.next((m) => m.t === 'notify')).mode, 'pings');
  other.send({ t: 'push.unsubscribe', endpoint: subscribe.endpoint });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(![a, b, other].some((c) => c.inbox.some((m) => m.t === 'notify')), 'nothing more, to anyone');
  other.ws.close();
});

await test("signing a device out ends its browser's pushes and closes its other tabs: Sign out, someone else's hand on it, a new password", async () => {
  const name = `Pushed ${RUN}`;
  const first = await new Client(name).open();
  await first.hello();
  let password = TEST_PASSWORD;
  /** A browser signed in with name + password, with pushes on and Yap open in two tabs. */
  const browser = async () => {
    const tab = await new Client(name).open();
    tab.send({ t: 'hello', v: 1, login: { name, pin: password }, client: 'web' });
    const { token } = await tab.next((m) => m.t === 'ready');
    const tab2 = await new Client(name).open();
    tab2.send({ t: 'hello', v: 1, token, client: 'web' });
    await tab2.next((m) => m.t === 'ready');
    const ua = crypto.createECDH('prime256v1');
    ua.generateKeys();
    const endpoint = `http://127.0.0.1:${PUSH_PORT}/push/${rid()}`;
    tab.send({ t: 'push.subscribe', endpoint, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) }, on: true });
    await tab.next((m) => m.t === 'notify');
    const codes = [0, 0]; // what each tab was closed with
    [tab, tab2].forEach((c, i) => c.ws.addEventListener('close', (e) => { codes[i] = e.code; }, { once: true }));
    const closed = async () => {
      for (let i = 0; i < 20 && codes.includes(0); i++) await new Promise((r) => setTimeout(r, 100));
      return codes;
    };
    return { tab, token, closed, pushes: () => webPushes.filter((p) => endpoint.endsWith(p.path)).length };
  };
  let n = 0;
  /** Mention them: how many pushes each of these browsers got for it. (Signing in alerts the others too: those don't count.) */
  const mention = async (...browsers) => {
    await new Promise((r) => setTimeout(r, 500));
    const before = browsers.map((x) => x.pushes());
    a.send({ t: 'send', channelId: 'general', body: `@${name} hello ${++n}`, nonce: `po${n}` });
    await a.next((m) => m.t === 'message' && m.nonce === `po${n}`);
    await new Promise((r) => setTimeout(r, 900));
    return browsers.map((x, i) => x.pushes() - before[i]);
  };
  const kept = await browser(); // stays signed in until the new password
  const signedOut = await browser();
  const revoked = await browser();
  assert.deepEqual(await mention(kept, signedOut, revoked), [1, 1, 1], 'all three browsers get the first one');
  signedOut.tab.send({ t: 'account.signout' });
  assert.deepEqual(await signedOut.closed(), [4001, 4001], 'Sign out closes both of its tabs');
  first.send({ t: 'account.devices' });
  const { devices } = await first.next((m) => m.t === 'devices');
  const id = crypto.createHash('sha256').update(revoked.token).digest('hex').slice(0, 16);
  assert.ok(devices.some((d) => d.id === id));
  first.send({ t: 'account.revoke', id });
  assert.deepEqual(await revoked.closed(), [4001, 4001], 'signed out from another device');
  assert.deepEqual(await mention(kept, signedOut, revoked), [1, 0, 0], 'only the browser still signed in gets the next one');
  password = 'marble-canyon-otter-64';
  first.send({ t: 'account.pin', pin: password, current: TEST_PASSWORD });
  await first.next((m) => m.t === 'account');
  assert.deepEqual(await kept.closed(), [4001, 4001]);
  assert.deepEqual(await mention(kept), [0], 'a new password ends the rest');
  first.close();
});

await test('pushes turned off stay off after that browser is signed out from elsewhere and signs in again', async () => {
  const name = `Quiet ${RUN}`;
  const first = await new Client(name).open();
  await first.hello();
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const subscribe = { t: 'push.subscribe', endpoint: `http://127.0.0.1:${PUSH_PORT}/push/${rid()}`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } };
  /** What your push mode is after sending this. */
  const mode = async (who, message) => {
    who.send(message);
    return (await who.next((m) => m.t === 'notify')).mode;
  };
  const browser = async (pin) => {
    const tab = await new Client(name).open();
    tab.send({ t: 'hello', v: 1, login: { name, pin }, client: 'web' });
    await tab.next((m) => m.t === 'ready');
    return tab;
  };
  const before = await browser(TEST_PASSWORD);
  assert.equal(await mode(before, { ...subscribe, on: true }), 'pings');
  assert.equal(await mode(before, { t: 'notify.settings', mode: 'off' }), 'off');
  assert.equal(await mode(before, subscribe), 'off');
  const cut = new Promise((r) => before.ws.addEventListener('close', (e) => r(e.code), { once: true }));
  first.send({ t: 'account.pin', pin: 'marble-canyon-otter-64', current: TEST_PASSWORD });
  await first.next((m) => m.t === 'account');
  assert.equal(await cut, 4001, 'the new password signs that browser out');
  const after = await browser('marble-canyon-otter-64');
  assert.equal(await mode(after, subscribe), 'off', 'the page sends the subscription it still has, and Off stays off');
  assert.equal(await mode(after, { ...subscribe, on: true }), 'pings', 'the switch still turns them on');
  after.close();
  first.close();
});

await test('someone starts waiting: the owner and mods get a push (ntfy and browser) saying who invited them; members and quiet hours get none', async () => {
  // Alice (owner): ntfy + a browser. Mo (a mod): pushes on, but it's their quiet hours. Bob (a member): pushes on.
  // (Mo joins first: at most one of these pushes goes out every 2 minutes, and Kit's is the one to check.)
  const mo = await new Client(`Mo ${RUN}`).open();
  await mo.hello();
  a.send({ t: 'notify.settings', mode: 'pings' });
  const aTopic = (await a.next((m) => m.t === 'notify')).topic;
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const endpoint = `http://127.0.0.1:${PUSH_PORT}/push/${rid()}`;
  a.send({ t: 'push.subscribe', endpoint, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } });
  await a.next((m) => m.t === 'notify');
  a.send({ t: 'member.role', uid: mo.uid, role: 'mod' });
  await mo.next((m) => m.t === 'user' && m.user.id === mo.uid && m.user.role === 'mod');
  mo.send({ t: 'notify.settings', mode: 'pings' });
  const moTopic = (await mo.next((m) => m.t === 'notify')).topic;
  const nowMin = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  mo.send({ t: 'notify.quiet', quiet: { from: (nowMin + 1430) % 1440, to: (nowMin + 10) % 1440, tz: 'UTC', mentions: true } });
  await mo.next((m) => m.t === 'notify' && m.quiet);
  // A newcomer comes in with Alice's personal link.
  a.send({ t: 'invite.create', label: 'for Kit' });
  const made = await a.next((m) => m.t === 'invite.created');
  const mark = pushes.length;
  const kit = await new Client(`Kit ${RUN}`).open(made.key);
  await signUp(kit);
  const push = await pushFor(aTopic, (p) => p.title === `🚪 Kit ${RUN} is waiting to join`);
  assert.match(push.message, /^Invited by Alice .+ \(for Kit\)\. Open Yap to let them in or turn them away\.$/, 'who invited them');
  let web;
  for (let i = 0; i < 40 && !web; i++) {
    web = webPushes.find((w) => endpoint.endsWith(w.path));
    if (!web) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(web, 'a browser push too');
  assert.equal(openWebPush(web.body, ua, auth).title, `🚪 Kit ${RUN} is waiting to join`);
  await new Promise((r) => setTimeout(r, 600));
  const others = pushes.slice(mark).filter((p) => /waiting to join/.test(p.title) && p.topic !== aTopic);
  assert.deepEqual(others.map((p) => p.topic === moTopic ? 'mo (quiet hours)' : p.topic === bTopic ? 'bob (member)' : p.topic), [], 'nobody else');
  // Tidy up for the later tests.
  a.send({ t: 'member.deny', uid: kit.uid });
  await a.next((m) => m.t === 'join.resolved' && m.uid === kit.uid);
  a.send({ t: 'push.unsubscribe', endpoint });
  a.send({ t: 'notify.settings', mode: 'off' });
  await a.next((m) => m.t === 'notify' && m.mode === 'off');
  a.send({ t: 'invite.revoke', id: made.invite.id });
  await a.next((m) => m.t === 'invites');
  a.send({ t: 'member.role', uid: mo.uid, role: 'member' });
  mo.close();
  kit.close();
});

await test('avatars: upload → everyone sees it; remove → gone', async () => {
  // Someone else's session id alone (ids are visible to everyone) isn't enough.
  const hijack = await fetch(`${BASE}/api/avatar?${new URLSearchParams({ key: KEY, sid: a.ready.sid, ut: b.ready.uploadToken })}`, { method: 'POST', body: png() });
  assert.equal(hijack.status, 403, 'another member cannot set your picture');
  const res = await fetch(`${BASE}/api/avatar?${new URLSearchParams({ key: KEY, sid: a.ready.sid, ut: a.ready.uploadToken })}`, { method: 'POST', body: png() });
  assert.equal(res.status, 200, await res.clone().text());
  const u = await b.next((m) => m.t === 'user' && m.user.id === a.uid && m.user.avatar);
  assert.equal((await fetch(`${BASE}/media/${u.user.avatar}`)).status, 200);
  a.send({ t: 'profile', avatar: null });
  assert.equal((await b.next((m) => m.t === 'user' && m.user.id === a.uid && m.user.avatar === null)).user.avatar, null);
});

await test('pictures in messages: upload needs a session; a message carries the picture', async () => {
  const noSession = await fetch(`${BASE}/api/image?sid=nope`, { method: 'POST', headers: { 'X-Yap-Key': KEY, 'Content-Type': 'image/png' }, body: png() });
  assert.equal(noSession.status, 403, 'no upload without a live session');
  const up = await (await fetch(`${BASE}/api/image?sid=${a.ready.sid}&ut=${a.ready.uploadToken}`, { method: 'POST', headers: { 'X-Yap-Key': KEY, 'Content-Type': 'image/png' }, body: png() })).json();
  assert.match(up.id, /^[a-f0-9]{32}$/);
  a.send({ t: 'send', channelId: 'general', body: 'look', image: { id: up.id, width: 640, height: 480 }, nonce: 'pic1' });
  const got = (await b.next((m) => m.t === 'message' && m.message.image?.id === up.id)).message;
  assert.deepEqual(got.image, { id: up.id, width: 640, height: 480 });
  a.send({ t: 'send', channelId: 'general', body: '', image: { id: 'not-an-id', width: 1, height: 1 } });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'send')).code, 'bad_image');
  a.send({ t: 'history', channelId: 'general', limit: 5 });
  assert.ok((await a.next((m) => m.t === 'history')).messages.some((m) => m.image?.id === up.id));
  // A picture can be erased (its post deleted), so nothing caches it for long, whichever path asks for it.
  for (const path of ['media', 'emoji']) {
    assert.equal((await fetch(`${BASE}/${path}/${up.id}?p=${rid()}`)).headers.get('cache-control'), 'public, max-age=86400', path);
  }
  if (ADMIN) {
    const backup = await admin(`/api/admin/media/${up.id}`);
    assert.deepEqual([backup.status, backup.headers.get('cache-control')], [200, 'no-store'], 'backups read it uncached');
    assert.equal((await fetch(`${BASE}/api/admin/media/${up.id}`)).status, 401);
  }
});

await test('long messages: 40,000 characters fit; history pages stay small', async () => {
  a.send({ t: 'channel.create', name: `long-${RUN}`, kind: 'text' });
  const { channel } = await a.next((m) => m.t === 'channel' && m.channel.name === `long-${RUN}`);
  const long = (i) => `${i} ${'words'.repeat(8_000)}`.slice(0, 40_000);
  await new Promise((r) => setTimeout(r, 4000)); // earlier tests used up the send burst
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 1100)); // 1 send/s
    a.send({ t: 'send', channelId: channel.id, body: long(i), nonce: `long${i}` });
    assert.equal((await a.next((m) => m.t === 'message' && m.nonce === `long${i}`, 6000)).message.body.length, 40_000);
  }
  a.send({ t: 'history', channelId: channel.id, limit: 50 });
  const h = await a.next((m) => m.t === 'history' && m.channelId === channel.id, 6000);
  assert.ok(h.messages.length < 8 && h.messages.length >= 1, `page cut short (${h.messages.length})`);
  assert.equal(h.hasMore, true);
  assert.ok(h.messages.at(-1).body.startsWith('7 '), 'newest first page');
  a.send({ t: 'channel.archive', channelId: channel.id });
  await a.next((m) => m.t === 'channel.archived' && m.channelId === channel.id);
  await new Promise((r) => setTimeout(r, 5000)); // let the send limit refill
});

let replyTarget;
await test('replies: carry who/what they answer, in history too; replying across channels is refused', async () => {
  a.send({ t: 'send', channelId: 'general', body: 'who is up for a game tonight?', nonce: 'q1' });
  replyTarget = (await a.next((m) => m.t === 'message' && m.nonce === 'q1')).message;
  b.send({ t: 'send', channelId: 'general', body: 'me!', replyTo: replyTarget.id, nonce: 'r1' });
  const echo = (await b.next((m) => m.t === 'message' && m.nonce === 'r1')).message;
  assert.deepEqual(echo.reply, { id: replyTarget.id, uid: a.uid, channelId: 'general', body: 'who is up for a game tonight?' });
  const seen = (await a.next((m) => m.t === 'message' && m.message.id === echo.id)).message;
  assert.equal(seen.reply.uid, a.uid);
  b.send({ t: 'history', channelId: 'general', limit: 3 });
  assert.equal((await b.next((m) => m.t === 'history')).messages.find((m) => m.id === echo.id)?.reply?.id, replyTarget.id);
  a.send({ t: 'channel.create', name: `other-${RUN}`, kind: 'text' });
  const { channel: other } = await b.next((m) => m.t === 'channel' && m.channel.name === `other-${RUN}`);
  b.send({ t: 'send', channelId: other.id, body: 'wrong room', replyTo: replyTarget.id });
  assert.equal((await b.next((m) => m.t === 'error' && m.re === 'send')).code, 'no_message');
  a.send({ t: 'channel.archive', channelId: other.id });
  // The quote is cut to 200 characters, but never through an emoji: the desktop app can't read a frame with half of one.
  a.send({ t: 'send', channelId: 'general', body: `${'y'.repeat(199)}🦊 and more`, nonce: 'q2' });
  const long = (await a.next((m) => m.t === 'message' && m.nonce === 'q2')).message;
  b.send({ t: 'send', channelId: 'general', body: 'ok', replyTo: long.id, nonce: 'r2' });
  assert.equal((await b.next((m) => m.t === 'message' && m.nonce === 'r2')).message.reply.body, 'y'.repeat(199));
  // Save to Personal: a note in your Personal space may point at any message you can read.
  const personal = `p_${b.uid}`;
  b.send({ t: 'send', channelId: personal, body: '', replyTo: replyTarget.id, nonce: 'save1' });
  const saved = (await b.next((m) => m.t === 'message' && m.nonce === 'save1')).message;
  assert.deepEqual([saved.channelId, saved.body, saved.reply.channelId, saved.reply.id], [personal, '', 'general', replyTarget.id]);
  b.send({ t: 'send', channelId: personal, body: '' });
  assert.equal((await b.next((m) => m.t === 'error' && m.re === 'send')).code, 'empty', 'an empty note needs something to point at');
  b.send({ t: 'send', channelId: `p_${a.uid}`, body: 'x' });
  assert.equal((await b.next((m) => m.t === 'error' && m.re === 'send')).code, 'no_channel');
});

await test('deleting erases: text, edits, reactions and the picture are gone; replies say deleted', async () => {
  const up = await (await fetch(`${BASE}/api/image?sid=${a.ready.sid}&ut=${a.ready.uploadToken}`, { method: 'POST', headers: { 'X-Yap-Key': KEY, 'Content-Type': 'image/png' }, body: png() })).json();
  a.send({ t: 'send', channelId: 'general', body: 'secret plans v1', image: { id: up.id, width: 10, height: 10 }, nonce: 'del1' });
  const m = (await a.next((x) => x.t === 'message' && x.nonce === 'del1')).message;
  a.send({ t: 'edit', id: m.id, body: 'secret plans v2' });
  await a.next((x) => x.t === 'edited' && x.id === m.id);
  b.send({ t: 'react', id: m.id, emoji: '👍', on: true });
  await a.next((x) => x.t === 'reaction' && x.messageId === m.id);
  b.send({ t: 'send', channelId: 'general', body: 'nice', replyTo: m.id, nonce: 'del2' });
  const reply = (await b.next((x) => x.t === 'message' && x.nonce === 'del2')).message;
  assert.equal((await fetch(`${BASE}/media/${up.id}`)).status, 200);
  a.send({ t: 'delete', id: m.id });
  await b.next((x) => x.t === 'deleted' && x.id === m.id);
  if (ADMIN) {
    const dump = await (await admin('/api/admin/export?after=0')).json();
    const row = dump.messages.find((x) => x.id === m.id);
    assert.ok(row.deletedAt, 'tombstone stays');
    assert.equal(row.body, '');
    assert.equal(row.image, undefined);
    assert.ok(!JSON.stringify(dump).includes('secret plans'), 'no copy of the text anywhere (edits included)');
    assert.ok(!dump.reactions.some((r) => r.message_id === m.id), 'reactions gone');
  }
  // (A fresh URL skips the edge cache, which keeps a picture at most a day.)
  let status = 200;
  for (let i = 0; i < 20 && status === 200; i++) {
    await new Promise((r) => setTimeout(r, 100));
    status = (await fetch(`${BASE}/media/${up.id}?fresh=${rid()}`)).status;
  }
  assert.equal(status, 404, 'the picture bytes are erased too');
  b.send({ t: 'history', channelId: 'general', limit: 5 });
  assert.deepEqual((await b.next((x) => x.t === 'history')).messages.find((x) => x.id === reply.id).reply, { id: m.id, uid: a.uid, channelId: 'general', body: '', deleted: true });
});

await test("when's good: set your times, everyone hears; out-of-window slots dropped; empty clears", async () => {
  const now = Math.floor(Date.now() / 1_800_000);
  a.send({ t: 'when.set', slots: [now + 2, now + 3, now + 3, now - 24 * 2 * 30, 'x', now + 2 * 24 * 40] });
  const heard = await b.next((m) => m.t === 'when' && m.uid === a.uid);
  assert.deepEqual(heard.slots, [now + 2, now + 3], 'deduped, sorted, only this week-ish');
  b.send({ t: 'when.get' });
  const all = await b.next((m) => m.t === 'when.all');
  assert.deepEqual(all.people.find((p) => p.uid === a.uid)?.slots, [now + 2, now + 3]);
  a.send({ t: 'when.set', slots: [] });
  assert.deepEqual((await b.next((m) => m.t === 'when' && m.uid === a.uid)).slots, []);
  b.send({ t: 'when.get' });
  assert.ok(!(await b.next((m) => m.t === 'when.all')).people.some((p) => p.uid === a.uid));
});

await test('encrypted Personal space: wrap shape checked, own devices hear it, long sealed notes fit, others never see', async () => {
  const personal = `p_${a.uid}`;
  a.send({ t: 'vault.set', wrap: { v: 1, iter: 600000, salt: 'short', iv: 'x', ct: 'y' } });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'vault.set')).code, 'bad_vault');
  const b64 = (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(Math.min(n, 60_000)))).toString('base64url').repeat(Math.ceil(n / 60_000));
  const wrap = { v: 1, iter: 600000, salt: b64(16), iv: b64(12), ct: b64(48) };
  a.send({ t: 'vault.set', wrap });
  assert.deepEqual((await a.next((m) => m.t === 'vault')).wrap, wrap);
  await assert.rejects(b.next((m) => m.t === 'vault', 300), 'nobody else hears about it');
  const sealed = `e1:${b64(90_000)}`;
  a.send({ t: 'send', channelId: personal, body: sealed, nonce: 'seal1' });
  assert.equal((await a.next((m) => m.t === 'message' && m.nonce === 'seal1')).message.body, sealed);
  a.send({ t: 'send', channelId: personal, body: 'x'.repeat(40_001) });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'send')).code, 'too_long', 'plain notes keep the normal limit');
  await assert.rejects(b.next((m) => m.t === 'message' && m.message.channelId === personal, 300));
  // Sealing notes written before encryption: the plain copy (and its picture, and old versions) is erased.
  const up = await (await fetch(`${BASE}/api/image?sid=${a.ready.sid}&ut=${a.ready.uploadToken}`, { method: 'POST', headers: { 'X-Yap-Key': KEY, 'Content-Type': 'image/png' }, body: png() })).json();
  a.send({ t: 'send', channelId: personal, body: 'plain old note', image: { id: up.id, width: 4, height: 4 }, nonce: 'plain1' });
  const plain = (await a.next((m) => m.t === 'message' && m.nonce === 'plain1')).message;
  a.send({ t: 'edit', id: plain.id, body: 'plain old note v2' });
  await a.next((m) => m.t === 'edited' && m.id === plain.id);
  a.send({ t: 'personal.plain' });
  const list = await a.next((m) => m.t === 'personal.plain');
  assert.deepEqual(list.notes.find((n) => n.id === plain.id), { id: plain.id, body: 'plain old note v2', image: { id: up.id, width: 4, height: 4 } });
  assert.ok(!list.notes.some((n) => n.body.startsWith('e1:')), 'sealed notes are not listed');
  a.send({ t: 'personal.seal', notes: [{ id: plain.id, body: 'not sealed' }] });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'personal.seal')).code, 'bad_seal');
  const sealedBody = `e1:${b64(300)}`;
  a.send({ t: 'personal.seal', notes: [{ id: plain.id, body: sealedBody }, { id: replyTarget.id, body: sealedBody }] });
  const swapped = await a.next((m) => m.t === 'edited' && m.id === plain.id);
  assert.deepEqual([swapped.body, swapped.sealed], [sealedBody, true]);
  if (ADMIN) {
    const dump = await (await admin('/api/admin/export?after=0')).json();
    const row = dump.messages.find((m) => m.id === plain.id);
    assert.equal(row.image, undefined, 'the picture moved inside the note');
    assert.ok(!JSON.stringify(dump).includes('plain old note'), 'no plain copy left, edits included');
    assert.notEqual(dump.messages.find((m) => m.id === replyTarget.id).body, sealedBody, 'only your own Personal space can be sealed');
  }
  let status = 200;
  for (let i = 0; i < 20 && status === 200; i++) {
    await new Promise((r) => setTimeout(r, 100));
    status = (await fetch(`${BASE}/media/${up.id}?fresh=${rid()}`)).status;
  }
  assert.equal(status, 404, 'the plain picture is erased');
  await assert.rejects(b.next((m) => m.t === 'edited' && m.id === plain.id, 300));
  a.send({ t: 'vault.set', wrap: null });
  assert.equal((await a.next((m) => m.t === 'vault')).wrap, null);
});

await test('search: words, from:, has:, one channel or everywhere; encrypted notes never match', async () => {
  const tag = `zebra${RUN}`;
  a.send({ t: 'send', channelId: 'general', body: `the ${tag} crossing at noon`, nonce: 's1' });
  const hit = (await a.next((m) => m.t === 'message' && m.nonce === 's1')).message;
  b.send({ t: 'send', channelId: 'general', body: `another ${tag} sighting`, nonce: 's2' });
  await b.next((m) => m.t === 'message' && m.nonce === 's2');
  a.send({ t: 'send', channelId: `p_${a.uid}`, body: `private ${tag} note`, nonce: 's3' });
  await a.next((m) => m.t === 'message' && m.nonce === 's3');
  await new Promise((r) => setTimeout(r, 2100)); // search limit: 1 per 2 s after a burst
  a.send({ t: 'search', q: tag });
  let res = await a.next((m) => m.t === 'search.results');
  assert.equal(res.messages.length, 3, 'everywhere includes your own Personal space');
  assert.ok(res.messages[0].ts >= res.messages[1].ts, 'newest first');
  b.send({ t: 'search', q: tag });
  assert.equal((await b.next((m) => m.t === 'search.results')).messages.length, 2, 'never someone else’s Personal space');
  a.send({ t: 'search', q: `${tag} crossing` });
  res = await a.next((m) => m.t === 'search.results');
  assert.deepEqual(res.messages.map((m) => m.id), [hit.id], 'every word must match');
  a.send({ t: 'search', q: `${tag} from:${BOB.slice(0, 5)}` });
  assert.ok((await a.next((m) => m.t === 'search.results')).messages.every((m) => m.uid === b.uid));
  a.send({ t: 'search', q: `${tag}`, channelId: 'general' });
  assert.equal((await a.next((m) => m.t === 'search.results')).messages.length, 2);
  a.send({ t: 'search', q: '100%_' });
  assert.ok(Array.isArray((await a.next((m) => m.t === 'search.results')).messages), 'LIKE wildcards are escaped');
  // Letters beyond A to Z in any case too (SQLite's own lower() only knows those), and a phrase stays together.
  a.send({ t: 'send', channelId: 'general', body: `École ${tag} ПРИВЕТ всем`, nonce: 's4' });
  const accented = (await a.next((m) => m.t === 'message' && m.nonce === 's4')).message;
  for (const q of [`${tag} École`, `${tag} école`, `${tag} "привет ВСЕМ"`]) {
    await new Promise((r) => setTimeout(r, 2100));
    a.send({ t: 'search', q });
    assert.deepEqual((await a.next((m) => m.t === 'search.results')).messages.map((m) => m.id), [accented.id], q);
  }
  await new Promise((r) => setTimeout(r, 2100));
  // The database refuses a pattern over 50 bytes, and more than 100 things to match on at once.
  const link = `https://example.com/${tag}/a-long-path_with-100%25-of-it/and-then-some-more`;
  a.send({ t: 'send', channelId: 'general', body: `see ${link} for the plan ψ ω ξ φ`, nonce: 'srlong' });
  const long = (await a.next((m) => m.t === 'message' && m.nonce === 'srlong')).message;
  a.send({ t: 'send', channelId: 'general', body: `see ${link.slice(0, -4)}less for the plan ψ ω ξ φ`, nonce: 'srlong2' });
  await a.next((m) => m.t === 'message' && m.nonce === 'srlong2');
  const letters = `${tag} ${Array.from({ length: 90 }, (_, i) => 'ψωξφ'[i % 4]).join(' ')}`; // (letters no random tag has)
  for (const [q, n] of [[link, 1], [`"see ${link} for the plan"`, 1], [`"see ${link} for`, 1], [`"${link} for a plan"`, 0], [letters, 2]]) {
    await new Promise((r) => setTimeout(r, 2100));
    a.send({ t: 'search', q });
    const got = await a.next((m) => m.t === 'search.results' || (m.t === 'error' && m.re === 'search'));
    assert.equal(got.messages?.length, n, `${q}: ${JSON.stringify(got.code ?? got.message ?? got.messages?.length)}`);
    if (n === 1) assert.equal(got.messages[0].id, long.id, q);
  }
  a.send({ t: 'search', q: `${tag} ÀÀÀÀÀ` });
  assert.equal((await a.next((m) => m.t === 'search.results')).messages.length, 0, 'an accented letter is not just any letter');
  await new Promise((r) => setTimeout(r, 2100));
  a.send({ t: 'search', q: tag, channelId: `p_${b.uid}` });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'search')).code, 'no_channel');
});

await test('search: letters beyond A–Z, typed exactly or in the other case; long phrases; still only what you may see', async () => {
  const say = async (who, channelId, body) => {
    const nonce = crypto.randomUUID();
    who.send({ t: 'send', channelId, body, nonce });
    return (await who.next((m) => m.t === 'message' && m.nonce === nonce)).message.id;
  };
  /** The ids found (searching faster than the server allows just waits). */
  const find = async (who, q) => {
    for (;;) {
      who.send({ t: 'search', q });
      const res = await who.next((m) => (m.t === 'search.results' && m.q === q) || (m.t === 'error' && m.re === 'search'));
      if (res.t === 'search.results') return res.messages.map((m) => m.id);
      assert.equal(res.code, 'slow_down', `${q}: ${res.message}`);
      await new Promise((r) => setTimeout(r, 2100));
    }
  };
  const t = `yak${RUN}`;
  const elodie = await say(a, 'general', `${t} Élodie est là, à ÉVRY`);
  const privet = await say(a, 'general', `${t} Привет, МИР! Съешь же ещё этих мягких французских булок, да выпей чаю`);
  const sofos = await say(b, 'general', `${t} ΣΟΦΟΣ und ein Fuß in İstanbul, 100%_é`);
  const secret = await say(a, `p_${a.uid}`, `${t} Élodie, Привет: private`);
  for (const [q, ...ids] of [
    ['Élodie', secret, elodie],
    ['élodie', secret, elodie],
    ['ÉLODIE évry', elodie],
    ['Привет', secret, privet],
    ['ПРИВЕТ мир', privet],
    ['"мягких французских булок, да выпей чаю"', privet],
    ['съешь ещё этих мягких французских булок выпей чаю', privet],
    ['ΣΟΦΟΣ', sofos],
    ['σοφος', sofos],
    ['İstanbul fuß', sofos],
    ['"in İstanbul"', sofos],
    ['%_é', sofos],
    ['é%'],
    ['Elodie'],
  ]) assert.deepEqual(await find(a, `${t} ${q}`), ids, q);
  assert.deepEqual(await find(b, `${t} Élodie`), [elodie], 'never someone else’s Personal space');
  assert.deepEqual(await find(b, `${t} привет`), [privet]);
  // A query made to be awkward still gets an answer: every letter different, or a quote in it.
  for (const q of ["'); é --", 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя', Array.from({ length: 190 }, (_, i) => String.fromCodePoint(0x100 + i)).join('')]) assert.deepEqual(await find(b, q), [], q);
  // Longer than what's looked for (200 characters): found, and answered with the search as it was asked.
  const link = `https://example.com/${t}/${'long-road-'.repeat(25)}end`;
  const long = await say(a, 'general', link);
  assert.deepEqual(await find(b, link), [long]);
});

await test('pins: pin/unpin reaches everyone, the list shows them, history carries pinnedAt, deleting unpins', async () => {
  a.send({ t: 'send', channelId: 'general', body: `pin me ${RUN}`, nonce: 'p1' });
  const m = (await a.next((x) => x.t === 'message' && x.nonce === 'p1')).message;
  b.send({ t: 'pin', id: m.id, on: true });
  const pinned = await a.next((x) => x.t === 'pinned' && x.id === m.id);
  await b.next((x) => x.t === 'pinned' && x.id === m.id && x.pinnedAt);
  assert.ok(pinned.pinnedAt > 0);
  assert.equal(pinned.by, b.uid);
  a.send({ t: 'pins', channelId: 'general' });
  const list = await a.next((x) => x.t === 'pins');
  assert.equal(list.messages[0].id, m.id);
  assert.equal(list.messages[0].pinnedAt, pinned.pinnedAt);
  b.send({ t: 'history', channelId: 'general', limit: 5 });
  assert.ok((await b.next((x) => x.t === 'history')).messages.find((x) => x.id === m.id).pinnedAt);
  a.send({ t: 'pin', id: m.id, on: false });
  await b.next((x) => x.t === 'pinned' && x.id === m.id && x.pinnedAt === null);
  a.send({ t: 'pin', id: m.id, on: true });
  await b.next((x) => x.t === 'pinned' && x.id === m.id && x.pinnedAt);
  a.send({ t: 'delete', id: m.id });
  await b.next((x) => x.t === 'deleted' && x.id === m.id);
  a.send({ t: 'pins', channelId: 'general' });
  assert.ok(!(await a.next((x) => x.t === 'pins')).messages.some((x) => x.id === m.id), 'deleted messages are unpinned');
  a.send({ t: 'pins', channelId: `p_${b.uid}` });
  assert.equal((await a.next((x) => x.t === 'error' && x.re === 'pins')).code, 'no_channel');
});

await test('draw.gallery: just the saved drawings, no strokes', async () => {
  a.send({ t: 'draw.gallery' });
  const g = await a.next((m) => m.t === 'draw.gallery');
  assert.ok(Array.isArray(g.gallery));
  assert.equal(g.strokes, undefined);
});

await test('space.game: relayed to others on Space only, never stored, size-capped', async () => {
  a.send({ t: 'view', view: 'space' });
  b.send({ t: 'view', view: 'space' });
  await a.next((m) => m.t === 'view' && m.sid === b.ready.sid && m.view === 'space');
  a.send({ t: 'space.game', g: 'ball', d: { x: 10, y: 20, vx: 1 } });
  const got = await b.next((m) => m.t === 'space.game');
  assert.deepEqual([got.sid, got.g, got.d], [a.ready.sid, 'ball', { x: 10, y: 20, vx: 1 }]);
  await assert.rejects(a.next((m) => m.t === 'space.game', 300), 'not echoed to the sender');
  a.send({ t: 'space.game', g: 'Bad Name', d: 1 });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'space.game')).code, 'bad_game');
  a.send({ t: 'space.game', g: 'ball', d: 'x'.repeat(600) });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'space.game')).code, 'bad_game');
  b.send({ t: 'view', view: null });
  a.send({ t: 'view', view: null });
  await b.next((m) => m.t === 'view' && m.sid === a.ready.sid && m.view === null);
});

await test('screen share flag: rides on voice state, only inside voice, gone when you leave', async () => {
  a.send({ t: 'voice.join', channelId: 'lounge' });
  await b.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === 'lounge');
  a.send({ t: 'voice.state', muted: false, deafened: false, screen: true });
  const on = await b.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.screen);
  assert.equal(on.channelId, 'lounge');
  b.send({ t: 'voice.join', channelId: 'lounge' });
  const ready = await b.next((m) => m.t === 'voice' && m.sid === b.ready.sid);
  assert.equal(ready.channelId, 'lounge');
  a.send({ t: 'voice.leave' });
  const off = await b.next((m) => m.t === 'voice' && m.sid === a.ready.sid && m.channelId === null);
  assert.equal(off.screen, undefined);
  b.send({ t: 'voice.leave' });
  await b.next((m) => m.t === 'voice' && m.sid === b.ready.sid && m.channelId === null);
  // Leave no stray voice/session events behind for later tests.
  await new Promise((r) => setTimeout(r, 300));
  const about = (m, sid) => (m.sid === sid || m.session?.sid === sid) && /^(voice|session\.)/.test(m.t);
  a.inbox = a.inbox.filter((m) => !about(m, b.ready.sid) && !about(m, a.ready.sid));
  b.inbox = b.inbox.filter((m) => !about(m, a.ready.sid) && !about(m, b.ready.sid));
});

await test('watch together: audience is visible, one shared player, queue, end → next (once)', async () => {
  a.send({ t: 'watch.join' });
  const start = (await a.next((m) => m.t === 'watch.state')).state;
  assert.equal(start.videoId !== undefined, true);
  // A server that kept its data may have videos queued from before: start from an empty queue.
  for (let i = 0; i < start.queue.length; i++) a.send({ t: 'watch.queue', remove: 0 });
  if (start.queue.length) await a.next((m) => m.t === 'watch.state' && m.state.queue.length === 0);
  for (const c of [a, b]) c.inbox = c.inbox.filter((m) => m.t !== 'watch.state');
  const joined = await b.next((m) => m.t === 'watching' && m.sid === a.ready.sid);
  assert.equal(joined.on, true);
  a.send({ t: 'watch.set', videoId: 'not-an-id' });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'watch.set')).code, 'bad_video');
  a.send({ t: 'watch.set', videoId: 'dQw4w9WgXcQ' });
  let st = await b.next((m) => m.t === 'watch.state' && m.state.videoId === 'dQw4w9WgXcQ', 10000);
  assert.equal(st.state.playing, true);
  assert.ok(Math.abs(st.now - st.state.at) < 5000, 'server clock in every update');
  b.send({ t: 'watch.set', playing: false, position: 42 });
  st = await a.next((m) => m.t === 'watch.state' && m.state.playing === false);
  assert.deepEqual([st.state.position, st.state.by], [42, b.uid]);
  b.send({ t: 'watch.queue', add: 'aaaaaaaaaaa' });
  b.send({ t: 'watch.queue', add: 'bbbbbbbbbbb' }); // right behind it: neither may be lost
  st = await a.next((m) => m.t === 'watch.state' && m.state.queue.length === 2, 15000);
  assert.deepEqual(st.state.queue.map((q) => q.id).sort(), ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
  // The state after the first add (one queued, whichever title lookup came back first) is
  // still in the inbox: drop it, or it passes for the state after the remove below.
  for (const c of [a, b]) c.inbox = c.inbox.filter((m) => m.t !== 'watch.state');
  b.send({ t: 'watch.queue', remove: st.state.queue.findIndex((q) => q.id === 'bbbbbbbbbbb') });
  st = await a.next((m) => m.t === 'watch.state' && m.state.queue.length === 1);
  assert.equal(st.state.queue[0].id, 'aaaaaaaaaaa');
  a.send({ t: 'watch.next', expect: 'dQw4w9WgXcQ' });
  b.send({ t: 'watch.next', expect: 'dQw4w9WgXcQ' });
  st = await a.next((m) => m.t === 'watch.state' && m.state.videoId === 'aaaaaaaaaaa');
  assert.deepEqual([st.state.queue.length, st.state.position, st.state.playing], [0, 0, true]);
  await assert.rejects(a.next((m) => m.t === 'watch.state' && m.state.videoId === null, 400), 'the second "ended" report is ignored');
  a.send({ t: 'watch.next', expect: 'aaaaaaaaaaa' });
  assert.equal((await b.next((m) => m.t === 'watch.state' && m.state.videoId === null)).state.playing, false, 'queue empty: stops');
  a.send({ t: 'watch.leave' });
  assert.equal((await b.next((m) => m.t === 'watching' && m.sid === a.ready.sid)).on, false);
  await b.next((m) => m.t === 'session.leave' && m.sid === a.ready.sid);
});

await test('watch together: two quick adds with nothing on: one plays, the other waits in the queue', async () => {
  a.send({ t: 'watch.queue', add: 'ccccccccccc' });
  a.send({ t: 'watch.queue', add: 'ddddddddddd' }); // right behind it, both looking up titles at once
  const ours = ['ccccccccccc', 'ddddddddddd'];
  const st = await b.next((m) => m.t === 'watch.state' && ours.includes(m.state.videoId) && m.state.queue.length === 1, 15000);
  assert.deepEqual([st.state.videoId, st.state.queue[0].id].sort(), ['ccccccccccc', 'ddddddddddd'], 'neither is lost');
  a.send({ t: 'watch.next', expect: st.state.videoId });
  await b.next((m) => m.t === 'watch.state' && m.state.videoId === st.state.queue[0].id);
  a.send({ t: 'watch.next', expect: st.state.queue[0].id });
  await b.next((m) => m.t === 'watch.state' && m.state.videoId === null);
});

await test('watch together: removing by id takes out the one you meant even if the queue moved up first; an id already gone does nothing', async () => {
  const [now, next, later] = ['eeeeeeeeeee', 'fffffffffff', 'ggggggggggg'];
  a.send({ t: 'watch.set', videoId: now });
  await b.next((m) => m.t === 'watch.state' && m.state.videoId === now && m.state.queue.length === 0, 10000);
  a.send({ t: 'watch.queue', add: next });
  await b.next((m) => m.t === 'watch.state' && m.state.videoId === now && m.state.queue.length === 1, 10000);
  a.send({ t: 'watch.queue', add: later });
  let st = await b.next((m) => m.t === 'watch.state' && m.state.videoId === now && m.state.queue.length === 2, 10000);
  const shown = st.state.queue.findIndex((q) => q.id === later); // where Bob's remove button was: 1
  assert.equal(shown, 1);
  // The video ends just before Bob's click lands: the queue moves up, so index 1 is past the end now.
  a.send({ t: 'watch.next', expect: now });
  await b.next((m) => m.t === 'watch.state' && m.state.videoId === next);
  b.send({ t: 'watch.queue', remove: shown, id: later });
  st = await a.next((m) => m.t === 'watch.state' && m.state.videoId === next && m.state.queue.length === 0);
  assert.equal(st.state.videoId, next, 'what plays now stays');
  // Already gone (someone else took it out first): nothing changes, and no error.
  for (const c of [a, b]) c.inbox = c.inbox.filter((m) => m.t !== 'watch.state');
  b.send({ t: 'watch.queue', remove: 0, id: later });
  await assert.rejects(b.next((m) => m.t === 'watch.state' || (m.t === 'error' && m.re === 'watch.queue'), 600), 'a stale id is a no-op');
  a.send({ t: 'watch.next', expect: next });
  await b.next((m) => m.t === 'watch.state' && m.state.videoId === null);
});

await test('sign-up needs a password of 8–128 characters: a 6-digit PIN or anything shorter is bad_pin', async () => {
  for (const pin of ['1234', '582039', 'seven77', 'x'.repeat(129)]) {
    const c = await new Client(`Shorty ${RUN}`).open();
    c.send({ t: 'hello', v: 1, signup: { name: `Shorty ${RUN}`, pin, color: '#ff8800' }, client: 'test' });
    const err = await c.next((m) => m.t === 'error');
    assert.equal(err.code, 'bad_pin', pin);
    if (pin.length < 8) assert.equal(err.message, 'Use a password of at least 8 characters.');
    c.close();
  }
});

await test('guessable passwords are refused (common ones, your own name, one character repeated, keyboard and number runs), at sign-up and when changing', async () => {
  const name = `Weakling ${RUN}`;
  for (const pin of ['password1', 'iloveyou', 'aaaaaaaaaa', 'qwertyuiop', '12345678', 'asdfgh123', `weakling${RUN}`, `${RUN}weakling!`]) {
    const c = await new Client(name).open();
    c.send({ t: 'hello', v: 1, signup: { name, pin, color: '#ff8800' }, client: 'test' });
    const err = await c.next((m) => m.t === 'error');
    assert.equal(err.code, 'weak_pin', pin);
    assert.match(err.message, /^That password is too easy to guess\./, pin);
    c.close();
  }
  const p = await new Client(`Pass ${RUN}`).open();
  await p.hello();
  p.send({ t: 'account.pin', pin: 'sunshine2024', current: TEST_PASSWORD });
  assert.equal((await p.next((m) => m.t === 'error' && m.re === 'account.pin')).code, 'weak_pin');
  p.send({ t: 'account.pin', pin: `pass${RUN}`.toUpperCase() + '2024', current: TEST_PASSWORD });
  assert.equal((await p.next((m) => m.t === 'error' && m.re === 'account.pin')).code, 'weak_pin', 'your own name');
  p.send({ t: 'account.pin', pin: 'short', current: TEST_PASSWORD });
  const short = await p.next((m) => m.t === 'error' && m.re === 'account.pin');
  assert.deepEqual([short.code, short.message], ['bad_pin', 'Use a password of at least 8 characters.']);
  p.send({ t: 'account.pin', pin: 'purple tiger river 7', current: TEST_PASSWORD });
  assert.equal((await p.next((m) => m.t === 'account')).kind, 'password');
  const again = await new Client(`Pass ${RUN} again`).open();
  again.send({ t: 'hello', v: 1, login: { name: `Pass ${RUN}`, pin: TEST_PASSWORD }, client: 'test' });
  assert.equal((await again.next((m) => m.t === 'error')).code, 'bad_login', 'the old password is gone');
  again.send({ t: 'hello', v: 1, login: { name: `Pass ${RUN}`, pin: 'purple tiger river 7' }, client: 'test' });
  const ready = await again.next((m) => m.t === 'ready');
  assert.equal(ready.secretKind, 'password');
  assert.equal(ready.weakPin, undefined);
  again.close();
  p.close();
});

await test('your devices: a new sign-in alerts your other devices; list, sign one out, sign out everywhere else', async () => {
  const name = `Devices ${RUN}`;
  const first = await new Client(name).open();
  await first.hello();
  const login = async () => {
    const c = await new Client(`${name} (2)`).open();
    c.send({ t: 'hello', v: 1, login: { name, pin: TEST_PASSWORD }, client: 'web' });
    c.ready = await c.next((m) => m.t === 'ready');
    return c;
  };
  const second = await login();
  const alert = await first.next((m) => m.t === 'signin.alert');
  assert.equal(alert.device.client, 'web');
  assert.match(alert.device.id, /^[0-9a-f]{16}$/);
  await assert.rejects(second.next((m) => m.t === 'signin.alert', 300), 'the new device itself is not alerted');
  first.send({ t: 'account.devices' });
  const { devices } = await first.next((m) => m.t === 'devices');
  assert.equal(devices.length, 2);
  assert.equal(devices.filter((d) => d.current).length, 1);
  const other = devices.find((d) => !d.current);
  assert.equal(other.id, alert.device.id);
  const closed = new Promise((r) => second.ws.addEventListener('close', (e) => r(e.code), { once: true }));
  second.send({ t: 'voice.join', channelId: 'gaming', resume: true });
  await first.next((m) => m.t === 'voice' && m.sid === second.ready.sid && m.channelId === 'gaming');
  first.send({ t: 'account.revoke', id: other.id });
  assert.equal((await first.next((m) => m.t === 'devices')).devices.length, 1);
  assert.equal(await closed, 4001, 'its socket is closed');
  assert.equal('lost' in (await first.next((m) => m.t === 'voice' && m.sid === second.ready.sid && m.channelId === null)), false, 'and it left the call for good');
  first.send({ t: 'account.revoke', id: devices.find((d) => d.current).id });
  assert.equal((await first.next((m) => m.t === 'error' && m.re === 'account.revoke')).code, 'no_device', 'not this device (that is Sign out)');
  const third = await login();
  await first.next((m) => m.t === 'signin.alert');
  const closed3 = new Promise((r) => third.ws.addEventListener('close', (e) => r(e.code), { once: true }));
  first.send({ t: 'account.signoutOthers' });
  assert.equal((await first.next((m) => m.t === 'devices')).devices.length, 1);
  assert.equal(await closed3, 4001);
  first.send({ t: 'history', channelId: 'general', limit: 1 });
  await first.next((m) => m.t === 'history');
  first.close();
});

if (ADMIN) {
  await test('admin: add channels by name (skips ones that exist)', async () => {
    const names = [`games-${RUN}`, `clips-${RUN}`];
    const first = await (await admin(`/api/admin/channels?names=${names.join(',')}`, { method: 'POST' })).json();
    assert.deepEqual(first.added, names);
    const made = [];
    for (const n of names) made.push((await b.next((m) => m.t === 'channel' && m.channel.name === n)).channel);
    assert.ok(made.every((c) => c.kind === 'text') && made[1].position > made[0].position, 'text channels, in order');
    const again = await (await admin(`/api/admin/channels?names=${names.join(',')}`, { method: 'POST' })).json();
    assert.deepEqual(again.added, []);
    const gone = await (await admin(`/api/admin/channels?archive=${names.join(',')},no-such-${RUN}`, { method: 'POST' })).json();
    assert.deepEqual(gone.archived, names, 'archived by name, unknown names skipped');
    for (const c of made) assert.equal((await b.next((m) => m.t === 'channel.archived' && m.channelId === c.id)).channelId, c.id);
    const back = await (await admin(`/api/admin/channels?unarchive=${names[0]}`, { method: 'POST' })).json();
    assert.deepEqual(back.restored, [names[0]]);
    assert.equal((await b.next((m) => m.t === 'channel' && m.channel.id === made[0].id)).channel.name, names[0], 'back for everyone, same id (history intact)');
    await admin(`/api/admin/channels?archive=${names[0]}`, { method: 'POST' });
  });
}

await test('drawing: shapes (straight segments) and text strokes are kept and relayed', async () => {
  a.send({ t: 'view', view: 'draw' });
  b.send({ t: 'view', view: 'draw' });
  await new Promise((r) => setTimeout(r, 200));
  a.send({ t: 'draw.stroke', sk: `box${rid()}`, c: '#ff0000', w: 32, e: false, p: [100, 100, 900, 100, 900, 600, 100, 600, 100, 100], k: 'poly' });
  const box = await b.next((m) => m.t === 'draw.stroke' && m.stroke.k === 'poly');
  assert.equal(box.stroke.p.length, 10);
  a.send({ t: 'draw.stroke', sk: `txt${rid()}`, c: '#0000ff', w: 32, e: false, p: [500, 800], k: 'text', text: 'hello <b>' });
  const txt = await b.next((m) => m.t === 'draw.stroke' && m.stroke.k === 'text');
  assert.equal(txt.stroke.text, 'hello <b>');
  a.send({ t: 'draw.stroke', sk: `bad${rid()}`, c: '#0000ff', w: 32, e: false, p: [1, 2, 3, 4], k: 'text', text: 'two points' });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'draw.stroke')).code, 'bad_stroke');
  b.send({ t: 'draw.state' });
  const st = await b.next((m) => m.t === 'draw.state');
  assert.ok(st.strokes.some((s) => s.k === 'text' && s.text === 'hello <b>'), 'text survives a reload');
  a.send({ t: 'view', view: null });
  b.send({ t: 'view', view: null });
});

await test('drawing: live pieces + strokes reach others; undo is yours; an older app\'s clear starts a new drawing; saves pin the one on the easel', async () => {
  // (Earlier tests leave `view` messages unread: an old "on draw" one would let this go on before
  // the server has put both on the board, and the first piece would then reach nobody.)
  for (const c of [a, b]) c.inbox = c.inbox.filter((m) => m.t !== 'view');
  a.send({ t: 'view', view: 'draw' });
  b.send({ t: 'view', view: 'draw' });
  await b.next((m) => m.t === 'view' && m.sid === a.ready.sid && m.view === 'draw');
  await a.next((m) => m.t === 'view' && m.sid === b.ready.sid && m.view === 'draw');
  a.send({ t: 'draw.seg', sk: `stroke_${RUN}`, c: '#E5484D', w: 30, e: false, p: [100, 100, 200, 200] });
  assert.deepEqual((await b.next((m) => m.t === 'draw.seg')).p, [100, 100, 200, 200]);
  a.send({ t: 'draw.stroke', sk: `stroke_${RUN}`, c: '#E5484D', w: 30, e: false, p: [100, 100, 200, 200, 300, 250] });
  const st = (await b.next((m) => m.t === 'draw.stroke')).stroke;
  assert.deepEqual([st.id, st.uid, st.c, st.p.length], [`stroke_${RUN}`, a.uid, '#e5484d', 6]);
  a.send({ t: 'draw.stroke', sk: 'bad', c: 'red', w: 30, e: false, p: [1] });
  assert.equal((await a.next((m) => m.t === 'error')).code, 'bad_stroke');
  b.send({ t: 'draw.state' });
  const state = await b.next((m) => m.t === 'draw.state');
  assert.ok(state.strokes.some((x) => x.id === `stroke_${RUN}`));
  b.send({ t: 'draw.undo', id: `stroke_${RUN}` });
  assert.equal((await b.next((m) => m.t === 'error')).code, 'forbidden');
  a.send({ t: 'draw.undo', id: `stroke_${RUN}` });
  assert.equal((await b.next((m) => m.t === 'draw.undo')).id, `stroke_${RUN}`);
  const save = await fetch(`${BASE}/api/drawing?${new URLSearchParams({ key: KEY, sid: b.ready.sid, ut: b.ready.uploadToken })}`, { method: 'POST', body: png() });
  assert.equal(save.status, 200, await save.clone().text());
  const saved = (await a.next((m) => m.t === 'drawing')).drawing;
  assert.deepEqual([saved.uid, saved.page], [b.uid, state.canvas], 'a save without a page is of the drawing on the easel');
  // Apps from before drawings send draw.clear: a new drawing, and the one before stays on the board.
  a.send({ t: 'draw.clear' });
  const fresh = await b.next((m) => m.t === 'draw.state' && m.why === 'new');
  assert.ok(fresh.canvas > state.canvas);
  assert.equal(fresh.by, a.uid);
  assert.equal(fresh.strokes.length, 0);
  const before = fresh.board.find((p) => p.id === state.canvas);
  assert.ok(before?.pinnedAt && before.media === saved.media, 'the drawing before is pinned, with its picture');
  assert.ok(fresh.gallery.some((d) => d.media === saved.media));
});

await test('drawing: layers travel with strokes; a wipe empties one layer for everyone', async () => {
  // Both are still on the draw view from the test before (view changes are rate-limited).
  const bottom = `bot${rid()}`;
  const top = `top${rid()}`;
  a.send({ t: 'draw.seg', sk: top, c: '#000000', w: 14, e: false, p: [10, 10, 20, 20], l: 2 });
  assert.equal((await b.next((m) => m.t === 'draw.seg' && m.sk === top)).l, 2);
  a.send({ t: 'draw.stroke', sk: top, c: '#000000', w: 14, e: false, p: [10, 10, 20, 20], l: 2 });
  assert.equal((await b.next((m) => m.t === 'draw.stroke' && m.stroke.id === top)).stroke.l, 2);
  // Layer 0 is the default: it isn't written out.
  a.send({ t: 'draw.stroke', sk: bottom, c: '#000000', w: 14, e: false, p: [30, 30, 40, 40], l: 0 });
  assert.equal('l' in (await b.next((m) => m.t === 'draw.stroke' && m.stroke.id === bottom)).stroke, false);
  a.send({ t: 'draw.stroke', sk: `bad${rid()}`, c: '#000000', w: 14, e: false, p: [1, 2], l: 3 });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'draw.stroke')).code, 'bad_stroke');
  a.send({ t: 'draw.wipe', l: 7 });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'draw.wipe')).code, 'bad_layer');
  b.send({ t: 'draw.wipe', l: 2 });
  const wiped = await a.next((m) => m.t === 'draw.wipe');
  assert.deepEqual([wiped.l, wiped.by, typeof wiped.pg], [2, b.uid, 'number']);
  b.send({ t: 'draw.state' });
  const st = await b.next((m) => m.t === 'draw.state');
  assert.equal(st.strokes.some((s) => s.id === top), false, 'the top layer is empty');
  assert.ok(st.strokes.some((s) => s.id === bottom), 'the bottom layer is untouched');
  // Sent again after a reconnect: the one still there is kept once, the wiped one stays off, for the others too.
  a.inbox = a.inbox.filter((m) => m.t !== 'draw.state'); // (the test before's)
  a.send({ t: 'draw.stroke', sk: top, c: '#000000', w: 14, e: false, p: [10, 10, 20, 20], l: 2 });
  a.send({ t: 'draw.stroke', sk: bottom, c: '#000000', w: 14, e: false, p: [30, 30, 40, 40] });
  a.send({ t: 'draw.state' });
  const ids = (await a.next((m) => m.t === 'draw.state')).strokes.map((s) => s.id).filter((id) => id === top || id === bottom);
  assert.deepEqual(ids, [bottom]);
  await b.next((m) => m.t === 'draw.stroke' && m.stroke.id === bottom);
  assert.equal(b.inbox.some((m) => m.t === 'draw.stroke' && m.stroke.id === top), false, 'nobody sees the wiped one again');
});

await test('drawings: save pins the easel; new and open move the easel for everyone (nothing with ink is lost); take down and put back', async () => {
  // Both are still on the draw view. Start from a blank easel (and an inbox without the tests before's Draw news).
  const fresh = () => {
    for (const c of [a, b]) c.inbox = c.inbox.filter((m) => !m.t.startsWith('draw') && m.t !== 'drawing');
  };
  fresh();
  b.send({ t: 'draw.state' });
  let st = await b.next((m) => m.t === 'draw.state');
  if (st.strokes.length) {
    a.send({ t: 'draw.new', from: st.canvas });
    st = await b.next((m) => m.t === 'draw.state' && m.why === 'new');
  }
  const one = st.canvas;
  const s1 = `one${rid()}`;
  a.send({ t: 'draw.stroke', sk: s1, c: '#ff0000', w: 14, e: false, p: [10, 10, 500, 500], pg: one });
  assert.equal((await b.next((m) => m.t === 'draw.stroke' && m.stroke.id === s1)).pg, one);
  // Someone switched meanwhile (as far as the sender knows): refused, nothing moves.
  a.send({ t: 'draw.new', from: one + 999 });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'draw.new')).code, 'stale_page');
  // Save to board: the picture is of drawing one, and it goes up.
  fresh();
  const up = await fetch(`${BASE}/api/drawing?${new URLSearchParams({ key: KEY, sid: a.ready.sid, ut: a.ready.uploadToken, page: String(one), pin: '1' })}`, { method: 'POST', body: png() });
  assert.equal(up.status, 200, await up.clone().text());
  const pic1 = (await b.next((m) => m.t === 'drawing' && m.drawing.page === one)).drawing;
  let board = (await b.next((m) => m.t === 'draw.board')).board;
  let page1 = board.find((p) => p.id === one);
  assert.deepEqual([Boolean(page1.pinnedAt), page1.media, page1.dirty, page1.artists], [true, pic1.media, false, [a.uid]]);
  // New drawing: everyone on Draw gets the blank one; one stays pinned.
  a.send({ t: 'draw.new', from: one });
  st = await b.next((m) => m.t === 'draw.state' && m.why === 'new');
  const two = st.canvas;
  assert.ok(two > one);
  assert.deepEqual([st.by, st.strokes.length], [a.uid, 0]);
  assert.ok(st.board.some((p) => p.id === one && p.pinnedAt));
  assert.deepEqual(st.board.find((p) => p.id === two), { id: two, createdAt: st.board.find((p) => p.id === two).createdAt, dirty: false }, 'the blank one: not pinned, nothing to save');
  // New again on a blank easel: nothing happens (just the state back).
  a.send({ t: 'draw.new', from: two });
  assert.equal((await a.next((m) => m.t === 'draw.state' && !m.why)).canvas, two);
  // Draw on two, never save it, open one: two goes on the board anyway (no picture yet), one comes back with its ink.
  const s2 = `two${rid()}`;
  b.send({ t: 'draw.stroke', sk: s2, c: '#0000ff', w: 14, e: false, p: [20, 20, 600, 300] });
  await a.next((m) => m.t === 'draw.stroke' && m.stroke.id === s2);
  a.send({ t: 'draw.open', page: one, from: two });
  st = await b.next((m) => m.t === 'draw.state' && m.why === 'open');
  assert.deepEqual([st.canvas, st.by, st.strokes.map((s) => s.id)], [one, a.uid, [s1]]);
  const page2 = st.board.find((p) => p.id === two);
  assert.ok(page2.pinnedAt && !page2.media, 'a drawing with ink that leaves the easel is pinned, even unsaved');
  // A stroke finished after the easel moved stays on the drawing it was drawn on.
  const late = `late${rid()}`;
  b.send({ t: 'draw.stroke', sk: late, c: '#0000ff', w: 14, e: false, p: [30, 30, 40, 40], pg: two });
  assert.equal((await a.next((m) => m.t === 'draw.stroke' && m.stroke.id === late)).pg, two);
  b.send({ t: 'draw.state' });
  assert.equal((await b.next((m) => m.t === 'draw.state' && !m.why)).strokes.some((s) => s.id === late), false);
  b.send({ t: 'draw.open', page: 999999 }); // (b: moving the easel is limited to a few at a time, and a has moved it a lot)
  assert.equal((await b.next((m) => m.t === 'error' && m.re === 'draw.open')).code, 'no_page');
  // Take two down, put it back.
  fresh();
  b.send({ t: 'draw.pin', page: two, on: false });
  board = (await a.next((m) => m.t === 'draw.board')).board;
  assert.deepEqual([Boolean(board.find((p) => p.id === two).downAt), board.find((p) => p.id === two).downBy], [true, b.uid]);
  a.send({ t: 'draw.gallery' });
  assert.equal((await a.next((m) => m.t === 'draw.gallery')).gallery.some((d) => d.page === two), false);
  fresh();
  b.send({ t: 'draw.pin', page: two, on: true });
  board = (await a.next((m) => m.t === 'draw.board')).board;
  assert.equal(board.find((p) => p.id === two).downAt, undefined);
  // Saving one again: Space's gallery hangs only its newest picture.
  const s3 = `three${rid()}`;
  a.send({ t: 'draw.stroke', sk: s3, c: '#00ff00', w: 32, e: false, p: [700, 700, 900, 900] });
  await b.next((m) => m.t === 'draw.stroke' && m.stroke.id === s3);
  const again = await fetch(`${BASE}/api/drawing?${new URLSearchParams({ key: KEY, sid: a.ready.sid, ut: a.ready.uploadToken, page: String(one) })}`, { method: 'POST', body: png(2) });
  assert.equal(again.status, 200, await again.clone().text());
  const pic2 = (await b.next((m) => m.t === 'drawing' && m.drawing.page === one)).drawing;
  a.send({ t: 'draw.gallery' });
  const hung = (await a.next((m) => m.t === 'draw.gallery')).gallery.filter((d) => d.page === one);
  assert.deepEqual(hung.map((d) => d.id), [pic2.id]);
});

await test('drawing history: a wipe keeps the page first; look at a version; go back to it for everyone (and back again)', async () => {
  for (const c of [a, b]) c.inbox = c.inbox.filter((m) => !m.t.startsWith('draw') && m.t !== 'drawing');
  b.send({ t: 'draw.state' });
  const st = await b.next((m) => m.t === 'draw.state' && !m.why);
  const ids = st.strokes.map((s) => s.id);
  assert.ok(ids.length >= 2, 'the drawing from the test before');
  // (A stroke since its last save, so the page before the wipe isn't just that save.)
  const s4 = `four${rid()}`;
  a.send({ t: 'draw.stroke', sk: s4, c: '#000000', w: 14, e: false, p: [50, 50, 60, 60] });
  await b.next((m) => m.t === 'draw.stroke' && m.stroke.id === s4);
  ids.push(s4);
  b.send({ t: 'draw.wipe', l: 0, pg: st.canvas + 12345 });
  assert.equal((await b.next((m) => m.t === 'error' && m.re === 'draw.wipe')).code, 'stale_page', 'a wipe meant for another drawing does nothing');
  b.send({ t: 'draw.wipe', l: 0, pg: st.canvas });
  await a.next((m) => m.t === 'draw.wipe' && m.l === 0);
  a.send({ t: 'draw.history' });
  const h = await a.next((m) => m.t === 'draw.history');
  assert.equal(h.page, st.canvas);
  const kept = h.versions[0];
  assert.deepEqual([kept.why, kept.uid, kept.n, kept.now], ['wipe', b.uid, ids.length, undefined], 'the page as it was before the wipe');
  assert.ok(h.versions.some((v) => v.why === 'save' && v.media), 'saves are versions too, with their picture');
  a.send({ t: 'draw.version', id: kept.id });
  const v = await a.next((m) => m.t === 'draw.version');
  assert.deepEqual(v.strokes.map((s) => s.id), ids);
  a.send({ t: 'draw.version', id: 'nope' });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'draw.version')).code, 'no_version');
  // Go back: everyone on Draw gets the page as it was; it's changed since its last save.
  a.send({ t: 'draw.restore', id: kept.id });
  const back = await b.next((m) => m.t === 'draw.state' && m.why === 'restore');
  assert.deepEqual([back.by, back.at, back.strokes.map((s) => s.id)], [a.uid, kept.ts, ids]);
  assert.equal(back.board.find((p) => p.id === st.canvas).dirty, true);
  a.send({ t: 'draw.history' });
  const after = await a.next((m) => m.t === 'draw.history');
  assert.equal(after.versions[0].id, kept.id, 'a blank page is not kept as a version');
  assert.equal(after.versions[0].now, true, "and that version is what's there now");
  // A version of another drawing can't be put on this one. (b moves the easel: a has moved it a lot.)
  b.send({ t: 'draw.new', from: st.canvas });
  await a.next((m) => m.t === 'draw.state' && m.why === 'new');
  a.send({ t: 'draw.restore', id: kept.id });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'draw.restore')).code, 'stale_page');
});

await test('space: moves reach others on the space view; newcomers get everyone’s spot', async () => {
  a.send({ t: 'view', view: 'space' });
  b.send({ t: 'view', view: 'space' });
  await a.next((m) => m.t === 'view' && m.sid === b.ready.sid && m.view === 'space');
  a.send({ t: 'space.move', x: 640.4, y: 99999, d: 1.5 });
  const pos = await b.next((m) => m.t === 'space.pos');
  assert.deepEqual([pos.sid, pos.x, pos.y, pos.d], [a.ready.sid, 640, 1600, 1.5]);
  b.send({ t: 'space.state' });
  const st = await b.next((m) => m.t === 'space.state');
  assert.ok(st.players.some((p) => p.sid === a.ready.sid && p.x === 640));
  a.send({ t: 'view', view: null });
  b.send({ t: 'view', view: null });
});

// ── Reactions, Space memory, security ──────────────────────────────────
await test('reactions: add, see who, remove; only real emojis', async () => {
  a.send({ t: 'send', channelId: 'general', body: 'react to me', nonce: 'rx' });
  const m = (await a.next((x) => x.t === 'message' && x.nonce === 'rx')).message;
  b.send({ t: 'react', id: m.id, emoji: '🔥', on: true });
  const r = await a.next((x) => x.t === 'reaction' && x.messageId === m.id);
  assert.deepEqual([r.emoji, r.uid, r.on, r.channelId], ['🔥', b.uid, true, 'general']);
  a.send({ t: 'react', id: m.id, emoji: `<:${emojiName}:${emoji.id}>`, on: true });
  await b.next((x) => x.t === 'reaction' && x.uid === a.uid);
  a.send({ t: 'history', channelId: 'general', limit: 3 });
  const h = await a.next((x) => x.t === 'history');
  const got = h.messages.find((x) => x.id === m.id).reactions;
  assert.deepEqual(got.map((x) => [x.emoji, x.uids]), [['🔥', [b.uid]], [`<:${emojiName}:${emoji.id}>`, [a.uid]]]);
  b.send({ t: 'react', id: m.id, emoji: '🔥', on: false });
  assert.equal((await a.next((x) => x.t === 'reaction' && x.uid === b.uid)).on, false);
  for (const bad of ['lol', '<img src=x>', '🔥'.repeat(20)]) {
    b.send({ t: 'react', id: m.id, emoji: bad, on: true });
    assert.equal((await b.next((x) => x.t === 'error')).code, 'bad_emoji', bad);
  }
});

await test('space emotes: relayed to everyone on Space; only the set ones', async () => {
  a.send({ t: 'view', view: 'space' });
  b.send({ t: 'view', view: 'space' });
  await new Promise((r) => setTimeout(r, 200));
  a.send({ t: 'space.emote', e: '🎉' });
  assert.equal((await b.next((m) => m.t === 'space.emote')).e, '🎉');
  a.send({ t: 'space.emote', e: '💩' });
  assert.equal((await a.next((m) => m.t === 'error' && m.re === 'space.emote')).code, 'bad_emoji');
  a.send({ t: 'view', view: null });
  b.send({ t: 'view', view: null });
});

await test('space remembers where you were and what you look like', async () => {
  a.send({ t: 'view', view: 'space' });
  a.send({ t: 'space.move', x: 777, y: 555, d: 0.5 });
  a.send({ t: 'profile', look: '🐸' });
  assert.equal((await b.next((m) => m.t === 'user' && m.user.id === a.uid && m.user.look === '🐸')).user.look, '🐸');
  a.send({ t: 'profile', look: 'not an emoji' });
  assert.equal((await a.next((m) => m.t === 'error')).code, 'bad_emoji');
  a.send({ t: 'view', view: null });
  await new Promise((r) => setTimeout(r, 300));
  const a3 = new Client(ALICE);
  a3.token = a.token;
  await a3.open();
  await a3.hello();
  a3.send({ t: 'view', view: 'space' });
  a3.send({ t: 'space.state' });
  const st = await a3.next((m) => m.t === 'space.state');
  assert.deepEqual(st.me, { x: 777, y: 555, d: 0.5 });
  a3.close();
});

await test('security: key in header works, key in URL still works, headers lock the page down', async () => {
  const config = await fetch(`${BASE}/api/config`, { headers: { 'X-Yap-Key': KEY } });
  assert.equal(config.status, 200);
  assert.ok((await config.json()).links.some((l) => l.view === 'board'));
  if (KEY) assert.equal((await fetch(`${BASE}/api/config`, { headers: { 'X-Yap-Key': 'nope' } })).status, 401);
  const legacy = await new Client(`Query ${RUN}`).open(KEY, { query: true });
  legacy.close();
  const page = await fetch(`${BASE}/`);
  // Only Yap's own scripts; WebAssembly may compile (RNNoise), but no inline scripts and no eval.
  const pageCsp = page.headers.get('content-security-policy') ?? '';
  assert.match(pageCsp, /script-src 'self'( 'wasm-unsafe-eval')?(;|$)/);
  assert.doesNotMatch(pageCsp.match(/script-src[^;]*/)[0], /'unsafe-inline'|'unsafe-eval'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  // Permissions-Policy: what Yap's features need (voice, screen sharing) and nothing more.
  const policy = Object.fromEntries((page.headers.get('permissions-policy') ?? '').split(',').map((p) => p.trim().split('=')));
  assert.deepEqual([policy.microphone, policy['display-capture']], ['(self)', '(self)'], 'voice and screen sharing allowed');
  for (const off of ['camera', 'geolocation', 'payment', 'usb']) assert.equal(policy[off], '()', `${off} off`);
  const board = await fetch(`${BASE}/board`);
  const csp = board.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self' 'sha256-/);
  assert.doesNotMatch(csp, /unsafe-inline'[^;]*script|script-src[^;]*unsafe-inline/);
});

// ── Voice signaling ─────────────────────────────────────────────────────
await test('voice join/state/leave are broadcast to everyone', async () => {
  a.send({ t: 'voice.join', channelId: 'lounge' });
  const self = await a.next((m) => m.t === 'voice' && m.sid === a.ready.sid);
  assert.equal(self.channelId, 'lounge');
  const seen = await b.next((m) => m.t === 'voice' && m.sid === a.ready.sid);
  assert.equal(seen.channelId, 'lounge');
  a.send({ t: 'voice.state', muted: true, deafened: false });
  assert.equal((await b.next((m) => m.t === 'voice' && m.sid === a.ready.sid)).muted, true);
  b.send({ t: 'voice.join', channelId: 'text-is-not-voice' });
  assert.equal((await b.next((m) => m.t === 'error')).code, 'no_channel');
});

await test('mute/deafen from someone not in voice is ignored (it would reveal their session)', async () => {
  const aboutB = (m) => (m.t === 'voice' && m.sid === b.ready.sid) || (m.t === 'session.join' && m.session.sid === b.ready.sid);
  a.inbox = a.inbox.filter((m) => !aboutB(m));
  b.send({ t: 'voice.state', muted: true, deafened: true });
  await assert.rejects(a.next(aboutB, 400), 'nothing is announced');
});

await test('signals are relayed to exactly the target session', async () => {
  b.send({ t: 'voice.join', channelId: 'lounge' });
  await a.next((m) => m.t === 'voice' && m.sid === b.ready.sid);
  b.send({ t: 'signal', to: a.ready.sid, data: { sdp: { type: 'offer', sdp: 'v=0' } } });
  const s = await a.next((m) => m.t === 'signal');
  assert.equal(s.from, b.ready.sid);
  assert.deepEqual(s.data, { sdp: { type: 'offer', sdp: 'v=0' } });
  b.send({ t: 'signal', to: 'nobody', data: {} });
  assert.equal((await b.next((m) => m.t === 'error')).code, 'no_peer');
});

await test('signals only reach someone in your voice channel', async () => {
  const c = await new Client(`Caller ${RUN}`).open();
  await c.hello();
  c.send({ t: 'signal', to: a.ready.sid, data: { sdp: { type: 'offer', sdp: 'v=0' } } });
  assert.equal((await c.next((m) => m.t === 'error' && m.re === 'signal')).code, 'no_peer', 'not in voice');
  c.send({ t: 'voice.join', channelId: 'gaming' });
  await c.next((m) => m.t === 'voice' && m.sid === c.ready.sid && m.channelId === 'gaming');
  c.send({ t: 'signal', to: a.ready.sid, data: { candidate: {} } });
  assert.equal((await c.next((m) => m.t === 'error' && m.re === 'signal')).code, 'no_peer', 'another channel');
  await assert.rejects(a.next((m) => m.t === 'signal' && m.from === c.ready.sid, 300), 'nothing got through');
  c.close();
});

await test('8 people joining a call at once: every offer, answer and ICE candidate gets through', async () => {
  const people = [];
  for (let i = 0; i < 8; i++) people.push(await new Client(`Eight ${i} ${RUN}`).open());
  await Promise.all(people.map((p) => p.hello()));
  for (const p of people) p.send({ t: 'voice.join', channelId: 'gaming' });
  await Promise.all(people.map((p) => p.next((m) => m.t === 'voice' && m.sid === p.ready.sid && m.channelId === 'gaming')));
  // Each to each of the other 7, as fast as it can: an SDP and 15 ICE candidates (a busy network's worth).
  for (const p of people) {
    for (const q of people) {
      if (q === p) continue;
      p.send({ t: 'signal', to: q.ready.sid, data: { sdp: { type: 'offer', sdp: `v=0 ${'x'.repeat(4000)}` } } });
      for (let k = 0; k < 15; k++) p.send({ t: 'signal', to: q.ready.sid, data: { candidate: { candidate: `candidate:${k} 1 udp 2122260223 192.168.1.${k} 5${k}000 typ host`, sdpMid: '0' } } });
    }
  }
  const per = 7 * 16;
  const until = Date.now() + 8000;
  const got = () => people.map((p) => p.inbox.filter((m) => m.t === 'signal').length);
  while (got().some((n) => n < per) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(got(), people.map(() => per), 'everyone got all 112');
  assert.ok(!people.some((p) => p.inbox.some((m) => m.t === 'error')), 'no errors');
  for (const p of people) p.close();
});

await test('switching channels leaves the old one first', async () => {
  b.send({ t: 'voice.join', channelId: 'gaming' });
  const leave = await a.next((m) => m.t === 'voice' && m.sid === b.ready.sid);
  assert.equal(leave.channelId, null);
  const join = await a.next((m) => m.t === 'voice' && m.sid === b.ready.sid);
  assert.equal(join.channelId, 'gaming');
});

await test('disconnect clears voice and announces leave', async () => {
  a.close();
  const v = await b.next((m) => m.t === 'voice' && m.sid === a.ready.sid);
  assert.equal(v.channelId, null);
  const l = await b.next((m) => m.t === 'session.leave' && m.sid === a.ready.sid);
  assert.equal(l.sid, a.ready.sid);
});

await test('reconnecting user gets a fresh session and the same identity', async () => {
  const a2 = new Client(ALICE);
  a2.token = a.token;
  await a2.open();
  const ready = await a2.hello();
  assert.notEqual(ready.sid, a.ready.sid);
  assert.ok(!ready.sessions.some((s) => s.sid === a.ready.sid), 'old session is gone');
  a2.close();
});

b.close();

// ── Keeping calls across reconnects (PROTOCOL.md › Voice) ────────────────
{
  const X = `Xia ${RUN}`;
  const x1 = await new Client(X).open();
  await x1.hello();
  const y = await new Client(`Yan ${RUN}`).open();
  await y.hello();
  const voiceOf = (c, sid, pred = () => true) => c.next((m) => m.t === 'voice' && m.sid === sid && pred(m));
  let x2;

  await test('voice resume: ready carries a resume key; capable sessions say so; a dropped socket is "lost"', async () => {
    assert.match(x1.ready.resumeKey, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(x1.ready.resumeKey, y.ready.resumeKey);
    x1.send({ t: 'voice.join', channelId: 'lounge', resume: true });
    const seen = await voiceOf(y, x1.ready.sid);
    assert.equal(seen.channelId, 'lounge');
    assert.equal(seen.resume, true);
    assert.equal(seen.prev, undefined);
    y.send({ t: 'voice.join', channelId: 'lounge' }); // an older client: no resume
    const legacy = await voiceOf(x1, y.ready.sid);
    assert.equal(legacy.resume, undefined);
    x1.close();
    const lost = await voiceOf(y, x1.ready.sid);
    assert.equal(lost.channelId, null);
    assert.equal(lost.lost, true, 'a socket that closed in voice is marked lost');
    await y.next((m) => m.t === 'session.leave' && m.sid === x1.ready.sid);
  });

  await test('voice resume: the same person continues the call with prev + proof; later joiners see prev too', async () => {
    x2 = new Client(X);
    x2.token = x1.token;
    await x2.open();
    await x2.hello();
    x2.send({ t: 'voice.join', channelId: 'lounge', resume: true, prev: x1.ready.sid, proof: x1.ready.resumeKey });
    const echo = await voiceOf(x2, x2.ready.sid);
    assert.equal(echo.prev, x1.ready.sid, 'your own echo says the handover was accepted');
    const seen = await voiceOf(y, x2.ready.sid);
    assert.equal(seen.channelId, 'lounge');
    assert.equal(seen.prev, x1.ready.sid);
    assert.equal(seen.resume, true);
    const late = await new Client(`Lou ${RUN}`).open();
    const ready = await late.hello();
    const s = ready.sessions.find((v) => v.sid === x2.ready.sid);
    assert.equal(s.voice.prev, x1.ready.sid);
    assert.equal(s.voice.resume, true);
    late.close();
  });

  await test("voice resume: another account's session is refused, even with that session's own key", async () => {
    const z = await new Client(`Zed ${RUN}`).open();
    await z.hello();
    // x1's key is only good for x1's own account: Zed can't take over Xia's call.
    z.send({ t: 'voice.join', channelId: 'lounge', resume: true, prev: x1.ready.sid, proof: x1.ready.resumeKey });
    const echo = await voiceOf(z, z.ready.sid);
    assert.equal(echo.channelId, 'lounge');
    assert.equal(echo.prev, undefined, 'joined, but not as a continuation');
    assert.equal((await voiceOf(y, z.ready.sid)).prev, undefined);
    z.send({ t: 'voice.leave' });
    await voiceOf(z, z.ready.sid, (m) => m.channelId === null);
    // A live session of someone else, with Zed's own key, or junk: refused, and nobody is kicked.
    for (const [prev, proof] of [[x2.ready.sid, z.ready.resumeKey], [x2.ready.sid, 'x'.repeat(43)], ['not-a-sid', z.ready.resumeKey], [x2.ready.sid, 42]]) {
      z.send({ t: 'voice.join', channelId: 'lounge', resume: true, prev, proof });
      assert.equal((await voiceOf(z, z.ready.sid)).prev, undefined);
      z.send({ t: 'voice.leave' });
      await voiceOf(z, z.ready.sid, (m) => m.channelId === null);
    }
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!y.inbox.some((m) => m.t === 'voice' && m.sid === x2.ready.sid && m.channelId === null), 'Xia is still in the call');
    assert.equal(x2.ws.readyState, WebSocket.OPEN);
    z.close();
  });

  await test('voice resume: a half-dead old session is closed after the handover is announced', async () => {
    const x3 = new Client(X);
    x3.token = x2.token;
    await x3.open();
    await x3.hello();
    const order = [];
    y.ws.addEventListener('message', (e) => {
      const m = e.data === 'pong' ? null : JSON.parse(e.data);
      if (m?.t === 'voice' || m?.t === 'session.leave') order.push(`${m.t}:${m.sid}:${m.channelId ?? ''}`);
    });
    const closed = new Promise((resolve) => x2.ws.addEventListener('close', (e) => resolve(e.code), { once: true }));
    x3.send({ t: 'voice.join', channelId: 'lounge', resume: true, prev: x2.ready.sid, proof: x2.ready.resumeKey });
    const resumed = await voiceOf(y, x3.ready.sid);
    assert.equal(resumed.prev, x2.ready.sid);
    const gone = await voiceOf(y, x2.ready.sid);
    assert.equal(gone.channelId, null);
    await y.next((m) => m.t === 'session.leave' && m.sid === x2.ready.sid);
    assert.deepEqual(order, [`voice:${x3.ready.sid}:lounge`, `voice:${x2.ready.sid}:`, `session.leave:${x2.ready.sid}:`], 'resume first, then the old one leaves');
    assert.equal(await closed, 4000);
    // A deliberate leave is not "lost", and clears resume/prev.
    x3.send({ t: 'voice.leave' });
    const left = await voiceOf(y, x3.ready.sid);
    assert.equal(left.channelId, null);
    assert.equal(left.lost, undefined);
    x3.send({ t: 'voice.join', channelId: 'lounge' });
    const plain = await voiceOf(y, x3.ready.sid);
    assert.equal(plain.prev, undefined);
    assert.equal(plain.resume, undefined);
    x3.close();
  });
  y.close();
}

if (ADMIN) {
  await test('admin merge: duplicate account reads as the real one; unmerge reverses', async () => {
    const auth = { headers: { Authorization: `Bearer ${ADMIN}` } };
    const real = await new Client(`Real ${RUN}`).open();
    await real.hello();
    real.send({ t: 'send', channelId: 'general', body: 'from the real account', nonce: 'r1' });
    await real.next((m) => m.t === 'message' && m.nonce === 'r1');
    const dup = await new Client(`Dup ${RUN}`).open();
    await dup.hello();
    dup.send({ t: 'send', channelId: 'general', body: 'from the duplicate', nonce: 'd1' });
    const dupMsg = (await dup.next((m) => m.t === 'message' && m.nonce === 'd1')).message;
    const dupEmoji = (await (await upload(png(), `dup_${rid()}`, dup.ready.sid, KEY, 'image/png', dup.ready.uploadToken)).json()).emoji;

    const slot = Math.floor(Date.now() / 1_800_000);
    for (const [who, slots] of [[real, [slot + 2, slot + 3]], [dup, [slot + 3, slot + 9]]]) {
      who.send({ t: 'when.set', slots });
      await who.next((m) => m.t === 'when' && m.uid === who.uid);
    }

    const merged = await (await fetch(`${BASE}/api/admin/merge-users?from=${dup.uid}&into=${real.uid}`, { method: 'POST', ...auth })).json();
    assert.equal(merged.ok, true, JSON.stringify(merged));
    await new Promise((r) => setTimeout(r, 300)); // everyone got bounced to reconnect

    const again = await new Client(`Dup ${RUN}`);
    again.token = dup.token;
    await again.open();
    const ready = await again.hello();
    assert.equal(ready.uid, real.uid, 'old device is told its canonical id');
    assert.ok(!ready.users.some((u) => u.id === dup.uid), 'duplicate gone from the member list');
    assert.equal(ready.emojis.find((e) => e.id === dupEmoji.id)?.uid, real.uid, "the duplicate's emoji reads as the real account's too");
    again.send({ t: 'history', channelId: 'general', limit: 10 });
    const h = await again.next((m) => m.t === 'history');
    assert.equal(h.messages.find((m) => m.id === dupMsg.id).uid, real.uid, "duplicate's messages now read as the real account");
    const free = async () => {
      again.send({ t: 'when.get' });
      return (await again.next((m) => m.t === 'when.all')).people.filter((p) => p.uid === real.uid || p.uid === dup.uid);
    };
    assert.deepEqual(await free(), [{ uid: real.uid, slots: [slot + 2, slot + 3, slot + 9] }], "one person in When's good, with both accounts' times");
    again.send({ t: 'when.set', slots: [] });
    await again.next((m) => m.t === 'when' && m.uid === real.uid);
    assert.deepEqual(await free(), [], 'clearing clears both');
    again.send({ t: 'delete', id: dupMsg.id });
    assert.equal((await again.next((m) => m.t === 'deleted')).id, dupMsg.id, 'and the real account can delete them');

    // The merged account's devices are the real one's: listed, and signed out with the rest.
    const dup2 = await new Client(`Dup ${RUN}`);
    dup2.token = dup.token;
    const here = new Client(`Real ${RUN}`);
    here.token = real.token;
    await here.open();
    await here.hello();
    here.send({ t: 'account.devices' });
    assert.equal((await here.next((m) => m.t === 'devices')).devices.length, 2, 'both devices are listed');
    const cut = new Promise((r) => again.ws.addEventListener('close', (e) => r(e.code), { once: true }));
    here.send({ t: 'account.signoutOthers' });
    assert.equal((await here.next((m) => m.t === 'devices')).devices.length, 1);
    assert.equal(await cut, 4001, "the merged account's device is signed out");
    await dup2.open();
    dup2.send({ t: 'hello', v: 1, token: dup.token, client: 'test' });
    assert.equal((await dup2.next((m) => m.t === 'error')).code, 'bad_token', 'for good');
    here.close();

    const un = await (await fetch(`${BASE}/api/admin/unmerge-user?alias=${dup.uid}`, { method: 'POST', ...auth })).json();
    assert.equal(un.ok, true);
    await new Promise((r) => setTimeout(r, 300));
    const back = await new Client(`Dup ${RUN}`).open();
    back.send({ t: 'hello', v: 1, login: { name: `Dup ${RUN}`, pin: TEST_PASSWORD }, client: 'test' });
    assert.equal((await back.next((m) => m.t === 'ready')).uid, dup.uid, 'unmerged: own id again');
    back.close();
  });
}

// ── Extras (v0.36): PROTOCOL.md › Extras ────────────────────────────────
const sendErr = async (who, re) => (await who.next((m) => m.t === 'error' && m.re === re)).code;
/** A mono 16-bit WAV: `ms` of a 440 Hz sine at amplitude `amp` (0–1). */
function wav(ms = 800, amp = 0.9, rate = 24000) {
  const n = Math.round((rate * ms) / 1000);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * 440) / rate) * amp * 32767), 44 + i * 2);
  return buf;
}
const postTo = (path, who, body, params = {}) =>
  fetch(`${BASE}${path}?${new URLSearchParams({ sid: who.ready.sid, ut: who.ready.uploadToken, ...params })}`, { method: 'POST', headers: { 'X-Yap-Key': KEY }, body });
const erased = async (id) => {
  let status = 200;
  for (let i = 0; i < 20 && status === 200; i++) {
    await pause(100);
    status = (await fetch(`${BASE}/media/${id}?fresh=${rid()}`)).status;
  }
  return status === 404;
};

// a and b closed above: the same two accounts, reconnected.
const reconnect = async (old) => {
  const c = new Client(old.name);
  c.token = old.token;
  await c.open();
  await c.hello();
  return c;
};
const A = await reconnect(a);
const B = await reconnect(b);
// Names may have changed in the tests above.
const nameOf = (c) => c.ready.users.find((u) => u.id === c.uid).name;

await pause(1500);
await test('polls: 2–10 distinct options, one vote each (change / take back), everyone sees, history carries votes, delete erases them', async () => {
  A.send({ t: 'send', channelId: 'general', body: 'Pizza or tacos?', poll: { options: ['pizza'] } });
  assert.equal(await sendErr(A, 'send'), 'bad_poll');
  A.send({ t: 'send', channelId: 'general', body: 'Pizza or tacos?', poll: { options: ['Pizza', 'pizza'] } });
  assert.equal(await sendErr(A, 'send'), 'bad_poll', 'no duplicates');
  A.send({ t: 'send', channelId: `p_${A.uid}`, body: 'just me?', poll: { options: ['yes', 'no'] } });
  assert.equal(await sendErr(A, 'send'), 'bad_poll', 'not in a Personal space');
  A.send({ t: 'send', channelId: 'general', body: 'Pizza or tacos?', poll: { options: ['pizza', 'tacos', 'both'] }, nonce: 'poll1' });
  const poll = (await A.next((m) => m.t === 'message' && m.nonce === 'poll1')).message;
  assert.deepEqual(poll.poll, { options: ['pizza', 'tacos', 'both'], votes: [[], [], []] });
  await B.next((m) => m.t === 'message' && m.message.id === poll.id);
  const votes = async () => (await A.next((m) => m.t === 'poll' && m.id === poll.id)).votes;
  B.send({ t: 'poll.vote', id: poll.id, option: 1 });
  assert.deepEqual(await votes(), [[], [B.uid], []]);
  B.send({ t: 'poll.vote', id: poll.id, option: 2 });
  assert.deepEqual(await votes(), [[], [], [B.uid]], 'changing moves your vote');
  A.send({ t: 'poll.vote', id: poll.id, option: 2 });
  assert.deepEqual(await votes(), [[], [], [B.uid, A.uid]]);
  B.send({ t: 'poll.vote', id: poll.id, option: null });
  assert.deepEqual(await votes(), [[], [], [A.uid]], 'null takes it back');
  A.send({ t: 'poll.vote', id: poll.id, option: 7 });
  assert.equal(await sendErr(A, 'poll.vote'), 'bad_poll');
  A.send({ t: 'edit', id: poll.id, body: 'x'.repeat(301) });
  assert.equal(await sendErr(A, 'edit'), 'bad_poll', 'an edited question keeps the limit');
  B.send({ t: 'history', channelId: 'general', limit: 5 });
  assert.deepEqual((await B.next((m) => m.t === 'history')).messages.find((m) => m.id === poll.id).poll.votes, [[], [], [A.uid]]);
  A.send({ t: 'delete', id: poll.id });
  await B.next((m) => m.t === 'deleted' && m.id === poll.id);
  if (ADMIN) {
    const dump = await (await admin('/api/admin/export?after=0')).json();
    assert.ok(!dump.pollVotes.some((v) => v.message_id === poll.id), 'votes erased');
    assert.equal(dump.messages.find((m) => m.id === poll.id).poll, undefined, 'options erased');
  }
});

await pause(1500);
await test('/roll and /flip: rolled by the server; bad specs refused; a roll can’t be edited', async () => {
  const say = async (body, nonce) => {
    A.send({ t: 'send', channelId: 'general', body, nonce });
    return (await A.next((m) => m.t === 'message' && m.nonce === nonce)).message;
  };
  const hundred = await say('/roll', 'd1');
  assert.equal(hundred.roll.kind, 'roll');
  assert.ok(hundred.roll.total >= 1 && hundred.roll.total <= 100);
  assert.equal(hundred.body, `🎲 1–100: ${hundred.roll.total}`);
  const dice = await say('/roll 2d6+3', 'd2');
  assert.equal(dice.roll.rolls.length, 2);
  assert.ok(dice.roll.rolls.every((r) => r >= 1 && r <= 6));
  assert.equal(dice.roll.total, dice.roll.rolls[0] + dice.roll.rolls[1] + 3);
  assert.equal(dice.body, `🎲 2d6+3: ${dice.roll.rolls[0]} + ${dice.roll.rolls[1]} + 3 = ${dice.roll.total}`);
  const coin = await say('/flip', 'd3');
  assert.ok(['🪙 Heads', '🪙 Tails'].includes(coin.body));
  assert.deepEqual([coin.roll.kind, coin.roll.spec], ['flip', 'coin']);
  await pause(1200);
  const twenty = await say('/ROLL 20', 'd4');
  assert.ok(twenty.roll.total >= 1 && twenty.roll.total <= 20);
  const plain = await say('/roll the dice later', 'd5');
  assert.equal(plain.roll, undefined, 'a sentence is just a message');
  A.send({ t: 'send', channelId: 'general', body: '/roll 99d6' });
  assert.equal(await sendErr(A, 'send'), 'bad_roll');
  A.send({ t: 'send', channelId: 'general', body: '/roll banana' });
  assert.equal(await sendErr(A, 'send'), 'bad_roll');
  A.send({ t: 'edit', id: hundred.id, body: '🎲 1–100: 100' });
  assert.equal(await sendErr(A, 'edit'), 'forbidden', 'no faking a roll afterwards');
  B.send({ t: 'history', channelId: 'general', limit: 8 });
  assert.deepEqual((await B.next((m) => m.t === 'history')).messages.find((m) => m.id === dice.id).roll, dice.roll);
});

await pause(1500);
await test('away messages: everyone sees them; mentioning someone away tells only you, once; checked; cleared. Join chimes', async () => {
  A.send({ t: 'profile', away: { text: 'at work til 6', until: null } });
  const set = (await B.next((m) => m.t === 'user' && m.user.id === A.uid && m.user.away)).user.away;
  assert.deepEqual([set.text, set.until, typeof set.since], ['at work til 6', null, 'number']);
  B.send({ t: 'send', channelId: 'general', body: `@${nameOf(A)} you around?`, nonce: 'aw1' });
  await B.next((m) => m.t === 'message' && m.nonce === 'aw1');
  const note = await B.next((m) => m.t === 'away' && m.uid === A.uid);
  assert.deepEqual([note.text, note.until], ['at work til 6', null]);
  B.send({ t: 'send', channelId: 'general', body: `@${nameOf(A)} hello?`, nonce: 'aw2' });
  await B.next((m) => m.t === 'message' && m.nonce === 'aw2');
  await pause(300);
  assert.ok(!B.inbox.some((m) => m.t === 'away'), 'once per person per 10 minutes');
  assert.ok(!A.inbox.some((m) => m.t === 'away'), 'only the one who mentioned hears it');
  A.send({ t: 'profile', away: { text: 'nap', until: Date.now() - 1000 } });
  assert.equal(await sendErr(A, 'profile'), 'bad_away');
  A.send({ t: 'profile', away: { text: '   ', until: null } });
  assert.equal(await sendErr(A, 'profile'), 'bad_away');
  // 80 characters to a person, 81 to the server: the emoji at the cut goes whole.
  A.send({ t: 'profile', away: { text: `${'z'.repeat(79)}🦊`, until: null } });
  assert.equal((await B.next((m) => m.t === 'user' && m.user.id === A.uid && m.user.away?.text.startsWith('zz'))).user.away.text, 'z'.repeat(79));
  A.send({ t: 'profile', away: null });
  assert.equal((await B.next((m) => m.t === 'user' && m.user.id === A.uid && !m.user.away)).user.away, undefined);
  A.send({ t: 'profile', chime: 'tada' });
  assert.equal((await B.next((m) => m.t === 'user' && m.user.id === A.uid && m.user.chime)).user.chime, 'tada');
  A.send({ t: 'profile', chime: 'kazoo' });
  assert.equal(await sendErr(A, 'profile'), 'bad_chime');
  A.send({ t: 'profile', chime: null });
  assert.equal((await B.next((m) => m.t === 'user' && m.user.id === A.uid && !m.user.chime)).user.chime, undefined);
});

await test('a profile change with one bad field changes nothing (and tells nobody)', async () => {
  const before = B.ready.users.find((u) => u.id === A.uid) ?? { name: nameOf(A) };
  A.send({ t: 'profile', name: `Renamed ${RUN}`, color: '#123456', away: { text: '   ', until: null } });
  assert.equal(await sendErr(A, 'profile'), 'bad_away');
  A.send({ t: 'profile', name: `Renamed ${RUN}`, color: '#123456', chime: 'kazoo' });
  assert.equal(await sendErr(A, 'profile'), 'bad_chime');
  A.send({ t: 'profile', look: '🦊' });
  const now = (await B.next((m) => m.t === 'user' && m.user.id === A.uid && m.user.look === '🦊')).user;
  assert.deepEqual([now.name, now.color], [nameOf(A), before.color ?? now.color], 'neither the name nor the colour was saved');
  assert.notEqual(now.color, '#123456');
});

await test('soundboard: only checked WAVs, loudness capped; plays reach your voice channel only; rate limited; chimes; delete', async () => {
  assert.equal((await postTo('/api/sound', A, png(), { name: 'nope' })).status, 415, 'not a WAV');
  assert.equal((await postTo('/api/sound', A, wav(6000), { name: 'long' })).status, 415, 'over 5 s');
  assert.equal((await postTo('/api/sound', A, wav(500, 0), { name: 'shh' })).status, 415, 'silent');
  const res = await postTo('/api/sound', A, wav(800, 0.95), { name: 'Airhorn', emoji: '📯' });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  const sound = body.sound;
  assert.deepEqual([sound.kind, sound.name, sound.emoji, sound.uid], ['board', 'Airhorn', '📯', A.uid]);
  assert.ok(sound.gain > 0.3 && sound.gain < 0.45, `a loud clip is turned down (gain ${sound.gain})`);
  assert.ok(Math.abs(sound.ms - 800) < 5);
  await B.next((m) => m.t === 'sound.added' && m.sound.id === sound.id);
  assert.equal((await fetch(`${BASE}/media/${sound.media}`)).headers.get('content-type'), 'audio/wav');
  A.send({ t: 'sound.play', id: sound.id });
  assert.equal(await sendErr(A, 'sound.play'), 'not_in_voice');
  A.send({ t: 'voice.join', channelId: 'lounge' });
  await A.next((m) => m.t === 'voice' && m.sid === A.ready.sid && m.channelId === 'lounge');
  A.send({ t: 'sound.play', id: sound.id });
  assert.equal((await A.next((m) => m.t === 'sound' && m.id === sound.id)).uid, A.uid);
  await pause(300);
  assert.ok(!B.inbox.some((m) => m.t === 'sound'), 'not in voice: hears nothing');
  B.send({ t: 'voice.join', channelId: 'lounge' });
  await B.next((m) => m.t === 'voice' && m.sid === B.ready.sid && m.channelId === 'lounge');
  A.send({ t: 'sound.play', id: sound.id });
  assert.equal((await B.next((m) => m.t === 'sound' && m.id === sound.id)).sid, A.ready.sid);
  A.send({ t: 'sound.play', id: sound.id });
  assert.equal(await sendErr(A, 'sound.play'), 'slow_down', '2 burst, then 1 per 3 s');
  // Your own join chime: ≤ 2 s, named after you, becomes your chime.
  assert.equal((await postTo('/api/sound', A, wav(2600, 0.5), { kind: 'chime' })).status, 415);
  const chime = (await (await postTo('/api/sound', A, wav(1500, 0.3), { kind: 'chime' })).json()).sound;
  assert.deepEqual([chime.kind, chime.name], ['chime', nameOf(A)]);
  assert.equal((await B.next((m) => m.t === 'user' && m.user.id === A.uid && m.user.chime)).user.chime, `s:${chime.id}`);
  B.send({ t: 'profile', chime: `s:${chime.id}` });
  assert.equal(await sendErr(B, 'profile'), 'bad_chime', "someone else's chime isn't yours to use");
  const again = await new Client(ALICE).open();
  again.token = A.token;
  const fresh = await again.hello();
  assert.ok(fresh.sounds.some((s) => s.id === sound.id) && fresh.sounds.some((s) => s.id === chime.id), 'ready.sounds');
  again.close();
  B.send({ t: 'sound.delete', id: sound.id });
  assert.equal(await sendErr(B, 'sound.delete'), 'forbidden');
  A.send({ t: 'sound.delete', id: sound.id });
  await B.next((m) => m.t === 'sound.deleted' && m.id === sound.id);
  A.send({ t: 'voice.leave' });
  B.send({ t: 'voice.leave' });
  await B.next((m) => m.t === 'voice' && m.sid === B.ready.sid && m.channelId === null);
  A.send({ t: 'profile', chime: null });
});

await pause(1500);
await test('doodle reactions: small PNG/GIF only; one each per message (a new one replaces yours); removing erases it', async () => {
  const big = Buffer.from(PNG_1PX);
  big.writeUInt32BE(300, 16);
  assert.equal((await postTo('/api/doodle', B, big)).status, 400, 'too many pixels');
  assert.equal((await postTo('/api/doodle', B, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]))).status, 415, 'JPEG is not a doodle');
  A.send({ t: 'send', channelId: 'general', body: 'draw me a reaction', nonce: 'dd1' });
  const m = (await A.next((x) => x.t === 'message' && x.nonce === 'dd1')).message;
  const first = (await (await postTo('/api/doodle', B, png())).json()).id;
  B.send({ t: 'react', id: m.id, emoji: `<d:${first}>`, on: true });
  await A.next((x) => x.t === 'reaction' && x.emoji === `<d:${first}>` && x.on);
  const second = (await (await postTo('/api/doodle', B, png())).json()).id;
  B.send({ t: 'react', id: m.id, emoji: `<d:${second}>`, on: true });
  await A.next((x) => x.t === 'reaction' && x.emoji === `<d:${first}>` && !x.on);
  await A.next((x) => x.t === 'reaction' && x.emoji === `<d:${second}>` && x.on);
  assert.ok(await erased(first), 'the replaced doodle is erased');
  B.send({ t: 'history', channelId: 'general', limit: 3 });
  assert.deepEqual((await B.next((x) => x.t === 'history')).messages.find((x) => x.id === m.id).reactions, [{ emoji: `<d:${second}>`, uids: [B.uid] }]);
  B.send({ t: 'react', id: m.id, emoji: `<d:${second}>`, on: false });
  await A.next((x) => x.t === 'reaction' && x.emoji === `<d:${second}>` && !x.on);
  assert.ok(await erased(second), 'a removed doodle is erased');
  B.send({ t: 'react', id: m.id, emoji: '<d:nothex>', on: true });
  assert.equal(await sendErr(B, 'react'), 'bad_emoji');
});

await pause(1500);
await test('media shelf: only pictures and GIFs, newest first; catch-up counts skip your own messages', async () => {
  A.send({ t: 'send', channelId: 'general', body: 'shelf: just words', nonce: 's0' });
  const words = (await A.next((x) => x.t === 'message' && x.nonce === 's0')).message;
  const up = await (await postTo('/api/image', A, png())).json();
  A.send({ t: 'send', channelId: 'general', body: 'shelf: a picture', image: { id: up.id, width: 1, height: 1 }, nonce: 's1' });
  const pic = (await A.next((x) => x.t === 'message' && x.nonce === 's1')).message;
  B.send({ t: 'shelf', channelId: 'general' });
  const shelf = await B.next((x) => x.t === 'shelf');
  assert.equal(shelf.items[0].id, pic.id);
  assert.ok(shelf.items.every((x) => x.image || x.gif), 'only pictures and GIFs');
  B.send({ t: 'shelf', channelId: `p_${A.uid}` });
  assert.equal(await sendErr(B, 'shelf'), 'no_channel');
  B.send({ t: 'unread.counts', since: { general: words.ts - 1, [`p_${A.uid}`]: 0, nope: 0 } });
  const { counts } = await B.next((x) => x.t === 'unread.counts');
  assert.deepEqual(Object.keys(counts), ['general']);
  assert.ok(counts.general.n >= 2);
  assert.deepEqual([counts.general.first.id, counts.general.first.uid, counts.general.first.body], [words.id, A.uid, 'shelf: just words']);
  A.send({ t: 'unread.counts', since: { general: words.ts - 1 } });
  assert.deepEqual((await A.next((x) => x.t === 'unread.counts')).counts.general, { n: 0, first: null, mentions: 0 }, 'your own messages are never unread');
});

await pause(1500);
await test('catch-up counts say how many of the new messages mention you: @you, @everyone, a reply to you (not code, not others)', async () => {
  A.send({ t: 'send', channelId: 'general', body: 'mention count: start', nonce: 'mc0' });
  const start = (await A.next((x) => x.t === 'message' && x.nonce === 'mc0')).message;
  const lines = [
    { body: `@${nameOf(A)} are you coming?` }, // mentions A
    { body: 'nothing for anyone here' },
    { body: 'heads up @everyone' }, // everyone
    { body: 'yes', replyTo: start.id }, // a reply to A
    { body: `\`@${nameOf(A)}\` in code doesn't count` },
    { body: `@${nameOf(B)} talking to myself` },
  ];
  for (const [i, line] of lines.entries()) {
    B.send({ t: 'send', channelId: 'general', nonce: `mc${i + 1}`, ...line });
    await B.next((x) => x.t === 'message' && x.nonce === `mc${i + 1}`);
  }
  A.send({ t: 'unread.counts', since: { general: start.ts } });
  const forA = (await A.next((x) => x.t === 'unread.counts')).counts.general;
  assert.equal(forA.n, lines.length);
  assert.equal(forA.mentions, 3, '@A, @everyone and the reply');
  B.send({ t: 'unread.counts', since: { general: start.ts - 1 } });
  const forB = (await B.next((x) => x.t === 'unread.counts')).counts.general;
  assert.deepEqual([forB.n, forB.mentions], [1, 0], 'only A\'s message is new for B, and it mentions nobody');
});

await pause(1500);
await test('quiet hours: checked, on every device; pushes held back (spoilers never shown); mentions let through when asked', async () => {
  B.send({ t: 'notify.quiet', quiet: { from: 0, to: 0, tz: 'Mars/Olympus', mentions: false } });
  assert.equal(await sendErr(B, 'notify.quiet'), 'bad_quiet');
  const until = Date.now() + 3_600_000;
  B.send({ t: 'notify.quiet', quiet: { from: 1380, to: 480, tz: 'Europe/Rome', mentions: false, until } });
  assert.deepEqual((await B.next((m) => m.t === 'notify' && m.quiet)).quiet, { from: 1380, to: 480, tz: 'Europe/Rome', mentions: false, until });
  const before = pushes.length;
  A.send({ t: 'send', channelId: 'general', body: `@${nameOf(B)} snoozed?`, nonce: 'qh1' });
  await A.next((m) => m.t === 'message' && m.nonce === 'qh1');
  await pause(700);
  assert.ok(!pushes.slice(before).some((p) => p.topic === bTopic), 'held back while snoozed');
  B.send({ t: 'notify.quiet', quiet: { from: 1380, to: 480, tz: 'Europe/Rome', mentions: true, until } });
  await B.next((m) => m.t === 'notify' && m.quiet?.mentions);
  A.send({ t: 'send', channelId: 'general', body: `@${nameOf(B)} the ending: ||he was a ghost||`, nonce: 'qh2' });
  const push = await pushFor(bTopic, (p) => p.message.includes('the ending'));
  assert.ok(push.message.includes('▒▒▒') && !push.message.includes('ghost'), `spoiler hidden: ${push.message}`);
  // A daily window around now (UTC), no snooze: held back again.
  const nowMin = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  B.send({ t: 'notify.quiet', quiet: { from: (nowMin + 1435) % 1440, to: (nowMin + 5) % 1440, tz: 'UTC', mentions: false } });
  await B.next((m) => m.t === 'notify' && m.quiet?.tz === 'UTC');
  const mark = pushes.length;
  A.send({ t: 'send', channelId: 'general', body: `@${nameOf(B)} night owl?`, nonce: 'qh3' });
  await A.next((m) => m.t === 'message' && m.nonce === 'qh3');
  await pause(700);
  assert.ok(!pushes.slice(mark).some((p) => p.topic === bTopic), 'held back inside the daily window');
  B.send({ t: 'notify.quiet', quiet: null });
  assert.equal((await B.next((m) => m.t === 'notify' && m.quiet === null)).quiet, null);
});

await test('hangs: checked; everyone sees; only the maker cancels; at the time everyone hears and the free people get one push', async () => {
  A.send({ t: 'hang.set', at: Date.now() - 1000, title: 'Too late' });
  assert.equal(await sendErr(A, 'hang.set'), 'bad_hang');
  A.send({ t: 'hang.set', at: Date.now() + 600_000, title: 'Somewhere', channelId: 'general' });
  const where = await sendErr(A, 'hang.set');
  if (where === 'bad_hang') skip('start the server with --var TEST_HANGS:1 to test hangs end to end');
  assert.equal(where, 'no_channel', 'a voice channel or nothing');
  A.send({ t: 'hang.set', at: Date.now() + 600_000, title: 'Later', channelId: 'lounge' });
  const later = (await B.next((m) => m.t === 'hang' && m.hang.title === 'Later')).hang;
  assert.deepEqual([later.channelId, later.uid], ['lounge', A.uid]);
  B.send({ t: 'hang.cancel', id: later.id });
  assert.equal(await sendErr(B, 'hang.cancel'), 'forbidden');
  A.send({ t: 'hang.cancel', id: later.id });
  await B.next((m) => m.t === 'hang.cancelled' && m.id === later.id);
  const at = Date.now() + 3000;
  B.send({ t: 'when.set', slots: [Math.floor(at / 1_800_000)] });
  await B.next((m) => m.t === 'when' && m.uid === B.uid);
  A.send({ t: 'hang.set', at, title: `Game night ${RUN}`, channelId: 'lounge' });
  const hang = (await B.next((m) => m.t === 'hang' && m.hang.title === `Game night ${RUN}`)).hang;
  await B.next((m) => m.t === 'hang.now' && m.id === hang.id, 10_000);
  const push = await pushFor(bTopic, (p) => p.title.includes(`Game night ${RUN} is starting · Lounge`), 5000);
  assert.ok(push);
  const again = await new Client(BOB).open();
  again.token = B.token;
  assert.ok((await again.hello()).hangs.some((h) => h.id === hang.id), 'ready.hangs keeps one that just started');
  again.close();
  B.send({ t: 'when.set', slots: [] });
});

// ── Resetting the main link (PROTOCOL.md › Resetting the main link) ──────
const check = async (key) => (await (await fetch(`${BASE}/api/check`, { headers: { 'X-Yap-Key': key } })).json()).ok;
if (KEY && ADMIN) {
  await test('main link: only the owner resets it; everyone connected gets the new key; old links stop for newcomers, signed-in devices and personal links keep working', async () => {
    try {
      B.send({ t: 'invite.resetMain' });
      assert.equal(await sendErr(B, 'invite.resetMain'), 'forbidden', 'only the owner');
      A.send({ t: 'invite.create', label: `made before the reset ${RUN}` });
      const personal = (await A.next((m) => m.t === 'invite.created')).key;
      A.send({ t: 'invite.resetMain' });
      const { key } = await A.next((m) => m.t === 'key');
      assert.match(key, /^[A-Za-z0-9_-]{32}$/, 'fits a WebSocket subprotocol');
      assert.notEqual(key, KEY);
      assert.equal((await B.next((m) => m.t === 'key')).key, key, 'everyone connected gets it');
      A.send({ t: 'modlog' });
      const [entry] = (await A.next((m) => m.t === 'modlog')).entries;
      assert.deepEqual([entry.action, entry.actor], ['invite.resetMain', A.uid], 'the mod log says so');
      assert.equal(await check(key), true, 'the new link works at once');
      assert.equal(await check(KEY), false, 'the old one is wrong now');
      assert.equal(await check(personal), true, 'personal links keep working');

      // A signed-in device that still has the old key connects anyway, and is handed the new one.
      const old = new Client(BOB);
      old.token = B.token;
      await old.open(KEY);
      const ready = await old.hello();
      assert.equal(ready.key, key, 'ready.key = the new main key');
      old.send({ t: 'history', channelId: 'general' });
      await old.next((m) => m.t === 'history', 5000);
      old.close();

      // Without a device token, the old key gets nobody in: sign-up, sign-in, anything else.
      for (const first of [
        { t: 'hello', v: 1, signup: { name: `Late ${RUN}`, pin: TEST_PASSWORD, color: '#ff8800' } },
        { t: 'hello', v: 1, login: { name: nameOf(B), pin: TEST_PASSWORD } },
        { t: 'history', channelId: 'general' },
      ]) {
        const c = await new Client('old link').open(KEY);
        const closed = closeOf(c);
        c.send(first);
        assert.deepEqual(await closed, [4003, 'wrong invite key'], JSON.stringify(first));
      }

      // The new main key and the personal link both sign people in as before.
      for (const k of [key, personal]) {
        const c = await new Client('new link').open(k);
        c.send({ t: 'hello', v: 1, login: { name: nameOf(B), pin: TEST_PASSWORD }, client: 'test' });
        const r = await c.next((m) => m.t === 'ready' || m.t === 'error');
        assert.equal(r.t, 'ready', `${k === key ? 'new main key' : 'personal link'}: ${r.message ?? ''}`);
        assert.equal(r.key, key);
        c.send({ t: 'account.signout' }); // (that sign-in's own device token goes again)
        await closeOf(c);
      }
    } finally {
      // Back to the test server's own key, for whatever runs next (e2e, the backup round trip).
      const res = await admin('/api/admin/main-key', { method: 'DELETE' });
      assert.equal(res.status, 200);
    }
    assert.equal((await A.next((m) => m.t === 'key')).key, KEY, 'the admin API can go back to YAP_KEY; everyone hears');
    assert.equal(await check(KEY), true);
  });
}
A.close();
B.close();

// ── Security review fixes (2026-10-24) ──────────────────────────────────
await test('a new password signs out your other devices and OBS links (and says how many); a reset signs out all of theirs', async () => {
  const name = `Moving ${RUN}`;
  const one = await new Client(name).open();
  await one.hello();
  const two = await raw();
  helloWith(two, { login: { name, pin: TEST_PASSWORD } });
  const second = await reply(two);
  assert.equal(second.uid, one.uid);
  one.send({ t: 'obs.create' });
  const { token: obsToken } = await one.next((m) => m.t === 'obs.created');
  const twoClosed = closeOf(two);
  one.send({ t: 'account.pin', pin: 'lantern-meadow-quilt-73', current: TEST_PASSWORD });
  const done = await one.next((m) => m.t === 'account');
  assert.equal(done.signedOut, 2, 'the other device and the OBS link');
  assert.equal((await twoClosed)[0], 4001, 'its socket closes as signed out');
  for (const token of [second.token, obsToken]) {
    const c = await raw();
    helloWith(c, { token });
    assert.equal((await reply(c)).code, 'bad_token');
    c.close();
  }
  const still = await raw();
  helloWith(still, { token: one.token });
  assert.equal((await reply(still)).uid, one.uid, 'the device that changed it stays signed in');
  still.close();
  if (ADMIN) {
    const oneClosed = closeOf(one);
    const viaApi = await (await admin(`/api/admin/reset-pin?uid=${one.uid}`, { method: 'POST' })).json();
    assert.equal(viaApi.ok, true);
    assert.equal((await oneClosed)[0], 4001, 'a reset signs out every one of their devices');
    const c = await raw();
    helloWith(c, { token: one.token });
    assert.equal((await reply(c)).code, 'bad_token');
    c.close();
  }
});

// (Alice and Bob's connections are closed by now: these bring their own.)
const C = await new Client(`Wren ${RUN}`).open();
await C.hello();
const D = await new Client(`Jules ${RUN}`).open();
await D.hello();

await test('OBS links need no invite key: their listen token opens the socket and /api/ice', async () => {
  C.send({ t: 'obs.create' });
  const { token } = await C.next((m) => m.t === 'obs.created');
  const ice = await fetch(`${BASE}/api/ice`, { headers: { 'X-Yap-Token': token } });
  assert.equal(ice.status, 200);
  assert.ok(Array.isArray((await ice.json()).iceServers));
  if (KEY) {
    assert.equal((await fetch(`${BASE}/api/ice`, { headers: { 'X-Yap-Token': 'made-up' } })).status, 401, 'a made-up token gets nothing');
    assert.equal((await fetch(`${BASE}/api/ice`)).status, 401);
  }
  const obs = await new Client('obs-no-key').open('');
  obs.send({ t: 'hello', v: 1, client: 'obs', token });
  const ready = await obs.next((m) => m.t === 'ready');
  assert.deepEqual([ready.uid, ready.key], [C.uid, undefined]);
  C.send({ t: 'obs.revoke' });
  await C.next((m) => m.t === 'obs.revoked');
  obs.close();
});

await test('names that look like someone else’s are refused (any case, accents, Cyrillic look-alikes); renames go in the mod log', async () => {
  const theirs = nameOf(D);
  const lookalike = theirs.replace(/e/g, '\u0435'); // Cyrillic е
  assert.notEqual(lookalike, theirs);
  const newcomer = await raw();
  helloWith(newcomer, { signup: { name: lookalike, pin: TEST_PASSWORD, color: '#123456' } });
  assert.equal((await reply(newcomer)).code, 'name_taken');
  newcomer.close();
  for (const name of [lookalike, theirs.toUpperCase(), theirs.replace('e', 'é')]) {
    C.send({ t: 'profile', name });
    assert.equal(await sendErr(C, 'profile'), 'name_taken', name);
  }
  const mine = nameOf(C);
  C.send({ t: 'profile', name: `Ada ${RUN}` });
  await D.next((m) => m.t === 'user' && m.user.id === C.uid && m.user.name === `Ada ${RUN}`);
  C.send({ t: 'profile', name: mine });
  await D.next((m) => m.t === 'user' && m.user.id === C.uid && m.user.name === mine);
  C.send({ t: 'profile', color: '#224466' }); // no new name: no entry, and keeping your own name is never "taken"
  await D.next((m) => m.t === 'user' && m.user.id === C.uid && m.user.color === '#224466');
  D.send({ t: 'modlog' });
  const renames = (await D.next((m) => m.t === 'modlog')).entries.filter((e) => e.action === 'member.rename' && e.actor === C.uid);
  assert.deepEqual(renames.slice(0, 2).map((e) => e.detail), [`"Ada ${RUN}" → "${mine}"`, `"${mine}" → "Ada ${RUN}"`]);
});

await test('a relayed ICE candidate with an impossible line index is dropped (older iPhone/Mac apps crash on one)', async () => {
  const name = `Sig ${RUN}`;
  C.send({ t: 'channel.create', name, kind: 'voice' });
  const ch = (await D.next((m) => m.t === 'channel' && m.channel.name === name)).channel.id;
  C.send({ t: 'voice.join', channelId: ch });
  await D.next((m) => m.t === 'voice' && m.sid === C.ready.sid && m.channelId === ch);
  D.send({ t: 'voice.join', channelId: ch });
  await C.next((m) => m.t === 'voice' && m.sid === D.ready.sid && m.channelId === ch);
  const candidate = (c, sdpMLineIndex) => ({ t: 'signal', to: D.ready.sid, data: { candidate: { candidate: c, sdpMid: '0', sdpMLineIndex } } });
  C.send(candidate('candidate:huge', 3_000_000_000));
  C.send(candidate('candidate:negative', -1));
  C.send(candidate('candidate:fine', 0));
  assert.equal((await D.next((m) => m.t === 'signal' && m.from === C.ready.sid)).data.candidate.candidate, 'candidate:fine', 'only the sane one arrives');
  C.send({ t: 'voice.leave' });
  D.send({ t: 'voice.leave' });
  await D.next((m) => m.t === 'voice' && m.sid === D.ready.sid && m.channelId === null);
  C.send({ t: 'channel.archive', channelId: ch });
  await D.next((m) => m.t === 'channel.archived' && m.channelId === ch);
});

await test('a tiny picture declaring a huge size is refused; a clip is stored under the server’s own WAV header', async () => {
  // 20000 × 16, two 1 × 1 frames: 66 bytes that crashed desktop apps when drawn.
  const frame = [0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0];
  const bomb = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x4e, 16, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, ...frame, ...frame, 0x3b]);
  for (const [path, params] of [['/api/image', {}], ['/api/emoji', { name: `bomb${RUN}` }], ['/api/drawing', {}]]) {
    const res = await postTo(path, C, bomb, params);
    assert.deepEqual([res.status, (await res.json()).code], [400, 'too_big'], path);
  }
  const clip = wav(600);
  const tail = Buffer.alloc(24); // a second fmt after the data, saying 1 Hz: another app's reader took it
  tail.write('fmt ', 0); tail.writeUInt32LE(16, 4); tail.writeUInt16LE(1, 8); tail.writeUInt16LE(1, 10); tail.writeUInt32LE(1, 12); tail.writeUInt32LE(2, 16); tail.writeUInt16LE(2, 20); tail.writeUInt16LE(16, 22);
  const up = await (await postTo('/api/sound', C, Buffer.concat([clip, tail]), { name: `tail ${RUN}` })).json();
  assert.equal(up.ok, true, JSON.stringify(up));
  const stored = Buffer.from(await (await fetch(`${BASE}/media/${up.sound.media}`)).arrayBuffer());
  assert.deepEqual(stored, clip, 'the measured samples under a plain header, nothing after');
  C.send({ t: 'sound.delete', id: up.sound.id });
  await D.next((m) => m.t === 'sound.deleted' && m.id === up.sound.id);
});
C.close();
D.close();

// Last: it can trip the per-IP limit for ~10 s.
await test('restore import refuses a server that already has people', async () => {
  const res = await admin('/api/admin/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phase: 'check' }) });
  assert.equal(res.status, 409);
  const begin = await admin('/api/admin/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phase: 'begin', data: { schema: 1 } }) });
  assert.equal(begin.status, 409);
  const page = await (await admin('/api/admin/export')).json();
  for (const k of ['reactions', 'edits', 'strokes', 'drawings', 'invites', 'links', 'modLog', 'pollVotes', 'sounds', 'hangs']) assert.ok(Array.isArray(page[k]), `export has ${k}`);
});

await test('per-IP limit covers the API but never images (review finding)', async () => {
  const imgs = await Promise.all(Array.from({ length: 150 }, () => fetch(`${BASE}/emoji/${emoji.id}`).then((r) => r.status)));
  assert.ok(imgs.every((s) => s === 200), `image statuses: ${[...new Set(imgs)]}`);
  const apis = await Promise.all(Array.from({ length: 150 }, () => fetch(`${BASE}/api/check`).then((r) => r.status)));
  // Leave the server as we found it: whatever runs next (e2e) shouldn't start out rate limited.
  for (let i = 0; i < 60 && (await fetch(`${BASE}/api/check`)).status === 429; i++) await new Promise((r) => setTimeout(r, 500));
  if (!apis.includes(429)) skip('no 429 from the API burst: the local rate limiter may not see a client IP');
});

ntfy.close();

for (const [mark, name, err] of results) {
  console.log(`${mark} ${name}`);
  if (err) console.log(`    ${err.stack ?? err}`);
}
const failed = results.filter((r) => r[0] === '✗').length;
const skipped = results.filter((r) => r[0] === '○').length;
console.log(`\n${results.length - failed - skipped}/${results.length} passed${skipped ? `, ${skipped} skipped${STRICT ? ' (a failure here: YAP_TEST_STRICT)' : ''}` : ''}`);
pushServer.close();
process.exit(failed || (STRICT && skipped) ? 1 : 0);
