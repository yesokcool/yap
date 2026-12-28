# Yap protocol v1

Everything a client (web, native desktop, SwiftUI) needs to talk to a Yap
server. The TypeScript source of truth is `worker/protocol.ts`; keep the two in
sync. The web client (`web/js/`) is the reference implementation.

## HTTP

Calls marked *key* need the invite key (below): the `X-Yap-Key` header on HTTP,
the subprotocol on the WebSocket.

| Endpoint | Purpose |
|---|---|
| `GET /api/check` (*key*) | `{ ok, keyRequired, protocol }`, always against the current main key. Call before connecting so you can show "wrong invite key" (a failed WebSocket upgrade's 401 isn't readable from browsers). |
| `GET /api/config` (*key*) | `{ gifs: { provider: "klipy", appKey } \| null, links: [{ id, name, url, view?, description? }], minecraft?: { name, address }, push: { publicKey } \| null, ntfy: { server }, source: string \| null }`. Client-side config for invited users. `links` is the same list as `ready.links` (older clients read it here); a link with `view` opens inside the app (today only `"board"`, and only on servers with a board). `minecraft` is there only when the server has one set (`MINECRAFT_SERVER`). `push.publicKey` = the VAPID key for browser pushes (null when the server has none). `ntfy.server` = the ntfy server this Yap pushes through (`NTFY_SERVER`, else `https://ntfy.sh`): subscribe to your topic there. `source` = where this server's source code is (the Source link). |
| `GET /api/minecraft` (*key*) | `{ name, address, online, checkedAt, ms?, version?, motd?, players?: { online, max, names }, error? }` for the server's Minecraft server, if it has one; 404 otherwise (Server List Ping from the Worker, cached ~30 s). `error` says why a ping failed. Poll ~once a minute. |
| `GET /board` (+ the root paths in the server's `BOARD_PATHS`) | The optional board (another Worker, bound as `BOARD`), served same-origin so pointers can be drawn over it. 404 when the server has none. |
| `GET /api/ice` (*key*, or `X-Yap-Token: <a device token>`) | `{ iceServers: [...] }` in `RTCIceServer` shape. STUN always; plus a TURN relay when the server has one (a fixed login, or short-lived Cloudflare credentials). Fetch right before joining voice. An OBS link has no invite key and sends its listen token instead. |
| `GET /ws` (*key*) | WebSocket upgrade, 426 without one. A wrong, old or missing key opens a token-only socket (*Resetting the main link*), not a 401. |
| `POST /api/image?sid=S&ut=U` (*key*) | A picture for a message: PNG, GIF, WebP or JPEG (sniffed from the bytes; no SVG), ≤ 1.9 MB → `{ ok: true, id, mime }`; then `send { image: { id, width, height } }`. |
| `POST /api/avatar?sid=S&ut=U` (*key*) | Your picture: image bytes ≤ 512 KB (clients square-crop to 256 px) → `{ ok: true }`. Broadcast as a `user` update; `User.avatar` = media id. |
| `POST /api/drawing?sid=S&ut=U[&page=N][&pin=0]` (*key*) | A picture of a Draw drawing (a PNG, or an animated GIF), ≤ 1.9 MB → `{ ok: true, drawing }`: it becomes drawing `page`'s picture (default: the one on the easel), the drawing goes on the board (`pin=0`: one that was taken down stays down) and is kept as a version; `drawing` to everyone when it's on the board, `draw.board` to everyone on Draw. See *Draw drawings and the board*. |
| `POST /api/blob?sid=S&ut=U` (*key*) | An encrypted picture for your Personal space: opaque bytes, at most 1.9 MB + 28 → `{ ok: true, id }`. See *Encrypted Personal space*. |
| `POST /api/sound?sid=S&ut=U&kind=board\|chime&name=N&emoji=E` (*key*) | A soundboard clip or your own join chime: a WAV the client made, ≤ 480 KB → `{ ok: true, sound }`. See *Extras* › Soundboard. |
| `POST /api/doodle?sid=S&ut=U` (*key*) | A doodle reaction: PNG or GIF, ≤ 64 KB and ≤ 256 × 256 → `{ ok: true, id }`; react with `<d:id>`. See *Extras* › Doodle reactions. |
| `POST /api/emoji?sid=S&ut=U&name=N` (*key*) | Upload a custom emoji. Body = raw image bytes: PNG, GIF, WebP or JPEG, ≤ 512 KB. → `{ ok: true, emoji }` (also broadcast). Up to 30 at once, then one every 2 s. Clients scale static images to 128 px first. |
| `GET /media/<id>` (or `HEAD`) | Any stored file by its id: pictures, avatars, drawings, doodles, clips and encrypted pictures (`application/octet-stream`). No key needed (ids are 128-bit content hashes). Cached for a day at most: deleting a post erases its picture. |
| `GET /emoji/<id>` (or `HEAD`) | The same store. A custom emoji's image is cached for a year (`immutable`), and stays available after the emoji is deleted, so old messages keep rendering; any other id asked for this way gets the one-day cache too. |
| `/api/admin/*` | The admin API (backups, restores, bulk changes): `Authorization: Bearer <ADMIN_KEY>`. Every call is listed under *Backups*. |
| everything else | the web client's static files |

**Uploads** all take `sid` (one of your live sessions) and `ut` (the
`uploadToken` from that session's own `ready`: session ids are visible to
everyone, the token isn't), and the raw bytes as the body. The server checks
the session before it stores anything, then the bytes themselves (never the
filename or `Content-Type`). Each **account** may upload 10 files at once,
then one every 6 s (more connections don't add more; emojis have their own
limit, above), and **300 MB a day** in all (UTC days; `quota` past it).
**Pictures** (messages, avatars, drawings, emojis, doodles) must be at most
**8192 pixels a side and 50 megapixels** (emojis and avatars: 2048 a side), and an animated one (GIF, animated
WebP or PNG) at most **4096 a side and 150 million pixels over all its
frames**, read from the file's own headers (a few hundred bytes can declare a
picture that crashes the apps decoding it); clients shrink photos long before
that. A **clip** is stored with a WAV header the server writes (RIFF, `fmt `,
`data`, nothing else), so its id is that of the stored file, not of the bytes
sent.

**Failures.** Upload routes answer `{ ok: false, code, message }` with the
status: 400 `bad_name` (emoji names: 2–32 letters, digits or `_`) or
`too_big` (a picture past the size above, or a doodle bigger than 256 × 256;
also a picture whose size can't be read: "That picture looks broken."), 401
`no_session` (`/api/emoji`, or a session that went mid-upload), 403
`no_session` (the other uploads: no such session, or past the upload limit),
409 `name_taken` or `duplicate`, 413 `too_big`, 415 `bad_type` or
`bad_sound`, 429 `slow_down` or `quota` (today's 300 MB are used up: show the
message). `/api/avatar`, `/api/drawing` and `/api/sound`
can also be refused after the bytes were checked (the session went, or it's
changing its picture or saving too fast): `{ ok: false, message }`, status
400, no `code`. A wrong or missing invite key is a plain-text 401, a missing
admin key too, a wrong method a plain-text 405, and too many requests from
one address a plain-text 429 with `Retry-After`.

**Invite links** look like `https://host/#key=K`. The key lives in the URL
*fragment* so it never hits server logs. Clients send it as the **`X-Yap-Key`
header** on HTTP calls and as the **WebSocket subprotocol** `["yap", "key.K"]`
(the server answers with `yap`), so it never appears in a URL. A subprotocol
can only carry letters, digits, `-` and `_`: for a key with anything else,
clients put it in the socket's address instead (`/ws?key=K`), so keys should
stick to those characters (SELF_HOSTING.md). The server accepts `?key=K` on any
call. A server without a key is open (local dev only).
Everything that reaches the Worker is capped per IP (HTTP 429).

**Resetting the main link** (owner only, 2026-10-11). `invite.resetMain` →
everyone connected gets `key { key }` (the new main key; save it as your
link), the owner too, and `ready.key` carries it from then on; the mod log
says "reset the main link". Old main links stop working for anyone who isn't
signed in yet; **signed-in devices keep working**: a WebSocket upgrade with a
wrong or old key is still let through, but that socket may only send
`hello { token }` (a valid device token), and anything else, or a bad token,
closes it with 4003 "wrong invite key" (a socket that never says hello is closed after ~20 s; other 4003 reasons, "banned", "denied" and "revoked", aren't about the key). So a client that holds a device token
connects even when `/api/check` (or a 401) says its key is wrong, and saves
`ready.key`. HTTP calls other than the socket still need the current key (or
a personal link's). Personal invite links (`yi_…`) keep working. The server
keeps the main key itself once it has been reset (`YAP_KEY` is only the
first one). Clients show the reset under Settings › Invite, for the owner
only, behind a warning: **Reset main link?** "The old link stops working for
anyone who hasn't joined yet. Everyone already signed in keeps working, and
their apps get the new link by themselves. Personal invite links keep
working." [**Reset link**] [Cancel]; then the new link with Copy.

## WebSocket framing

- Every frame is UTF-8 JSON with a `"t"` (type) field. Max 384 KB.
- **Heartbeat:** send the bare text `ping` every ~15 s; the server answers
  `pong` without waking up. No pong within ~10 s of a ping → treat the socket
  as dead and reconnect.
- **Reconnect** with exponential backoff (0.5 s → 10 s cap, jittered). Each
  connection is a new **session** with a new `sid`; on reconnect, re-send
  `hello`, reload history, re-send unconfirmed messages, and rejoin voice
  (ideally keeping the call itself: *Voice* › Keeping calls across reconnects).

## Identity

**Accounts are a name + a password** (8–128 characters). Names are unique,
and so is what they **look like** (since 2026-10-24): no case, no accents,
full-width and other compatibility forms folded, and Cyrillic or Greek
letters that look Latin read as Latin, so nobody can be "Cleo" with a
Cyrillic "е", "CLEO" or "Cléo" next to the real one (`name_taken`).
Names are stored in NFC. Signing in takes the name as it is, in any case. A
new name goes in the mod log (`member.rename`, detail `"Old" → "New"`). Accounts made before 2026-10-11 may still have a 6-digit
**PIN**: it keeps working for signing in until that person sets a password,
and nothing new can be set as a PIN. The wire still says `pin` (`login.pin`,
`account.pin`, `member.resetPin`, `bad_pin`, `weak_pin`) so older apps keep
working; read it as "the password".
Each signed-in device gets a **device token** (a long random secret) — store
it and use it to reconnect. Internally an account has a `uid`; `ready.uid` is
always your canonical one.

`hello` is one of (fields besides `t`, `v`, `client`):

| Form | When | Reply |
|---|---|---|
| `token` | normal reconnect | `ready` (or `pending`); `error bad_token` → token revoked: sign in again |
| `login: { name, pin }` | new device / signed out | `pin` = the password (or an old PIN). `ready`/`pending` **with `token`**; `bad_login`, `locked` (too many wrong tries: 5 free, then waits that double up to 24 h), `no_pin` (the account has no password: an owner or mod resets it) |
| `signup: { name, pin, color }` | brand-new person | `pin` = a password. `pending { uid, token }` (waiting room); `name_taken` (suggest signing in), `bad_pin` (not 8–128 characters, e.g. a 6-digit PIN: "Use a password of at least 8 characters."), `weak_pin` |

On `bad_login`, clients show "Wrong name or password. An old PIN works here
too. Forgot it? The owner or a mod can reset it."; on `locked`, the server's
message followed by "Forgot your password? The owner or a mod can reset it."

The old uid-only `hello` (devices from before PINs) is gone: it's refused with
`pin_required` ("ask the owner or a mod to reset your password"). An account
with no password gets a temporary one through `member.resetPin`.

- `account.pin { pin, current? }` sets/changes your password (`current`, your
  password or old PIN, required when changing) → `account { hasPin, token?,
  kind: "password", signedOut }` (`token` is never sent any more; clients may
  ignore it). A new password **signs out every other device** of yours, OBS
  links included (their sockets close with 4001): whoever knew the old one may
  have signed in with it. `signedOut` = how many went (absent from older
  servers); say so ("Your 2 other devices were signed out").
  The new one must be a password: 8–128 characters (`bad_pin` otherwise), and
  **guessable ones are refused** (`weak_pin`, "That password is too easy to
  guess."): very common passwords, your own name, one character repeated,
  keyboard and number runs.
- `ready.secretKind` (`pin` | `password`) says what you last signed in with;
  `ready.weakPin` is true when that was an old PIN, a guessable password or a
  temporary one from a reset, and `ready.weakReason` says which (`pin` |
  `temporary` | `guessable`; absent from older servers: `pin` if `secretKind`
  is `pin`, else `guessable`). Then show **once per device** a quiet prompt,
  **Choose a password**, whose words follow the reason: pin "Yap uses passwords
  now. Your PIN still works until you choose one.", temporary "You signed in
  with a temporary password. Choose your own.", guessable "Your password is
  easy to guess. Choose a stronger one.", with **Choose a password** and
  **Later**. Later hides it on that device for that reason (a later reset asks
  again), and Settings › Account keeps **Set a password**. Clients never trim
  a password.
- **Devices:** `account.devices` → `devices { devices: [{ id, client, label,
  createdAt, lastSeen, scope, current? }] }`; `account.revoke { id }` signs one
  other device out (its sockets close with 4001); `account.signoutOthers` signs
  out every other device, OBS links included. Both reply with `devices`.
  A device that signed in to an account merged into yours is one of yours:
  listed, and signed out like the rest (since 2026-12-24).
  `client` is what the device said in `hello` (`obs` for an OBS link);
  `label` is made by the server from `hello.client` and the User-Agent
  ("Yap for iPad", "Chrome on Windows"); if a device later connects with a
  different `client` while its label is still the default for the old one
  (an iPad app that used to say `ios`), the label follows. Devices can't be
  renamed.
- **Sign-in alerts:** a name+password sign-in on a new device sends `signin.alert
  { device }` to your other devices (and a push). Clients offer "Sign out
  everywhere else".
- `account.signout` revokes this device's token and closes every socket using
  it (4001): a browser's other tabs share the token (since 2026-12-24; before,
  they stayed in until they reconnected).
- **A signed-out device gets no more browser pushes**, however it was signed out
  (since 2026-12-24): the server keeps which device each `push.subscribe` came
  from. One from before then says so when that browser next opens Yap; until
  then, `account.signoutOthers`, a new password and a reset take it out (so does
  `account.revoke` of a browser), and a browser that's still signed in sends its
  own again when it connects. The web also unsubscribes the browser first.
- Owner/mod: `member.resetPin { uid }` → `pin.reset { uid, pin }`: `pin` is a
  temporary **password** to hand over (three short words and two digits, like
  `maple-river-stone-42`); signing in with it brings up the prompt above. A
  reset **signs out all of that person's devices** (OBS links too; not the one
  you're on when you reset your own): it's how a leaked password is fixed.
  Admin API: `POST /api/admin/reset-pin?uid=` (the same).
- **Waiting room:** a new account gets `pending` instead of `ready` and can't
  do anything else ("Waiting for the owner or a mod to let you in."). Only the
  **owner and mods** get `join.request` and `ready.pending`, and only they
  answer with `member.approve` / `member.deny` (anyone else: `forbidden`). They
  also get a push, "Cleo is waiting to join" (+ "invited by Ada"), unless their
  pushes are off or it's their quiet hours. When someone is let in,
  `join.resolved` carries `user: { id, name, color, invitedBy? }` to everyone
  (members never saw the request), so every client can say "Cleo joined —
  invited by Ada"; a turned-away one has no `user`. The newcomer's own
  connection gets that `join.resolved` too, right after its `ready`: skip the
  line when `uid` is your own (the newcomer is welcomed instead). Someone who came with a personal invite
  link carries `invitedBy` ("Ada (for Cleo)") and `invite: { by, label,
  usedBy }`: the link's maker, its label, and the names of the other accounts
  that signed up with the **same link** before (oldest first, ≤ 10; any role,
  so turned-away ones too). Links can be passed on, so a non-empty `usedBy`
  is worth showing ("this link was already used by Ben — check with Ada").
  Approved → the waiting socket receives a normal `ready`. Denied → `error
  { code: "denied" }` and the account is banned. (The first person on a
  brand-new server becomes `owner`.) On `error` `banned`/`denied`, stop
  reconnecting.
- **Roles:** `User.role` is `owner | mod | member` in lists (`pending`/`banned`
  users aren't listed; a `user` event with those roles means "remove").
  Owner + mods can `delete` anyone's message, `member.ban`, let people in, and reset passwords;
  only the owner sets mods (`member.role`). `owner.claim { key }` with the
  admin key makes you owner.
- **Rate limits:** sends 10 burst / 1 per s (`error slow_down`), channel
  creation, emoji renames/uploads, new accounts per IP; typing, cursors and
  views over the limit are dropped silently.
- **A send the server turns away:** each `send` gets exactly one answer, in
  the order sent: its `message` echo (with your `nonce`) or an `error` with
  `re: "send"`, so an error is about your oldest send still waiting for an
  answer (track that order locally). On `slow_down`, keep the message pending
  and send the same frame (same nonce) again after 1.1 s, up to 5 times, and
  send everything behind it one at a time, 1.1 s apart, until nothing waits;
  no notice unless it finally gives up. On any other `re: "send"` error, drop
  the pending copy, show the error, and put its text back in the message box
  if that's empty and the channel is still open. Resend an outbox in the order
  written, never by timestamp. A frame over 384 KB gets `bad_frame` with no
  `re`, so check a send's size before sending it.
- **Merged accounts:** an admin can merge a duplicate uid into the real one;
  devices adopt `ready.uid`.

## Client → server

| `t` | Fields | Notes |
|---|---|---|
| `hello` | `v: 1, client?` + `token` \| `login` \| `signup` | Must be first. See *Identity*. `client` is a short label (≤ 16 chars): `web`, `desktop`, `ios` (iPhone), `ipad`, `mac`. Any other value is fine too — it only names the device in *Your devices* ("Yap for iPad", "Chrome on Windows"…), and an unknown one is named from the User-Agent. |
| `account.pin` / `account.signout` | `pin, current?` / — | See *Identity*. |
| `member.resetPin` | `uid` | Owner/mod: a temporary password comes back as `pin.reset`. |
| `history` | `channelId, before?, beforeId?, limit?` | Newest page when `before` is omitted; older pages pass the oldest message's `ts` and `id`. `limit` ≤ 100 (default 50). A page also stops at ~512 KB of text, so it can hold fewer (`hasMore` stays true). |
| `send` | `channelId, body, nonce?, gif?, image?, replyTo?` | Text channels only. ≤ 40,000 chars (encrypted Personal-space notes: ≤ 240,000); `replyTo` = a message id in the same channel (in your Personal space: any message you can read, which is *Save to Personal*) — see *Replies*; trailing whitespace trimmed. `body` may be empty when `gif` or `image` is set. `image` = `{id, width, height}` from `POST /api/image` (*HTTP* › Uploads: every upload needs your `sid` and `uploadToken`). `nonce` is echoed back to you only, so you can swap your optimistic copy; make it unique to the message (a random id). The same send again within a day (same nonce, channel and text: a send repeated after a reconnect) is answered with the message it already made (as it reads now, if you edited it on another device meanwhile): your echo with that nonce, nothing stored or sent to anyone else (`no_message` if it was deleted meanwhile). |
| `delete` | `id, blobs?` | Own messages (owner/mods: anyone's). **Erased, not hidden:** its text, GIF, picture, reactions and earlier versions are wiped from the server; only an empty row stays so the id is never reused. `blobs` (your own Personal space only, ≤ 10): ids of the note's encrypted pictures to erase too. |
| `invite.create` | `label` | Make a personal invite link → `invite.created` (the key is shown once; only its hash is stored). |
| `invite.list` | | → `invites` (yours; everyone's for owner/mods). |
| `invite.resetMain` | | Owner only (`forbidden` otherwise; `unavailable` on an open server; 3 at once, then one a minute): a new main key → `key` to everyone. |
| `invite.revoke` | `id` | Maker or owner/mods. Stops new joins; people already in keep working (they hold the main key from `ready`). |
| `link.add` | `name, url` | Any member. Sidebar Places; `https://` only, ≤ 20 links. → `links` to everyone. |
| `link.remove` | `id` | Any member. → `links`. |
| `channel.bitrate` | `channelId, bitrate \| null` | Voice quality for everyone in that channel (32k–510k from a fixed list); null = each person's own setting. → `channel`. |
| `modlog` | | → `modlog` (last 200: who did what to whom; never message text). |
| `push.subscribe` / `push.unsubscribe` | `endpoint, keys {p256dh, auth}, on?` / `endpoint` | Browser pushes (Web Push, `/sw.js`). The server encrypts per RFC 8291 and signs with VAPID (`VAPID_PRIVATE_JWK` secret; public key in `/api/config` as `push.publicKey`). Pushes follow your push mode (with it off, `on: true` turns on pings & mentions: send it when someone just switched browser pushes on; without it, as on every reconnect, the mode is left alone, also when the server had dropped that browser) and go to ntfy and every browser you subscribed; 404/410 from a push service forgets that browser, and so does signing the device out (*Identity*). A browser push's payload is JSON `{title, body, tag, channelId?, messageId?}`: the ids are there when it's about a message (an @mention, a reply, `all` mode), and tapping it opens that message (`/sw.js` asks an open tab to jump, or opens `/#channel=<id>&message=<id>`). For those pushes, ntfy's click link is that same address. |
| `device.handoff` | | A one-time sign-in pass (5 min; 15 before 2026-10-24) → `device.handoff {token}`. Hello with it as `token`: it's spent and `ready` carries a new lasting token for that device. Used by Add to Home Screen (`/#key=&handoff=&name=`), since home-screen apps don't share Safari's storage, and by the native apps whenever they open the web app (Draw, Space, Watch…: `/#key=&place=&handoff=&name=`; in-app pages add `&embed=1`, which hides the web's own sidebar and header for that tab). A pass that arrives while the browser still has a token is kept and used if that token turns out to be signed out. The web app asks **"Signed in as <name>. Is that you?"** (from `ready`, never the link's `name`) when a link opened in a plain browser tab signs it in to an account it wasn't on: anyone can post a link with their own pass, and what you then wrote would go to their account. "Not me" signs out again. Home Screen apps and `&embed=1` pages don't ask. Limited to 5 at once, then one per 20 s; a refusal comes back as `error {re: 'device.handoff'}`. |
| `obs.create` / `obs.revoke` | | A listen-only device token for an OBS Browser Source (`/obs#listen=[&only=Name \| &others=1][&overlay=0]`: it follows its account to whichever voice channel it's in (since 2026-11-21; an older link's `&channel=` is ignored); everyone in the call, the link's own account too, from whichever device it's on; just one person; or everyone but its own account. No invite key since 2026-10-24: the token alone opens a socket, *Resetting the main link*, and `/api/ice`; older links carry `key=`, which still works) → `obs.created {token}` / turn all of yours off → `obs.revoked {count}` (their sockets close). A listen-only session may only send `hello`, `voice.join/leave/state` (always muted) and `signal`; it carries `client: "obs"` (apps don't list it in the channel or chime for it) and never gets the main key. Since 2026-11-09 it is only ever sent `ready`, `user`, `session.join`/`session.leave`, `voice`, `signal` and `error` (no chat, typing, pings or settings), and its `ready` has `notify` off with no topic and empty `emojis`, `links`, `sounds` and `hangs`. |
| `stats` | | Owner/mods: → `stats {chatBytes, mediaBytes, limitBytes}`. |
| `edit` | `id, body, was?` | Your own messages only (mods can delete but not edit). Earlier versions are kept in `message_edits` until the message is deleted. Empty body → `empty` unless the message has a GIF or a picture. `was` = the `editedAt` of the text it replaces, from when the person started editing (0: never edited), so an edit that got no answer before the socket went can be sent again after `ready`: it's always answered, with `edited` (just to you, if it had arrived after all) or an `error` with its `id`; a message edited or sealed since is left alone (`edited`), a deleted one stays deleted (`no_message`). Keep one edit per message on its way at a time. Without `was`, the last edit to arrive wins, and one that changes nothing gets no answer. |
| `typing` | `channelId` | Send at most every ~3.5 s while the user types. Display for ~6 s. |
| `profile` | `name?, color?` | |
| `channel.create` | `name, kind: "text" \| "voice"` | Any member. The name is kept as typed (≤ 32 characters). |
| `channel.archive` | `channelId` | Any member. Hides it for everyone; messages stay. The last text channel can't be archived. Voice members are removed first. |
| `voice.join` | `channelId, muted?, deafened?, resume?, prev?, proof?, screen?` | Joining another channel while in one = leave + join. `resume: true` = you keep calls across reconnects; `prev` + `proof` = this join continues an earlier session's call — see *Voice* › Keeping calls across reconnects. `screen: true` = you're still sharing your screen (that resumed call, or a share you take along to another channel). |
| `voice.leave` | — | |
| `voice.state` | `muted, deafened, screen?` | `screen: true` = you're sharing your screen in your voice channel (see *Screen sharing*). |
| `watch.join` / `watch.leave` | | Join/leave the Watch together audience → `watching { sid, on }` to everyone (+ `watch.state` to you on join). You stay in it while browsing the app. |
| `watch.get` | | → `watch.state`. |
| `watch.set` | `videoId?` \| `playing?, position?` | New video (YouTube id; starts at 0, playing; the server looks up its title) / play, pause or seek (seconds). Anyone can. → `watch.state` to everyone. |
| `watch.queue` | `add?: videoId` \| `remove?: index, id?: videoId` | Up to 20 queued; adding with nothing playing starts it. Removing: send the item's `id` with its `index` — the queue may have moved by the time it arrives (the video ended and the next one came up), so the server removes the item with that id (the one at `index` if it's there, else the first), and does nothing if it's already gone. Without `id`, the item at `index` goes (`bad_index` if there's none). |
| `watch.next` | `expect: videoId` | The video ended: play the next queued one (ignored unless `expect` is still what's playing, so many clients can report the end at once). |
| `emoji.delete` | `id` | Anyone can. Soft delete. |
| `emoji.rename` | `id, name` | Anyone can. Broadcast as `emoji`; old `<:oldname:id>` tokens still render. |
| `member.approve` / `member.deny` | `uid` | Owner/mods, for someone in the waiting room (others: `forbidden`). |
| `member.ban` | `uid` | Owner/mod. Kicks every session; they can't come back. |
| `member.role` | `uid, role: "mod" \| "member"` | Owner only. |
| `owner.claim` | `key` | Becomes owner if `key` is the server's admin key. |
| `view` | `view: "board" \| "draw" \| "space" \| null` | Which shared view you're looking at (null = chat). Being on one makes your session visible (see *Presence*). When's good is not a view. |
| `search` | `q, channelId?` | → `search.results { q, channelId?, messages }` (newest first, ≤ 50, full messages with `reply`/`reactions`). Words must all appear (in any case, accented and non-Latin letters too); `from:Name` (name prefix; `from:"Two Words"`), `has:image` / `has:gif` / `has:link`; quotes keep a phrase together (`web/js/search-terms.js`). Only the first 200 characters are looked for; `q` comes back whole. Scope: one channel, or every live text channel plus your Personal space. Encrypted notes (`e1:`) never match — clients search those on the device after decrypting. 6 burst / 1 per 2 s. |
| `pin` | `id, on` | Pin/unpin a message (anyone who can see it; ≤ 50 per channel → `too_many`) → `pinned { id, channelId, pinnedAt \| null, by }` to everyone who can see it. Deleting a message unpins it. |
| `pins` | `channelId` | → `pins { channelId, messages }` (most recently pinned first). Messages carry `pinnedAt` everywhere (history, live, search). |
| `space.game` | `g, d` | Space mini-games: `g` = game name (`[a-z]{1,16}`), `d` = any JSON ≤ 512 bytes. Relayed to everyone else on Space as `space.game { sid, g, d }`; never stored. Games today: `sync`, `ball`, `tag`, `fx`, `throw`, `lap` — see *Space*. |
| `when.get` | | → `when.all` (see *When's good*). |
| `when.set` | `slots: number[]` | Your whole availability (replaces it). → `when` to everyone. |
| `personal.plain` / `personal.seal` | — / `notes: [{id, body}]` (≤ 50) | Sealing notes written before encryption was turned on: → `personal.plain { notes: [{id, body, gif?, image?}] }` (yours that aren't `e1:` yet, oldest first, ≤ 2,000); encrypt each (pictures re-uploaded via `/api/blob`), then hand back `e1:` bodies. The server swaps them in place (no "edited" mark), erases the plain text, its earlier versions and its plain picture, and tells your devices `edited { …, sealed: true }`. **One batch must fit one frame (384 KB)**: batch by size, not just count (the web sends ≤ 50 notes and ~300 KB per `personal.seal`). A note is sealed once its `edited { sealed: true }` arrives; a frame that's too big gets `error bad_frame` and seals nothing, so count what never came back as not sealed. |
| `vault.set` | `wrap: {v, iter, salt, iv, ct} \| null` | Turn on / change the passcode of / reset your encrypted Personal space → `vault` to your connections. See *Encrypted Personal space*. |
| `notify.settings` | `mode: "off" \| "pings" \| "all"` | Phone pushes via ntfy → `notify { mode, topic }`. `pings` = 📣 pings + @mentions; `all` = also every message while you're offline (≤ 1 per 20 s). |
| `ping` | `text?` | 📣 Everyone online gets `ping`; everyone with pushes on gets one. One a minute per person (`slow_down`, "You can ping again in a minute."). |
| `draw.state` | — | → `draw.state { canvas, strokes, gallery, board }` (send when opening Draw): the drawing on the easel (`canvas`), its strokes, and the board. See *Draw drawings and the board*. |
| `draw.gallery` | — | → `draw.gallery { gallery }`: the pictures Space's Gallery hangs (newest first, ≤ 60; PNGs and animated GIFs at `/media/<media>`): the newest picture of each drawing on the board, and pictures from before drawings (no `page`). New saves still arrive as `drawing`. |
| `draw.seg` / `draw.stroke` | `sk, c, w, e, p, l?, pg?` | Live pieces of a stroke (relayed, not stored) / the finished stroke (stored). `sk` = your stroke id, `c` "#rrggbb", `w` width, `e` eraser, `p` flat `[x,y,…]` in board units (10000 × 6250). Optional `k`: `"poly"` = straight segments (lines, boxes), `"text"` = `text` (≤ 200 chars) drawn at `p[0],p[1]` (exactly 2 numbers), size from `w`. Optional `l` = layer 0–2 (absent = 0; see *Draw layers*). Optional `pg` = the drawing it was started on (absent = the one on the easel): a stroke finished after the easel moved stays on its own drawing (`stale_page` if that drawing doesn't exist). Both are relayed with `pg`. |
| `draw.undo` / `draw.clear` | `id` / — | Undo your own stroke (mods: any) / apps from before v0.54: the same as `draw.new` without `from`. |
| `draw.wipe` | `l, all?, pg?` | Empty one layer of the drawing on the easel for everyone, or every layer (`all: true`; `l` is then ignored). Its strokes are kept, marked deleted like an undo, and the page is kept as a version first. `pg`: only if that drawing is still on the easel (else `stale_page`). → one `draw.wipe {l, by, pg, all?}` per layer. |
| `draw.new` | `from?` | A new blank drawing on the easel for everyone → `draw.state {…, by, why: "new"}` to everyone on Draw. `from` = the drawing you saw there: when someone moved the easel meanwhile, `stale_page`. When the easel is blank already, nothing changes (you just get `draw.state`). 6 at once, then one per 3 s (with `draw.open`). |
| `draw.open` | `page, from?` | Put a drawing on the easel for everyone → `draw.state {…, by, why: "open"}` to everyone on Draw (`no_page` if there's no such drawing, `stale_page` as above). |
| `draw.pin` | `page, on` | Take a drawing down from the board (`on: false`) or put it back where it was (`on: true`) → `draw.board` to everyone on Draw. |
| `draw.history` | — | → `draw.history { page, versions }`: the easel drawing's versions, newest first, ≤ 50. |
| `draw.version` | `id` | → `draw.version { id, page, ts, strokes }`: that version's strokes, to show (just you) (`no_version` if it's gone). |
| `draw.restore` | `id` | Take the drawing on the easel back to that version, for everyone → `draw.state {…, by, why: "restore", at}` (`at` = the version's time). What was there is kept as a version first. `stale_page` when the version is of another drawing. 3 at once, then one per 10 s. |
| `space.state` / `space.move` | — / `x, y, d` | Space view: everyone's last spot / your position (world 2400 × 1600, `d` = facing in radians). |
| `space.emote` | `e` | One of 👋 😂 ❤️ 👍 🎉 💤 (`SPACE_EMOTES`), relayed to everyone on Space as `space.emote {sid, e}`. Sitting needs no message: seats are fixed spots, and standing exactly on one draws you seated. |
| `profile` | `avatar: null` / `look: "🐸" \| null` | Removes your picture (upload with `POST /api/avatar`) / your Space character (an emoji; null = your picture). |
| `react` | `id, emoji, on` | Add/remove your reaction. `emoji` = a character, or a custom token `<:name:id>`. ≤ 20 different emojis per message. |
| `cursor` | `view, a: { k: "card" \| "lane" \| "page", id?, x, y } \| null` | Your pointer on a shared view, ≤ ~15/s; `x`,`y` are fractions of the anchor element's box (page = whole document). Relayed, never stored. |
| `signal` | `to: sid, data` | WebRTC signaling, relayed verbatim, only to someone in your voice channel (or to/from someone sharing their screen); anyone else is `no_peer`. Up to 200 at once, then 20 a second (a call's setup is a burst); beyond that they're dropped. See *Voice*. |
| `poll.vote` | `id, option \| null` | See *Extras* › Polls. `send` also takes `poll: { options }`. |
| `sound.play` / `sound.delete` | `id` | See *Extras* › Soundboard. |
| `shelf` | `channelId, before?` | Pictures + GIFs in a channel. See *Extras* › Media shelf. |
| `unread.counts` | `since: { [channelId]: ts }` | See *Extras* › Since you left (never counts the Personal space). |
| `notify.quiet` | `quiet \| null` | See *Extras* › Quiet hours. |
| `hang.set` / `hang.cancel` | `at, title, channelId?` / `id` | See *Extras* › Hang reminders. |

## Server → client

| `t` | Fields | Notes |
|---|---|---|
| `ready` | `v, sid, uid, token?, needsPin, notify, channels, users, sessions, emojis, pending, build?, key?, links?, storageWarning?, uploadToken?, resumeKey?, vault?, weakPin?, weakReason?, secretKind?, sounds?, hangs?` | Full state snapshot. `uid` = your canonical id (adopt it if it differs: merged accounts). `users` = the members (≤ 500, most recently connected first); `sessions` = only the visible ones (see *Presence*); `emojis` = live custom emojis; `build` = `{ app, style }` of the web client now being served (see Updates). |
| `build` | `build` | A new deploy started while you were connected: the web client now being served (see Updates). |
| *(Personal space)* | | `ready.channels` includes **your** Personal space: `{id: "p_<your uid>", kind: "personal", name: "Personal space"}` (never anyone else's). `send`/`history`/`edit`/`delete`/`react` work in it for you only (others get `no_channel`/`no_message`, mods too); its messages, edits and reactions go only to your own connections; no typing, no pushes; a `replyTo` there is *Save to Personal*. Encrypted once you turn it on — see *Encrypted Personal space*. |
| `history` | `channelId, messages (oldest first), hasMore` | Refused (`no_channel`) for archived channels. Messages carry `editedAt` once edited and `reply` when they answer another message. |
| `message` | `message, nonce?` | Broadcast to all; `nonce` only on your own echo. |
| `deleted` | `id, channelId` | |
| `edited` | `id, channelId, body, editedAt, sealed?` | The author edited a message; replace its text. `sealed`: a Personal-space note was just encrypted in place — also drop its `gif`/`image` (they're inside the note now); `editedAt` 0 = never edited. |
| `key` | `key` | The main key changed (a reset, or the admin API went back to `YAP_KEY`): save it as your link and use it from the next connection. Never sent to OBS links. |
| `invite.created` | `invite, key` | Only to the maker. Link = `<origin>/#key=<key>`. |
| `invites` | `invites` | `{id, label, by, createdAt, uses, lastUsedAt, revoked}` |
| `links` | `links` | The whole list, after any change. `{id, name, url, view?, description?}`; `view` opens inside Yap (`board`). |
| `modlog` | `entries` | `{ts, actor (uid or "admin"), action, target, detail}` |
| `stats` | `chatBytes, mediaBytes, limitBytes` | |
| `typing` | `channelId, uid` | Never sent back to the typer. |
| `user` | `user` | Name/color change or a new user. |
| `session.join` / `session.leave` | `session` / `sid` | A session became visible (joined voice or a shared view) / stopped being visible or disconnected. See *Presence*. |
| `when.all` / `when` | `people: [{uid, slots}]` / `uid, slots` | When's good: everyone's availability / one person's changed (empty `slots` = cleared). |
| `devices` / `signin.alert` | `devices` / `device` | See *Identity* › Devices / Sign-in alerts. |
| `search.results` / `pinned` / `pins` | see `search` / `pin` / `pins` | |
| `space.game` | `sid, g, d` | Another Space player's game update. |
| `vault` | `wrap \| null` | Your Personal space's wrapped key changed (on another device, or just now). |
| `channel` | `channel` | Created (or later: updated). |
| `channel.archived` | `channelId` | |
| `watch.state` / `watching` | `state, now` / `sid, on` | See *Watch together*. |
| `voice` | `sid, channelId \| null, muted, deafened, screen?, resume?, prev?, lost?` | Broadcast to everyone **including the subject** — your own echo is how you learn your join landed. `lost`: it left because its socket closed (it may come back); `resume`/`prev`: see *Voice* › Keeping calls across reconnects. |
| `emoji` / `emoji.deleted` | `emoji` / `id` | `emoji` = added or renamed (replace by id). |
| `pending` | `message, uid, token?` | You're in the waiting room (instead of `ready`). Store `token` and `uid`. |
| `account` / `pin.reset` | `hasPin, kind, token?` / `uid, pin` | See *Identity*. |
| `join.request` / `join.resolved` | `user` / `uid, approved, by, user?` | Someone's waiting (owner/mods only) / was let in (with `user`, to everyone) or turned away. |
| `view` | `sid, view` | A session switched views. |
| `cursor` | `sid, view, a` | Another person's pointer (only sent to people on that view). |
| `notify` | `mode, topic, quiet` | Your push settings, to every device of yours when one of them changes them; subscribe to `topic` in the ntfy app. Also in `ready.notify`. `quiet`: see *Extras* › Quiet hours. |
| `ping` | `from, text` | Play a ping sound; show who and what. |
| `draw.*` / `drawing` | see above / `drawing { id, media, uid, ts, page? }` | Updates for people on the draw view (`draw.seg` carries `l` when it isn't 0, and `pg`; `draw.wipe {l, by, pg, all?}`; `draw.board { canvas, board }` when the board changes) / a picture of a drawing on the board (`/media/<media>`), to everyone. |
| `space.state` / `space.pos` | `players[], me` / `sid, x, y, d` | Positions on the space view; `me` = where you stood last time (null the first time) — spawn there. |
| `reaction` | `messageId, channelId, emoji, uid, on` | Someone added/removed a reaction. History messages carry `reactions: [{ emoji, uids }]`. |
| `signal` | `from: sid, data` | |
| `poll` / `sound` / `sound.added` / `sound.deleted` / `away` / `shelf` / `unread.counts` / `hang` / `hang.cancelled` / `hang.now` | | See *Extras*. `ready` also carries `sounds` and `hangs`; `notify` carries `quiet`. |
| `error` | `code, message, re?, id?` | `re` = the request type that failed (`id`: for an `edit`, its message). Codes: `already_hello bad_away bad_bitrate bad_chime bad_emoji bad_frame bad_game bad_gif bad_hang bad_image bad_index bad_json bad_key bad_kind bad_layer bad_login bad_name bad_pin bad_poll bad_position bad_quiet bad_role bad_roll bad_seal bad_slots bad_stroke bad_subscription bad_token bad_url bad_vault bad_version bad_video banned busy denied edited empty forbidden internal last_channel locked name_taken no_channel no_device no_emoji no_hang no_hello no_invite no_link no_message no_page no_peer no_pin no_request no_sound no_user no_version no_video not_in_voice pending pin_required slow_down stale_page too_long too_many unavailable unknown_type weak_pin` (`test/unit.test.mjs` checks this list against the server). Uploads have their own: *HTTP* › Failures. |

Shapes: `Channel { id, name, kind, position, lastMessageAt, bitrate? }` (`bitrate` on voice channels: bits/s for everyone in it, null = each person's own),
`User { id, name, color, lastSeen, role, avatar, look, away?, chime?, invitedBy?, invite? }` (`lastSeen` is always 0 now — there's no presence; `invitedBy`/`invite` only on waiting-room entries, see *Identity* › Waiting room),
`Session { sid, uid, client, voice: { channelId, muted, deafened, screen?, resume?, prev? } | null, view, watching? }`,
`WatchState { videoId | null, title | null, playing, position, at, by, queue: [{ id, title, by }] }`,
`Message { id, channelId, uid, body, ts, gif?, image?, editedAt?, reactions?, reply?, pinnedAt?, poll?, roll? }`,
`Reply { id, uid, channelId?, body (first 200 chars), gif?: true, image?: true, deleted?: true }` (`channelId` is missing only when the original is gone entirely),
`Stroke { id, uid, c, w, e, p, k?, text?, l? }` (a stored stroke, in `draw.state` and `draw.stroke`: `id` is the `sk` it was drawn with),
`DrawPage { id, createdAt, media?, savedAt?, savedBy?, pinnedAt?, downAt?, downBy?, artists?, dirty? }` (a drawing: see *Draw drawings and the board*),
`DrawVersion { id, ts, uid?, why: "save" | "auto" | "wipe" | "restore" | "leave", n, media?, now? }`,
`Gif { provider: "klipy", slug, title, width, height, mp4?, webm?, webp?, gif?, still? }`,
`Emoji { id, name, mime, uid, createdAt }` (`id` = first 32 hex chars of the image's SHA-256).
Times are ms since the epoch.
Message `ts` is strictly increasing server-wide, so it's a safe sort key.

## Presence (there is none)

Yap doesn't show who's online, on purpose: people should be able to drop in
and chill without being watched. The server only reveals a session while it
does something others share:
- `ready.sessions` and `session.join`/`session.leave` cover sessions **in a
  voice channel, on a shared view** (board, draw, space) **or in the Watch
  together audience** — plus your own current session in `ready`.
- When a session joins voice or a view, everyone gets `session.join` (with
  `voice: null, view: null`) followed by the usual `voice` / `view` message.
  When it leaves both, `voice`/`view` then `session.leave`.
- Connecting, idling in chat and disconnecting from chat send nothing.
  `User.lastSeen` is always 0.
- Clients show no online/offline dots, counts or "last seen", and no member
  sidebar; the member list is a People sheet opened on demand.

## Mentions

`@Name` mentions a member (the highlight, unread badge and sound in the app;
a push to them; their away reply to you). One rule on every side, in
`web/js/mentions.js` (the Worker imports it): the name in any case, not right
after a letter, digit or `@` (so no e-mail addresses), not followed by a
letter or digit, and never inside `code`, a link or a custom emoji token
(`<:name:id>`). Those three are covered up first and count as a word, so one
right against the name blocks it like a letter would: ``"`x`@Ben"`` and
`"<:wave:…>@Ben"` mention nobody, `"<:wave:…> @Ben"` mentions Ben. Longer names go first and
each mention counts once, so `@Sam Lee` mentions Sam Lee and never also Sam.
`@everyone` and `@here` mention everyone. Other clients should match it.

## Replies

`send { replyTo }` answers a message in the same channel. The message then
carries `reply: { id, uid, body, gif?, image?, deleted? }` — the original's
author and first 200 characters, filled in by the server (also in history),
so clients can show the quote without having the original loaded. If the
original is deleted later, `reply` comes back as `{ id, uid, body: "",
deleted: true }`. A reply counts as an @mention of the original's author
(highlight, unread badge, push) unless you're answering yourself. In your
Personal space, `replyTo` may point at any message you can read — that's
*Save to Personal* (see *Extras*); `reply.channelId` says where it lives.

## When's good

A shared when2meet-style planner, Monday–Sunday. Times are **slots** =
half hours since the Unix epoch (`floor(ms / 1_800_000)`), so everyone sees
the same moments in their own time zone.
- `when.get` → `when.all { people: [{ uid, slots }] }`, one entry per person
  (merged accounts' times are put together).
- `when.set { slots }` replaces your whole set (≤ 1000 slots, only from the
  start of last week to the end of the week after next are kept; empty =
  clear) →
  `when { uid, slots }` to everyone.
- **Clears every week:** slots before the start of last week (UTC Monday) are
  dropped by the server, and clients only show this week and next, so every
  Monday starts fresh.
- The web client is the reference: two grids (yours to paint, everyone's as
  a heat map), tap a cell to see who's free. Native apps open
  `/#place=when` in the browser.

## Space

A 2400 × 1600 top-down world. `web/js/space-map.js` has the map (rooms,
walls, furniture, seats, the fire, the water, the instruments, the track, the
gallery's frames) and `web/js/space.js` runs it; nothing about the map lives
on the server. Newcomers appear on the Plaza's left wing (around 450, 900).

**Rooms are voice zones.** Top row (y 100–556) Lounge, Cinema, Music, Arcade;
bottom row (y 1044–1500) Garden, Pond, Pitch, Campfire; the Gallery, a long
hall between them (720–1680 × 636–964, doors at both ends); everywhere else
(the wings and corridors round the Gallery, and the track round the edge) is
the Plaza, a zone of its own. A spot on a room's wall or in
its doorway counts as inside. Space voice is a per-device choice
(`yap.spaceVoice`): **"This room only"** (`room`, the default) = people in
your zone at 100 %, everyone else on Space at 0 %; `near` = full volume
within 260 units, fading to 12 % at 1100; `everyone` = no change. Use the
other person's last reported spot, ease the volume over ~0.4 s so doorways
crossfade, and leave people who are in the call but not on Space alone. In
`near` (and inside your own room) voices are also **panned left/right** by
where the person stands relative to you on screen: pan = clamp(dx / 400, −1, 1)
with the far ear never under 1/4 of the near one, and anyone within 60 units in
the middle (both ears full): near ear 1, far ear 1 − 0.75·|pan|; ease the pan with the volume. "Everyone" and screen-share sound are never panned. *(The iPhone/Mac app plays the call with its own engine, so Space's voice rules don't reach it yet.)*

**Mini-games** (`space.game { g, d }`). Nothing is stored, so whoever owns a
piece of state answers `sync`. People are named by the first 8 characters of
their sid (`id8`).

| `g` | `d` | Who sends it |
|---|---|---|
| `sync` | `{}` | You, each time `space.state` arrives (opening Space, reconnecting). Everyone who owns something answers: the ball's owner, whoever is "it", anyone with an effect or splashes (`fx`), anyone with a lap time (`lap`). You also send your own `fx`/`lap` then. |
| `ball` | `x, y, vx, vy, k, s: [blue, red], goal?` | The ball's owner: right after a kick, ~10×/s while it rolls, once when it stops, and to answer `sync`. |
| `tag` | `it, k, left, t: {id8: deciseconds}, by?` | Whoever is "it": on start, on each pass, every 3 s, at the end (`left: 0`), and to answer `sync`. |
| `fx` | `fire, wet` (ms left, 0–10000), `n?`, `by?`, `hit?` | You, about yourself: when you catch fire, get wet, or one puts the other out; every 1.5 s at most while you stand in it; and to answer `sync`. `n` = water balloons you've landed. `by` + `hit` = the balloon that just hit you (thrower's `id8`, the throw's `id`). |
| `throw` | `x, y, a, id` | You threw a water balloon from `x, y` at angle `a` (radians); `id` 0–999, counting up. |
| `lap` | `best, n, ms?` | You finished a lap (`ms`), or just your best and lap count (to answer `sync`). |

- **Ball** (radius 14, starts at the Pitch's centre spot 1490, 1272): walking
  into it kicks it (power ≈ 150 + 1.9 × your speed into it, ≤ 1100 units/s);
  the kicker sets `k + 1` and becomes the owner. Everyone rolls it forward
  locally (friction `v × e^(−1.3 t)`, walls and goal posts bounce at 0.72,
  stops under 12 units/s); only the owner's copy counts and only the owner
  scores. Accept an update when its `k` is higher, or equal from the current
  owner, or equal from a lower sid (two kicks at once) or when the owner has
  left. Goals: the mouths are 160 units tall at each end of the Pitch; into
  the right (Red's) net is a goal for Blue (`s[0]`), the left net for Red
  (`s[1]`). The scoring update carries `goal: 0|1` (which net); 1.8 s later
  the owner puts the ball back on the spot. When the owner leaves Space, the
  lowest sid still there takes the ball where it lies and sends it. Clients
  throw confetti over whoever kicked a goal in.
- **Tag** (90 s rounds): pressing T / the Tag button or stepping on the TAG
  spot (2080, 800) starts a round with you "it" (needs someone else on
  Space; `k` = max(k + 1, Unix seconds)). "It" passes it by touching someone
  (centres ≤ 52 apart, not in the first 0.6 s), never to someone sitting, and
  not straight back to `by` within 2.5 s; every pass is `k + 1` and adds
  "it"'s time to `t`. `left` = ms remaining; receivers count down locally and
  show `t` (plus the running time of whoever is it). Least time as it wins.
  Accept a higher `k`, or an equal one from "it" (or from a lower sid). If
  "it" leaves or goes 10 s without a beat, the lowest sid among the rest hands
  it to whoever was nearest (`k + 1`, no `by`); with nobody left to chase, the
  round ends.
- **Fire and water** (`fx`). Each client is the authority on its own person
  and says so; others just draw it until it runs out. Walking within 32 of the
  campfire (2100, 1272) sets you on fire for 5 s after you step off (not while
  sitting). Water soaks you for 6 s: inside the Garden fountain (within 78 of
  340, 1272), wading in the Pond (ellipse at 870, 1300, radii 160 × 160,
  except on the dock: x 845–895 from y 1066 to 1260, then x 815–925, y 1260–1320),
  or a water balloon. Water puts fire out; fire dries you off instead of
  lighting you if you're wet (then you're safe from it for 1.2 s). Draw
  flames and embers on burning people, drips and a wet sheen on wet ones,
  puddles behind wet people, and a puff of steam when an announcement cancels
  a running effect.
- **Water balloons** (`throw`): F / the Throw button throws one the way you
  face, from 36 units in front of you; 650 units/s, 520 units of range, one
  per 0.7 s. Everyone flies it the same way; it pops on a wall or at the end
  of its range. Only the person it hits decides it hit (within 32 of their
  centre, never the thrower): they get wet and send `fx` with `by` and `hit`,
  so everyone pops that balloon, splashes it on them and adds one to the
  thrower's count.
- **Race laps** (`lap`): the track is the lane between the outer wall and the
  rooms (x < 100, x > 2300, y < 100 or y > 1500), run clockwise. Crossing the
  start line (y = 800 on the left lane, going up) starts the clock; pass the
  corners in order (top-left, top-right, bottom-right, bottom-left: the
  100 × 100 squares in each corner) and cross the line again to finish a lap,
  which starts the next. Off the lane for 4 s, or 3 minutes on one lap, and
  the lap is dropped. Each runner times their own laps; the lap records board
  on the Plaza (where newcomers appear, centered at 440, 680) shows everyone's best.
- **Instruments** need no messages: everyone sees where everyone stands, so
  each client plays a key or pad when someone steps onto it, if *you* are in
  the Music room too (and not deafened). The floor piano: 12 white keys
  C4–G5, 32 wide × 150 tall from (1328, 150), black keys 20 wide × 92 tall
  centred on the line after white keys 0, 1, 3, 4, 5, 7, 8, 10. Drum pads
  (radius 32, y 420): kick at x 1400, snare 1480, tom 1560, hi-hat 1640.
- **The Gallery** shows the drawings on Draw's board and needs no `space.game`:
  send `draw.gallery` when Space opens (and on reconnect), then add each
  `drawing` as it arrives, newest first (one frame per drawing: a new picture
  of a drawing already hung replaces its old one, by `page`). Twelve frames to a wall, six on the
  top wall and six on the bottom one, left to right; more than twelve and you
  page through walls (your own page; nobody else's walls turn). Each frame
  shows the drawing at 112 × 70 with nearest-neighbour scaling (it's pixel
  art; a GIF shows its first frame) and a plate under it: the artist's name in
  their colour, the date. Frames: 122 × 80, x = 774 + 146·i for i = 0–5; the
  top row at y 664 (plate under it to 757), the bottom row at y 843. Stand in
  front of one (the aisle, y 757–843, over its width) without moving for
  0.45 s, or press E, and a viewer opens with the real image (GIFs play):
  previous/next through every drawing (← →), closes on Esc or when you walk
  more than 110 away; after Esc it won't reopen until you step to another
  frame.
- Validate everything you receive (numbers clamped, ids `[0-9a-f-]{8}`) and
  keep payloads under the 512-byte cap; the relay drops updates past
  ~15/s per sender without telling you.

## Draw layers (v0.38)

The page has three layers, shared by everyone: 0 = bottom (the default, and
every stroke from before layers), 1 = middle, 2 = top. A stroke's `l` says
which one it's on.

- **Drawing:** each layer is its own transparent sheet. Draw a layer's
  strokes in order on it (an eraser removes ink from **its own layer only**),
  make it crisp, then stack the sheets bottom to top on white paper. Live
  strokes go on their own layer too, so ink under a top layer stays under it
  while it's being drawn.
- **Which layer you draw on** is yours alone (default: bottom), and so is
  **hiding** one: a hidden layer just isn't shown on your screen. Choosing a
  layer, or drawing on it, shows it again.
- **Download and Share** export what you see (hidden layers left out). A
  picture for the board always has every layer.
- **Wipe:** `draw.wipe {l}` empties one layer for everyone (`all`: every
  layer). The server keeps the page as a version first, so History can bring
  it back; Undo can't.
- Older clients ignore `l` and draw everything as one layer until they update.

## Draw drawings and the board (v0.54)

Draw has many drawings, one on the **easel** at a time: the same one for
everyone on Draw, the one strokes go on. Next to it is a **bulletin board**
of the drawings people pinned.

- **A drawing** is a page of strokes; its id (`DrawPage.id`, "Drawing 12") is
  the strokes' `canvas`. `draw.state.canvas` says which is on the easel, and
  `draw.state.board` / `draw.board.board` list the drawings: the ones on the
  board (`pinnedAt`, newest pinned first), the ones taken down (`downAt`, by
  `downBy`), and the one on the easel even when it's neither. Each has its
  latest picture (`media`, `savedAt`, `savedBy`) and who drew on it then
  (`artists`); the easel's says whether it changed since (`dirty`).
- **Save to board:** the client draws the whole drawing (every layer) as a
  PNG and posts it to `/api/drawing?page=<easel>`; it becomes the drawing's
  picture and the drawing goes on the board. Saving again replaces the
  picture; a drawing keeps its place on the board.
- **Moving the easel** (`draw.new`, `draw.open`): before asking, the client
  saves the picture of the drawing on the easel when it changed since its
  last one (and, when that fails, doesn't move the easel and says so). The
  server keeps the drawing that leaves as a version and pins it if it has ink
  and never was pinned (a picture or not), so nothing drawn is lost to a new
  page. A taken-down one stays down. Everyone on Draw gets the new
  `draw.state` with `by` and `why`.
- **Strokes in flight:** strokes carry `pg`, the drawing they were started
  on. Clients drop `draw.seg`, `draw.stroke` and `draw.wipe` for another
  drawing than the one they show; the server keeps a late stroke on its own
  drawing.
- **Strokes and a dropped connection:** nothing answers a stroke, so a client
  keeps the ones it couldn't send, and the ones it sent in the last minute (on a
  connection that may have been dead already). When `draw.state` comes after a
  reconnect, those that aren't in it stay on the page and are sent again with
  the same `sk` (a few at once, then no faster than the server takes them), and
  the client asks for `draw.state` once more. The server keeps an `sk` once, and
  one that had arrived and was taken off meanwhile (an undo, a wipe) stays off:
  what the second `draw.state` still lacks is gone.
- **Versions (History):** the server keeps the ids of a drawing's live
  strokes as a version: when it's saved (with that picture), before a wipe,
  before going back, when it leaves the easel, and while people draw, before
  the first stroke after 3 minutes without a version. A blank page, or one
  exactly like the newest version, isn't kept again (a save then marks that
  version as saved). Strokes are never erased (undo, wipe and going back only
  mark them deleted), so going back is flipping those marks:
  `draw.restore {id}` deletes the strokes that aren't in the version and
  brings back the ones that are. Looking at a version (`draw.version`) is
  just for you; clients show it in place of the page, without other people's
  live strokes, and don't draw on it.
- **Space's Gallery** (`draw.gallery`, `drawing`) hangs the newest picture of
  each drawing on the board.
- **Older apps** send `draw.clear` (a new drawing), save pictures without
  `page` (of the drawing on the easel, pinned), and treat an unasked
  `draw.state` as a fresh state; they don't see the board.

## Extras (v0.36)

Thirteen small things picked on 2026-10-06. Everything here is
additive: older clients ignore the new message types and fields (they show
`/roll` results and poll questions as plain text, doodle reactions as a
`<d:…>` token).

### Links in messages (client only)
A bare `http(s)://…` runs up to a space, `<`, `>` or the `||` that closes a
spoiler. What closes the sentence or the formatting around it isn't part of it:
`. , ! ? ; : ' "`, `*` and `~`, and (on the web since 2026-12-24) a `)` with no
`(` in the link, so `…/wiki/Yap_(food)` is whole.

### Spoilers (client only)
`||like this||` in a message body is a spoiler: drawn as a solid block that
reveals on tap/click (per message, not remembered). Works inside replies,
search results, pins and quotes. Pushes say `▒▒▒` instead of the text.
Unclosed `||` is plain text. Not inside code spans. Find spoilers before links:
one that ends in a link (`||https://…||`) is a spoiler like any other (the web
and the pushes showed it in the clear until 2026-12-24).

### YouTube links → Watch together (client only)
A message whose body has a YouTube link (`youtube.com/watch?v=ID`,
`youtu.be/ID`, `youtube.com/shorts/ID`, `music.youtube.com/watch?v=ID`,
`m.youtube.com/…`; ID = `[A-Za-z0-9_-]{11}`) gets a small **▶ Watch
together** button under it (one per message, first link). Clicking sends
`watch.queue { add: ID }` (plays now if nothing is on) and opens Watch
together (native apps: `/#place=watch` signed in, see *Identity* ›
`device.handoff`).

### Quick switcher (client only)
Ctrl+K (⌘K on Mac) opens a small palette: type to filter channels, Places
(Draw, Space, Watch, When's good, the board, links), people (opens their
profile/People sheet) and a few actions (Settings, Search…). Enter opens the
top hit; ↑/↓ move; Esc closes. The last row is always **Search messages for
"…"**, which opens search with that text (search's own shortcut moves to
Ctrl/⌘+Shift+F; ⌘F on Mac in native apps).

### Links to places and channels (client only)
Every place and text channel has a link anyone here can open:
`https://<server>/#place=draw|space|watch|when|board` (the board only on a
server with one) and `https://<server>/#channel=<id>` (`&message=<id>` jumps
to a message, as pushes do). No invite key and no Personal space: a link is
for people who already use Yap. The web app keeps what's open in its address
bar (so it copies and shares like any page; not while it holds a sign-in pass,
nor in `&embed=1` pages), the header's link button copies it, and a click on
such a link opens it in the same tab (Ctrl/⌘/Shift-click: a new one), as does
one pasted into the address bar. One for a place this server doesn't have, or
a channel that's gone, says so. Opened signed out, it signs in first, then
goes there. Native apps may open these in the browser, or go there
themselves.

### Since you left
Clients already remember, per channel, the newest message time they've read
(`lastRead`). On opening a channel with unread messages, show a quiet
**"New since <time>"** divider above the first unread message, and a small
**Jump to first unread** pill when that divider is off screen. A **Catch up**
button (sidebar, only shown while something is unread) lists the unread
channels with counts and the first unread line; clicking one opens it at the
divider. Never a popup, never a badge for being away.
- `unread.counts { since: { [channelId]: ts } }` (≤ 50 channels) →
  `unread.counts { counts: { [channelId]: { n, first: { id, ts, uid, body } | null, mentions } } }`
  — `n` = messages after `ts` by other people (capped at 999), `first` = the
  oldest of them (body cut to 200), `mentions` = how many of them mention you
  (the *Mentions* rule: @you, `@everyone`/`@here`; or a reply to one of your
  messages). Channels you can't read are left out. Older servers send no
  `mentions` (treat it as unknown, not 0).
- Mentions that arrived while you were away: ask for counts on every `ready`
  (for the channels with something unread) and show `mentions` as the
  channel's mention badge and "for you" in Catch up, like a live mention. The
  web asks again a second after an unread message is deleted, and takes the
  count as it is: `n` 0 means nothing there is new any more.
  Catch up lists the channels that mention you first and offers **Mark all
  read** (every channel read up to its `lastMessageAt`).
- A device that has never read anything (a newcomer, or you on a new device)
  starts caught up: set `lastRead` to each channel's `lastMessageAt` on the
  first `ready`, rather than showing every channel unread since the beginning.
- When someone is let in (`join.resolved` with `approved`), the web shows a
  quiet line in the first text channel — "Cleo joined — invited by Ada"
  (from `join.resolved.user`, or the waiting entry's `invite.by` /
  `invitedBy`) — for that session
  only: nothing is stored, and it's never a popup.

### Save to Personal
Bookmark any message into your Personal space: send a note there with
`replyTo` = that message's id (any text channel you can read, or your own
Personal space). The body is your optional comment and **may be empty**. The
note carries `reply` like any reply, plus `reply.channelId` (every `reply` now
has `channelId`), so clients show the quote and jump to it. It's a reference,
not a copy: if the original is deleted, the quote says so. Encrypted Personal
space: the comment is sealed as usual, but the server still sees which
message you saved (say so in the UI the first time).

### Away messages (AIM style)
`profile { away: { text, until } | null }` — `text` 1–80 chars, `until` = ms
or null ("until I'm back"). → `user` to everyone; `User.away = { text, until,
since }` while it's on. It ends by itself: at `until` (clients hide it once
past; the server drops expired ones), or when you send a message 2+ minutes
after setting it (the server clears it and broadcasts `user`). Shown only in
context — in the People sheet, on someone's name/profile card, and as an
auto-reply: when you @mention or reply to someone who's away, **you alone**
get `away { uid, text, until }` (at most once per person per 10 min), shown
as a quiet line under your message: "Ada is away: at work til 6". Never a
dot, never in the channel list.

### Join chimes
Everyone hears *your* chime when you join their voice channel (instead of the
generic join blip). `profile { chime }`: a built-in id, `s:<soundId>` (an
uploaded clip, see Soundboard; `kind: "chime"`, ≤ 2 s), or null = `default`.
`User.chime` (absent = default). Built-ins are synthesized (no audio files),
identically in every client — each is a list of notes (Hz) played `step` s
apart, each `length` s long with a 12 ms attack and an exponential decay:

| id | notes | step | length | volume | wave |
|---|---|---|---|---|---|
| `default` | 659.25, 880 | 0.075 | 0.11 | 0.05 | sine |
| `ding` | 1318.51 | — | 0.5 | 0.08 | sine |
| `chord` | 523.25, 659.25, 783.99 | 0 (together) | 0.6 | 0.05 | triangle |
| `tada` | 392, 523.25, 659.25, 783.99, 1046.5 | 0.07 | 0.25 | 0.06 | triangle |
| `bubble` | 440, 660, 990 | 0.04 | 0.08 | 0.06 | sine |
| `knock` | 160, 160 | 0.16 | 0.09 | 0.14 | sine |
| `arcade` | 523.25, 783.99, 1046.5, 1567.98 | 0.05 | 0.09 | 0.04 | square |
| `none` | — | | | | |

Chimes play through the same volume cap and limiter as the soundboard, and
not at all while you're deafened or have "Sounds" off.

### Soundboard
Short clips anyone in a voice channel can play for everyone in it.
- **Upload:** `POST /api/sound?sid=&ut=&kind=board|chime&name=&emoji=` with a
  **WAV** body: PCM 16-bit, mono, 8–48 kHz, ≤ 5.0 s (`board`) / ≤ 2.0 s
  (`chime`), ≤ 480 KB. Clients decode whatever the person picked (mp3, m4a,
  ogg…), trim, mix to mono, resample to 24 kHz and encode WAV themselves. The
  Worker checks the header and length and **measures loudness**: `gain =
  min(1, 0.25 / rms, 0.71 / peak)` (≈ −12 dBFS RMS, −3 dBFS peak; never
  louder than uploaded); what's stored is those samples under a header the
  server writes, so every app reads the clip that was measured (an uploaded
  file's extra chunks, or a second `fmt `, could make another app read it at
  another rate). `name` 1–24 chars (board; chimes are named after
  you), `emoji` optional (one emoji). → `{ ok, sound }` and `sound.added
  { sound }` to everyone; a chime also sets your `User.chime` to `s:<id>`.
  ≤ 60 board sounds. Bytes at `/media/<media>` (`audio/wav`).
- `Sound { id, kind, name, emoji | null, media, gain, ms, uid, createdAt }`.
  `ready.sounds` = every live board sound and every chime someone uses.
- `sound.play { id }` (you must be in voice; board sounds only) →
  `sound { id, sid, uid }` to everyone in that voice channel, you included.
  1 per 3 s per person (2 burst), 4 per 10 s per channel; else `slow_down`.
- `sound.delete { id }` (uploader or owner/mod) → `sound.deleted { id }`
  (soft: chimes and old plays aren't affected).
- **Volume limit (every client):** play at `gain × your soundboard volume`
  (Settings › Voice, default 50 %, max 100 % — never above the clip's measured
  gain), through a limiter (threshold −12 dB, fast attack); at most 2 clips at
  once (a third stops the oldest); nothing while deafened; a "Mute soundboard"
  switch; ignore plays from people you've muted (per-person volume 0).

### Polls, /roll and /flip
- **Polls:** `send { channelId, body: question, poll: { options } }` — 2–10
  options, each 1–80 chars, no duplicates; question ≤ 300 chars; not in a
  Personal space. `Message.poll = { options, votes }` where `votes[i]` = uids
  who picked option `i` (one vote each; change any time). `poll.vote { id,
  option }` (`option` = index, or null to take your vote back) → `poll { id,
  channelId, votes }` to everyone. Deleting the message erases its votes.
  Clients turn `/poll Question | A | B | C` into this.
- **Dice:** a message whose whole body is `/roll [spec]` or `/flip` is rolled
  **by the server** (so nobody can fake it): body becomes the result text and
  `Message.roll = { kind: "roll" | "flip", spec, rolls, total }`. Specs:
  nothing = 1–100; `N` = 1–N (2–1,000,000); `XdY` or `XdY+Z`/`XdY-Z` (X 1–20,
  Y 2–1000, Z ≤ 1000). `/flip` → `rolls: [0|1]` (0 = heads), `spec: "coin"`.
  Body text: `🎲 2d6: 3 + 5 = 8`, `🎲 1–100: 42`, `🪙 Heads`. Bad spec →
  `error bad_roll`.

### Doodle reactions
React with a tiny drawing: draw in a small pixel box (default 48 × 48, drawn
at 2×, up to 3 wiggle frames like Draw), save as GIF/PNG ≤ 64 KB and ≤ 256 ×
256 via `POST /api/doodle?sid=&ut=` → `{ ok, id }`, then `react { id, emoji:
"<d:ID>", on: true }`. One doodle per person per message (a new one replaces
yours). Rendered like a reaction, bigger (about 2 lines tall), click to see it
large. Removing it, or deleting the message, erases the image. Doodle
*replies* are just a reply with a picture.

### Media shelf
`shelf { channelId, before? }` → `shelf { channelId, items: Message[],
hasMore }`: messages with a picture or GIF, newest first, ≤ 60 per page
(`before` = oldest `ts` you have). Shown as a grid (header button / channel
menu); clicking one jumps to the message. Encrypted Personal-space pictures
aren't found (they're inside sealed notes).

### Quiet hours
`notify.quiet { quiet: { from, to, tz, mentions, until? } | null }` — `from`
/ `to` = minutes after midnight (0–1439) in time zone `tz` (IANA, e.g.
`Europe/Rome`); the window may wrap past midnight (23:00 → 08:00); `mentions`
= let @mentions and replies through; `until` = ms: snooze **all** pushes until
then ("until tomorrow morning"), on top of the window. → `notify { mode,
topic, quiet }`; also `ready.notify.quiet`. The server holds back pushes
during quiet time (sign-in alerts always go through). Clients apply the same
rule to their own notifications and sounds-for-notifications.

### Hang reminders
Turn a When's good slot into a plan: `hang.set { at, title, channelId? }` —
`at` = a half-hour boundary (ms) between 5 minutes and 3 weeks from now,
`title` 1–80 chars, `channelId` = a voice channel or omitted → `hang
{ hang }` to everyone. `hang.cancel { id }` (maker or owner/mod) → `hang.cancelled
{ id }`. `Hang { id, at, title, channelId | null, uid, createdAt }`;
`ready.hangs` = upcoming ones (≤ 10; ones that started < 2 h ago included).
≤ 5 upcoming at once. **At `at`** the server (a Durable Object alarm) sends
`hang.now { id }` to everyone connected and **one** push — "🗓 Game night is
starting · Lounge" — to the people who marked that slot free in When's good
plus the maker (everyone with pushes on if nobody marked it), quiet hours
respected. Clients show a calm notice with **Join voice** while it's on.

## Encrypted Personal space

Optional end-to-end encryption for your Personal space. The server stores
only a wrapped key and ciphertext; reference code in `web/js/vault.js`
(WebCrypto only, tested in `test/vault.test.mjs`).
- **Space key K:** 32 random bytes, AES-256-GCM. Made once, when you turn it on.
- **Wrap** (`ready.vault`, `vault.set`, `vault`): `{ v: 1, iter, salt, iv, ct }`,
  base64url without padding. KEK = PBKDF2-HMAC-SHA256(passcode NFKC-normalized
  as UTF-8, salt (16 bytes), `iter` (600,000 when made by the web)) → 32 bytes;
  `ct` = AES-GCM(KEK, iv (12 bytes), K, AAD `"yap:wrap:v1"`) = 48 bytes.
  Wrong passcode = the GCM tag fails. Changing the passcode re-wraps the same K
  (old notes keep opening); "start over" makes a new K (old notes stay locked).
  Other devices can't tell those two apart without the passcode, so **any wrap
  change locks every other device** until the passcode is entered again.
- **Note body:** `"e1:" + base64url(iv(12) ‖ AES-GCM(K, iv, JSON, AAD "yap:note:v1"))`,
  JSON = `{ text, gif?, image? }` (`image` = `{ id, width, height, mime }`).
  Encrypted notes go in `body`; `gif`/`image` on the message stay empty.
- **Pictures:** `iv(12) ‖ AES-GCM(K, iv, bytes, AAD "yap:blob:v1")`, uploaded
  with `POST /api/blob?sid=&ut=` (opaque bytes, ≤ 1.9 MB) → `{ ok, id }`;
  fetch from `/media/<id>` and decrypt.
- **Devices:** each asks for the passcode once and keeps K in the platform's
  secure store (web: a non-extractable key in IndexedDB; desktop: OS keychain;
  Apple: Keychain), tagged with `wrap.ct` — if `ready.vault.ct` differs (reset
  elsewhere), forget the stored key. Wrap null = encryption off.
- Notes that don't start with `e1:` are plain. Turning encryption on (and
  "start over") seals them: `personal.plain` → encrypt → `personal.seal`.
  Do the same in every client that can set a passcode.

## Screen sharing

Inside a voice channel, over the same peer-to-peer connections as audio.
- The sharer sets `voice.state { …, screen: true }`; everyone sees `voice { …, screen: true }`.
- Video only goes to people who ask: a viewer sends `signal { to: sharer, data: { screen: "want" } }`
  (and `"stop"` when they close it); the sharer adds/removes a video track on
  that one peer connection (renegotiation is the usual perfect-negotiation dance).
  So a share costs upload only per actual viewer.
- `getDisplayMedia` in browsers (a window by default, or a whole screen / a
  tab; tab audio, or system audio for a whole screen on Windows). The web asks
  what to share and picks a preset (`SCREEN_QUALITY` in `web/js/voice.js`):
  **Smooth** 1080p 60 fps ~8 Mbps per viewer (`contentHint: motion`,
  maintain-framerate, H.264 first for hardware encoding), **Sharp** 1440p
  30 fps ~6 Mbps (detail, maintain-resolution, VP9 first), **Max** up to 4K
  60 fps ~25 Mbps. Bitrate is per viewer (mesh), so Max suits one or two.
- Tab/system audio rides on its own audio track (a second audio section
  after the voice) and is music, not speech: stereo, `contentHint = "music"`,
  at least 160 kbps (see *Voice* › Opus tuning — every audio section is
  tuned, not just the first).
- Quality (Smooth / Sharp / Max) and Share sound can change while sharing;
  so can what's shared ("Share something else": a `replaceTrack`, no
  renegotiation).
- **Codecs:** every client offers and accepts H.264 constrained baseline
  (`profile-level-id=42e01f`, `packetization-mode=1`) for screen video. The
  web's presets may put another codec first but never drop H.264; the
  native apps may offer only H.264 (hardware encoding on Macs).
- **Receiving:** don't rely on stream ids. After each negotiation, the screen
  is every transceiver except the voice one (the first audio section) that
  the far side sends on: its video, plus a later audio section for its sound.
- **Sending:**
  - Encode only for people who asked, and nothing at all while nobody watches.
  - When a viewer watches again, reuse their transceivers (flip the direction)
    rather than adding new ones, so the description doesn't grow.
  - Share sound off = `replaceTrack(null)` on a sound track that stays
    negotiated. A native sharer's sound must leave out Yap's own audio, so
    the call never goes back into the call (macOS `excludesCurrentProcessAudio`,
    Windows process loopback); where that's impossible, no Share sound.
  - Keep sending a still picture at least once a second: viewers read 3 s
    without a frame as paused. Send a keyframe to a new viewer at once.
  - Forget who asked when the share stops.
- **What people see** (same words in every client): the sharer sees
  `Watching: Ana, Ben` or `No one's watching yet`; a viewer sees
  `Connecting to Ana's screen…` until the first frame, `Ana's screen is
  paused.` after 3 s without one, and `Ana stopped sharing.`, after which the
  viewer closes itself 2 s later. Viewers get Full screen (or double-click),
  Pop out, Stop watching, and their own volume for the share's sound (0–100 %,
  per person, separate from that person's voice volume).
- **Who can share:** the web (`getDisplayMedia`), the desktop app (macOS
  ScreenCaptureKit, through Apple's own picker on macOS 14+ and its own list
  on 12.3–13; Windows Graphics Capture; Linux X11; not Wayland yet), the Mac
  app (ScreenCaptureKit, picture only for now) and the iPhone/iPad app (a
  ReplayKit broadcast extension: the whole screen, picture only; the
  extension hands each scaled picture to the app, which encodes and sends it
  like any share). Every client can watch.
- Leaving voice stops sharing.

## Watch together

One shared YouTube player for the whole server (a place in the sidebar).
- `WatchState` is stored in the Hub. Where the video is now =
  `position + (playing ? (serverNow − at) / 1000 : 0)`; estimate `serverNow`
  as `Date.now() + (msg.now − Date.now() at receipt)`.
- Clients play it in a `youtube-nocookie.com/embed/<id>?enablejsapi=1` iframe
  controlled with postMessage (no YouTube script runs in Yap's page), seek when
  they drift more than ~1.5 s, and report `watch.next` at the end.
- Volume is each person's own. The audience = sessions with `watching: true`
  (they count as visible, like voice); they stay in it while browsing the
  app (a mini player keeps going), and joining voice is independent.
- Titles come from YouTube's oEmbed, fetched by the Worker (not the browser).
- The embed's postMessage protocol (JSON strings, each with `id` and
  `channel: "widget"`; web reference: `web/js/watch.js`): after the iframe
  loads, send `{event: "listening"}` every 250 ms until the player answers
  (`initialDelivery`, then `onReady`); then `{event: "command", func, args}`
  (`playVideo`, `pauseVideo`, `seekTo [s, true]`, `loadVideoById [id, s]`,
  `setVolume [0–100]`, `mute`/`unMute`). It reports `infoDelivery`
  (`currentTime`, `playerState`, `duration`, `videoData.video_id`, ~1×/s while
  playing) and `onStateChange` (-1 unstarted, 0 ended, 1 playing, 2 paused,
  3 buffering, 5 cued). Pass `origin=<your origin>` in the embed URL, and send a
  Referer (web: `referrerpolicy="strict-origin-when-cross-origin"` on the
  iframe; Yap's pages send none) or YouTube refuses to play (error 153).
- Only a change the person made in their own player is shared: ignore state
  changes for ~1.5 s after commands you sent, and anything while the app is
  in the background (phones pause video on their own).

## Custom emojis in text

A custom emoji inside `body` is the token `<:name:id>` (Discord's format).
Clients turn `:name:` into the token when sending (known names,
case-insensitive, never inside code), and render tokens as inline images
from `/emoji/<id>`. Render as ~22 px inline, or 48 px when the message is only
1–8 emoji. Because the token carries the id, renaming or deleting an emoji
never breaks old messages. Elsewhere (notifications, previews) show `:name:`.

## GIFs

GIFs come from [KLIPY](https://docs.klipy.com) (Tenor's API shut down
2026-06-30). Get the app key from `/api/config`; `null` means the server has
no key — hide or disable the picker.

KLIPY's integration rules, which every client must follow:
- Call `https://api.klipy.com/api/v1/{appKey}/gifs/{trending|search|recent/{customer_id}}`
  **directly from the client** — never through the Yap server.
- Load media straight from the returned `static*.klipy.com` URLs, unmodified.
  Don't cache or re-host it.
- Show search and trending results in the returned order, in their own grid.
- Show KLIPY branding in the picker ("Powered by KLIPY").
- `customer_id` = first 16 bytes (hex) of `SHA-256("yap:" + uid)`. That gives
  a stable, anonymous id, shared across all clients so "Recent" follows the user.
- After sending, `POST /gifs/share/{slug}` with `{ customer_id, q? }`. That feeds
  "Recent".

To send, map the item's `file.md` to a `Gif` (`md.mp4.url` → `mp4`, … ,
`md.jpg.url` → `still`; `width`/`height` from the same size) and send it as
`gif`. The server rejects any media URL that isn't `https://static*.klipy.com/…`,
because an arbitrary image URL could log the IP of everyone who views the
message. Render it at its aspect ratio (Yap uses a 300 px box): video (mp4,
then webm) when available, otherwise webp or gif, with `still` as the poster.

## Voice

Voice is a **WebRTC mesh**: each pair of people in a channel holds one direct
`RTCPeerConnection` with a single bidirectional audio transceiver. Audio never
goes through the server. Any WebRTC stack works (libwebrtc, webrtc-rs, Pion,
libdatachannel) as long as it speaks Opus.

**Who connects to whom**

1. Fetch `/api/ice`, open the mic, send `voice.join`.
2. When **your own** `voice` echo arrives with the channel, create a
   connection to every session already in that channel and **offer** (add one
   `sendrecv` audio transceiver). The server orders events, so everyone
   agrees on who was there first.
3. People already in the channel **don't** offer to a newcomer; they create a
   connection when the newcomer's offer arrives and answer it, putting their
   mic on the offered transceiver (`sendrecv`).
4. When a session's `voice` event moves it out of your channel (or
   `session.leave`), close that connection — unless it's a call you're keeping
   across a reconnect (next section).

**Renegotiation & glare:** use *perfect negotiation*. The session whose `sid`
is lexicographically **larger is polite** (rolls back on a colliding offer);
the smaller one ignores colliding offers.

**ICE restarts** (the path died: Wi-Fi → cellular, a NAT rebinding, a laptop
waking up). The **impolite** side restarts ICE once `connectionState` has been
`disconnected` for **3.5 s**, or at once on `failed` — after fetching
`/api/ice` again (relay credentials can expire) and applying it with
`setConfiguration`. The **polite** side does the same after 10 s, in case the
other app only restarts on `failed`; perfect negotiation sorts out a clash.
Keep trying every 10 s while it's down. After the third try, if the other
side keeps calls across reconnects (`Session.voice.resume`), the impolite
side throws the connection away and offers a new one (the other side sees a
new DTLS fingerprint and follows: *Keeping calls across reconnects* ›
fresh start). Measured with the old path killed for good: audio back after
~10 s (it was ~16 s, waiting for `failed`). *(Older apps restart only on
`failed`, impolite side only; they still interoperate.)*

**`signal.data`** is exactly one of:

```json
{ "sdp": { "type": "offer" | "answer", "sdp": "v=0..." } }
{ "candidate": { "candidate": "candidate:...", "sdpMid": "0", "sdpMLineIndex": 0, "usernameFragment": "..." } }
```

Apply signals from a peer strictly in order (queue them); don't send
end-of-candidates (`null`). The server drops a candidate whose
`sdpMLineIndex` isn't a whole number from 0 to 63 (older iPhone/Mac apps
crash on one that doesn't fit 32 bits); clients still check what peers send.

**Opus tuning.** Before setting each local description (offer *and*
answer), rewrite the Opus `a=fmtp` line of **every audio section** (keep
existing params, override these). These describe what *you* want to receive:

```
minptime=10;useinbandfec=1;usedtx=0;stereo=1;sprop-stereo=<1 if you send stereo there>;
maxaveragebitrate=<your quality setting, bps>;maxplaybackrate=48000;sprop-maxcapturerate=48000
```

The first audio section is the voice (`sprop-stereo=1` only in music mode).
Any later audio section is a screen share's audio (see *Screen sharing*):
`maxaveragebitrate` = max(your setting, 160000), and `sprop-stereo=1` where
you're the one sending it (the section is `sendrecv`/`sendonly` in your
description).

**No `transport-cc` on audio.** In every audio section, also drop the
`a=rtcp-fb:<pt> transport-cc` lines and the
`a=extmap:<id> http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01`
line. With it, libwebrtc's bandwidth probing pads audio-only calls (measured:
~18 kbps per direction per person on a clean network, ~500 kbps at 5 % loss)
and gains nothing, since Opus runs at a fixed target. Video sections (screen
sharing) keep it. An answer can't add back what an offer left out, so
stripping your own description is enough whoever offers. *(All three clients
strip it: the web in `tuneOpus`, Apple in `SDPTuner`, and the desktop by
registering the transport-cc interceptor for video sections only, since
webrtc-rs refuses an edited local description. A native client built on another stack must do the
same, or native ↔ native calls pad again.)*

Also cap your own sender: `encodings[0].maxBitrate = <your setting>`,
`priority`/`networkPriority = "high"`. In practice each person's audio goes
out at **their own** setting: browsers (and libwebrtc) don't hold their encoder
to the receiver's `maxaveragebitrate`, so a 510 kbps sender sends 510 to a
128 kbps listener (measured 2026-10-11); the receiver's value is a request, not
a cap. Default 128 kbps; offer 64/96/128/256/510. Next to 256 and 510, clients
say: "No dropout protection at this quality (each bit of voice no longer fits
twice in a packet), and several times the upload for each friend in the call."
(Opus is "pretty much transparent" at 128 kbps per Xiph; a few hard music
samples stay detectable for trained listeners up to 160–192 kbps.)

**Redundancy (RED, RFC 2198) on the voice.** In the voice section (the
first audio section), offer and answer `red/48000/2` with
`a=fmtp:<red pt> <opus pt>/<opus pt>`, listed **before** Opus in the `m=`
line, so each voice packet also carries the 20 ms frame before it. A lost
packet is then rebuilt from the next one, word for word, instead of being
patched over (Opus FEC only rebuilds a rough version, and nothing survives two
lost in a row). Rules:
- Keep Opus in the list and never require RED: with an app that doesn't offer
  it, the call is plain Opus, exactly as before.
- Voice only. A screen share's audio sections stay plain Opus (don't put RED
  first there).
- One earlier frame (distance 1). Leave the copy out of a packet when it would
  be over 1023 bytes (RFC 2198's block length; only near 510 kbps) or make
  the packet's payload over 1200 bytes; a RED packet may carry the primary
  block alone.
- Receiving: use a copy only for a frame whose own packet never arrived (by
  RTP timestamp, before its turn to play), and never twice. A copy for a frame
  already played or patched over is dropped.
- Opus keeps your quality setting; the copy rides on top, so a 128 kbps voice
  takes about 256 kbps on the wire per person you talk to. Where a stack counts
  the copy against `maxBitrate`, raise the cap so the Opus target itself stays
  at the setting (measure it). Neither Chrome nor libwebrtc counts it; the
  desktop doesn't either.
- A 20 ms frame and its copy fit 1200 bytes only up to ~230 kbps, so at 256
  and 510 kbps every packet carries its primary alone: no protection there.
- Stats name the codec inside (`audio/opus`) even when RED is in use; check
  the descriptions, the bytes per packet (~647 vs ~321 at 128 kbps) or the
  receiver's `packetsDiscarded` (one unused copy per packet in libwebrtc).
- Each side sends with the first codec of the *other* side's description,
  so a RED-first app already receives RED from any libwebrtc peer.

Measured through the impairment proxy (128 kbps, 30–60 s, the same drops
with and without, audio patched over off → on): web ↔ web 2 % loss 2.0 →
0.07 %, 5 % 4.0–5.4 → 0.16–0.39 %, Wi‑Fi-like 2.6–2.8 → 0.07–0.19 %,
cellular-like 4.6 → 0.31 %; iPhone ↔ web cellular-like 4.3–4.9 → 0.3–0.44 %;
desktop ↔ web (what Chrome patched) Wi‑Fi-like 2.45 → 0.21 %, cellular-like
4.08 → 0.53 %, 5 % 5.30 → 0.27 %. About 130 → 260 kbps on the wire.
*(Web: browsers send RED only when it's first in the negotiated list, so the
web puts it first with `setCodecPreferences`. Apple: libwebrtc packs and
unpacks it once negotiated (no field trial). Desktop: webrtc-rs only carries
the packets; the app packs and unpacks them itself, finds the voice by
transceiver id 0 and sets a share's sound sections Opus-first explicitly.)*

**Transmit gate** (mute, voice activity, push-to-talk) = stop sending audio
frames / disable the track, *not* renegotiation. Mute + deafen state is
broadcast via `voice.state` purely for display. Gate on the audio path itself
(the capture callback / an audio-thread processor), never from a UI timer, and
measure the level *before* the gate so the meter keeps working. What every
client should do (the web's is `web/js/gate-worklet.js`, with tests):

| | |
|---|---|
| Noise suppression | **Noise suppression** (on by default): WebRTC's own, what browsers run for `noiseSuppression: true` (the desktop runs the same through `sonora`, at High; the iPhone/Mac app has Apple's voice processing and WebRTC's own). It only learns the room's steady noise, so fans and hum come down (about 20 dB) and a laugh, a shout or singing is left alone; typing mostly comes through. **Stronger noise removal** (Advanced, off by default, needs Noise suppression on; web and desktop): RNNoise instead, never both. It also takes out typing and clicks, but it's trained on speech, so it treats a hard, high-pitched laugh, a shout or singing as noise and can take 20–60 dB off it: **loud, lasting sounds get past it.** On the mic as RNNoise gets it (after echo cancellation), a 10 ms block is *loud* at −40 dBFS or more and 15 dB or more over the room's noise floor (measured like the gate's, below); when 3 of the last 8 blocks were loud and RNNoise took more than 6 dB off this one, crossfade (10 ms) to the plain mic, lined up with RNNoise's own delay, for 250 ms, renewed while it stays loud and lasting; then back over 10 ms. Each block decides the next. A key click (one loud block) or a fan (never 15 dB over the floor) doesn't trip it. |
| Mic volume | your own gain on the processed mic (after noise removal), **first**, so the level, voice activity, the meter and what's sent all hear it. Setting: **Mic volume**, 0–200 % (stored 0–2), default 100 %, per device; it changes live. Past 100 %, a soft limiter: straight through up to −1 dBFS, then `k + (1 − k)·tanh((|x| − k)/(1 − k))` with `k` = −1 dBFS, so it never goes past 0 dBFS. At exactly 100 % leave the samples alone. "Too loud (clipping)" is judged on the mic *before* the gain (only the system's input level fixes that); the limiter working hard (the gained peak at −1 dBFS or more, three times in 2 s, like clipping) says **Too loud: turn Mic volume down** instead. |
| Level | RMS over 10 ms blocks of the processed mic (after noise removal and Mic volume), in dBFS |
| Voice activity opens | above `max(sensitivity, noise floor + 12 dB)`, the latter capped at −30 dBFS. Sensitivity default −50 dBFS RMS. |
| …stays open | while above `max(sensitivity − 6 dB, noise floor + 8 dB)` (hysteresis), then a **450 ms hold** |
| Noise floor | the quietest 10 ms block in each 500 ms, the quietest of the last 8 of those (ignore digital silence) |
| Pre-roll | voice activity only: send audio **40 ms late**, so opening includes the 40 ms before the trigger (first syllables aren't clipped). Never in push-to-talk or always-on. |
| Push-to-talk | open while held, plus a **200 ms tail** after release. A key you may have let go never keeps it open: losing the window's focus lets go, and so does ⌘ (macOS sends a page no key-up for a key let go while ⌘ is down), until the key repeats without ⌘. Shift, Control, Option and ⌘ as the key are read from the events themselves: any other key whose event says it's up lets go too (except while AltGr is down, when Windows says Control and Alt are up). |
| Fades | 5 ms in, 15 ms out (no clicks) |
| Music mode + voice activity | behaves as always-on (a gate cuts quiet passages out of music) |
| Mute / deafen | a hard switch outside the gate, so it holds even if audio processing stalls |
| Talking while muted | measure the level before the mute; when the gate *would* open (or push-to-talk is pressed) while you're muted, show "You're muted" by the Mute button, at most once every **5 s**. Only the first of those since you muted (or joined a call muted) plays a soft blip; after that it's just the words, so staying muted while you talk to someone in the room doesn't beep every 5 s. The first time ever on a device, say once what that sound means ("That sound means you're muted. Turn it off in Settings › Voice."). Neither while another of your own devices is in the same call, unmuted (you're talking through that one). Setting: **Remind me when I talk while muted** (on). |
| Push-to-talk click | a quiet click, for your own ears only, when push-to-talk opens and when it closes (after the tail). Setting: **Push-to-talk click** (on). |
| Double-tap to stay live | push-to-talk pressed twice within 400 ms latches it open ("Live — tap to stop" by the button); the next press closes it. It lasts for that call: leaving, or moving to another channel, ends it too, and a call never starts with it on (a dropped connection is the same call). |
| Push-to-mute | while a push-to-mute key is held you're muted (a "cough button"), whatever the mode. Nothing is saved or sent (`voice.state` unchanged; others hear silence), and it never sets off the talking-while-muted reminder. |

*(Reading the level from WebRTC stats instead of the samples: a media
source's `totalAudioEnergy` adds up each 10 ms frame's **peak**, not its RMS,
so on speech it reads about 9 dB hotter than the table's RMS — 10 dB on noise,
3 dB on a pure tone. Correct it by −9 dB, as the Apple app does, or the same
sensitivity means a different thing. Where a stack has no hook on the send
path (Apple's WebRTC SDK), the 40 ms pre-roll and the fades can't be done;
libwebrtc's own ~3 ms ramp keeps it click-free.)*

**Speaking indicators** come from each receiver's RTP audio level
(`getSynchronizationSources()[0].audioLevel` in browsers; the
`ssrc-audio-level` header extension elsewhere) — nothing goes over the
socket.

**Connection hints** (each client on its own; nothing on the wire). Next to a
person in your call, a quiet word, and only when something's off:
- *weak connection* — more than 3 % of their audio concealed (patched over
  after lost or late packets: `concealedSamples − silentConcealedSamples`
  over `totalSamplesReceived`) or a round trip over 300 ms, judged every 2 s
  while they're actually sending (≥ 30 packets/s), never in a connection's
  first 10 s (the jitter buffer is still settling); shown after 3 bad
  readings in a row, gone after 3 good ones.
- *needs the voice relay* — ICE `failed` and the server's `/api/ice` has no
  TURN server (*can't connect* when it has one).
- *reconnecting…* — their socket dropped and you're keeping the call (next
  section).
- **Your own connection** (about you, next to your name or the voice panel):
  from each peer's `remote-inbound-rtp` (what they report receiving from
  you: `fractionLost`, `roundTripTime`), judged every 2 s while you're
  sending: when more than 3 % of your audio is lost for **most** people in the
  call (or the only one), after 3 bad readings in a row, show "Your connection
  is dropping some of your audio"; gone after 3 good ones. Nothing on the wire.

**Your volume, on the row** (each app; nothing on the wire). Next to someone in
a voice channel, when you've changed how loud they are for you: their level
("60 %", "150 %"), or a muted-speaker glyph at 0 %; when someone you've turned
to 0 % talks, their ring shows dimmed. On computers, Ctrl/⌘ + scroll over
their row changes it in 5 % steps.

**Shared media, for yourself** (each app; nothing on the wire). Every app has
its own volume for Watch together and for each screen share's sound, kept on
the device. **Lower shared media while friends talk** (Settings › Voice, per
device, off by default): while anyone else in your call is speaking, Watch
together and screen-share sound ease to 50 % of your volume (over ~150 ms),
and back over ~600 ms once nobody has spoken for 1 s; it never changes the
volume you saved.

**Call report** (each app on its own; nothing on the wire). Every app keeps
notes on the call you're in and on the last one you left, so a call that
sounded off can be looked into afterwards. **Copy call report** (in the call's
⋯ menu or voice panel) and **Copy last call report** (Settings › Voice) put it
on the clipboard as plain text; the toast says "Call report copied." It
never leaves the device by itself and holds no IP addresses, no message text
and no keys. Kept after you leave: the web in `localStorage` (the last one),
the apps in their own data folder (the last three; the iPhone/Mac app's Settings › Voice › **Earlier calls** copies the two before the last, so a call that went wrong can still be sent after joining another). Contents, in this order:
1. **Header:** `Yap call report`; the app, its version and build; OS and
   device; the channel's name; when the call started (local time) and how long
   it lasted; your settings (quality, and the channel's if set; input mode:
   voice activity with its sensitivity / push-to-talk / always-on; noise
   suppression; echo cancellation; automatic gain; music mode; hide my IP;
   iPhone: high-quality headphone audio and the mic mode iOS reports); your
   audio devices or route as the OS names them.
2. **People** (everyone who was in the call with you), one block each: name;
   how you were connected (direct or relay, and the local ↔ remote candidate
   *types* only: host, srflx, prflx, relay); the codec each way (`red+opus` or
   `opus`) and the Opus fmtp you sent; kbps sent and received (median); round
   trip (median, and the worst 2 s reading); lost packets (% of expected);
   audio patched over (`concealedSamples − silentConcealedSamples` as a % of
   `totalSamplesReceived`); how many packets RED rebuilt, where the stack says (the desktop does;
   Chrome and libwebrtc don't, so the web and Apple apps show copies received);
   jitter buffer delay (median); ICE restarts, connection rebuilds and
   reconnects kept; how long *weak connection* showed; and what they report
   receiving **from you** (`remote-inbound-rtp`): "they lost X % of yours",
   with their round trip.
3. **Timeline**, as `+mm:ss` since you joined (`+h:mm:ss` past an hour):
   joining (and who was there), people joining and leaving, connection
   states, ICE restarts, your socket dropping and coming back, settings
   changed mid-call, audio route changes, interruptions (iPhone), network
   changes (Wi‑Fi ↔ cellular), *weak connection* on and off, and why the call
   ended. Plus a line per person every 10 s for the first minute, then every
   minute: `Ana: rtt 38 ms, lost 0.4 %, patched 0.1 %, 129 kbps in, 131 out`.
   At most 2,000 timeline lines (the oldest go first; the summary never does).

**OBS links in a call** (2026-10-11). An OBS link (`client: "obs"`) listens
only while its account is in that voice channel, or for **5 minutes** after
it left: the server refuses its `voice.join` otherwise (`not_in_voice`,
"Waiting for <name> to join <channel>.") and, when the 5 minutes pass, takes
it out (`voice { sid, channelId: null }`, no `lost`, then `session.leave`); a
reconnecting OBS page may rejoin within the 5 minutes, and the account coming
back cancels them (test servers: `TEST_OBS_GRACE`, seconds). The OBS page watches `voice` events
and joins again as soon as its account is back. Every OBS link **follows its
account** (2026-11-21, maintainer: "it should always be for every channel";
`&channel=` in older links is ignored): it joins the channel its account is
in, moves when the account moves (an ordinary `voice.join` of the new
channel, which the server allows because the account is there), and when the
account leaves voice it stays for the 5 minutes, then waits for the account
to join any voice channel ("Paused: waiting for <name> to join a voice
channel."). Nothing changes on the server; with the account in two channels
from two devices, the last one it moved to wins. What clients
show: while the account is in the call, nothing (the OBS link is invisible,
no chimes); while only the OBS link is there, the account's name in that
channel **greyed out** (an in-between state, not a call member: no volume, no
ring), with "<name>'s OBS is still listening". The OBS page itself says
"Paused: waiting for <name> to join <channel>." while it can't listen.

**Playing it.** The OBS page plays the call the way VDO.Ninja's OBS view does:
it connects to everyone in the call except other OBS links (its own account
included) and plays each person's track straight from a media element at full
volume, with no mic, gate, audio graph, per-person volume or limiter (OBS sets
the volume). It uses the browser's own jitter buffer and packet size, and plays
an element again if it pauses (on `pause`, and a check every 3 s). Its
descriptions are tuned like everyone's (stereo=1 keeps libwebrtc senders in
Opus's "audio" mode, measured closer to the original than VDO.Ninja's mono
default). Yap's gate sends exact digital silence in a pause, and OBS's browser
(CEF) drops its capture 2 s after Chromium calls a page silent (under −72.25
dBFS for 2 s), cutting the next words; VDO.Ninja's ungated senders never send
that silence. So once nobody has been heard for 1 s (every RTP audio level
under −60 dBov), the page plays a 20 Hz tone at −60 dBFS and fades it out
within ~100 ms of anyone being heard (`&keepalive=0`: never). Measured (the
real app in Firefox and Chrome at 510 kbps): 0.03 dB from the original
spectrum, no concealment, a click ~40–60 ms after it leaves the sender.

### Keeping calls across reconnects

Audio goes peer to peer, so a dropped WebSocket doesn't have to cut a call:
every deploy restarts the server and drops every socket, Wi-Fi blips, phones
wake up. Clients that support it keep their peer connections while the socket
is down and move them to the new session id afterwards — same
`RTCPeerConnection`, no new ICE or DTLS, no gap (measured: a 0.5–0.7 s
silence and 3–5 chimes before; nothing now). It's optional and per pair: a
client that does none of this works exactly as before, and two people only
hand over when **both** do it.

**On the wire**
- `ready.resumeKey` — this session's resume key: base64url (43 chars) of
  HMAC-SHA256(server secret, `"voice-resume:<sid>:<uid>"`). Keep it to
  yourself; it's only good for this session and this account. The secret is
  random, made once and kept by the server, so keys still check out after a
  deploy, when the server remembers nothing else about old sessions.
- `voice.join { channelId, muted, deafened, resume: true }` — "I keep calls
  across reconnects". Echoed as `resume: true` in `voice` broadcasts and in
  `Session.voice`, so everyone knows who can hand over.
- `voice.join { …, resume: true, prev: <old sid>, proof: <old session's resumeKey>, screen? }`
  — this join continues `prev`'s call. The server accepts it only if `proof`
  is `prev`'s key **for your account** (another account can never take a
  session over, even holding its key). Accepted: `voice { sid: <new>,
  channelId, …, resume: true, prev: <old> }` to everyone, you included — your
  echo **with** `prev` = handed over; **without** `prev` = refused, join as a
  newcomer. `prev` stays in that session's `voice` messages and
  `Session.voice.prev` until it leaves voice, so people who connect later can
  still match it. `screen: true` keeps a screen share going.
- If the server still holds the old socket (half-dead), it announces the
  resume first, then drops the old session as usual (`voice {sid: old,
  channelId: null, lost: true}`, `session.leave`) and closes it with 4000.
  Until then your new `ready.sessions` may still list your own old session:
  that's you, not someone to call. Leave it out of the people you offer to
  (and of the list), and ignore its later `voice`/`session.leave`, or you
  call yourself and then show yourself as "reconnecting…".
- `voice { sid, channelId: null, lost: true }` — that session's socket closed
  while it was in voice (no `voice.leave`). It may come back as a `prev`. A
  deliberate `voice.leave` never carries `lost`, and neither does a session the
  server ended (since 2026-12-27; banned, or its device signed out): it isn't
  coming back, so nobody keeps their side.
- **Banned or signed out in a call, your own side:** leave the call and close
  the mic at once (`error` `banned`/`denied`, a close with 4001 or 4003 "wrong
  invite key", or any `error` to the `hello` of a reconnect: `bad_token`, but
  also `internal` or `bad_version`, since the sign-in screen shows then).
  Audio goes straight between people, so it would go on without the server.
  Nothing offers that call again, also when it had already ended here before
  you heard (*Away for 5 minutes or more*, then signed out). The others also
  let go of anyone they're keeping ("reconnecting…") when a `user` event says
  that account is `banned`, or when `ready.users` doesn't list it after a
  reconnect of their own (they missed the event).
- **Your own `voice` echo can be late:** it answers what you sent, not what you
  want by now (Join, then Leave or another channel, before the first answer; a
  mute just before *Away for 5 minutes or more* ended the call). The server
  answers in order, so every client keeps the joins and leaves it sent on this
  connection, and works out what's still to come from the last place the server
  told it: a join is the channel, a switch is `null` and then the channel, a
  leave is `null`, and what changes nothing (a join of the channel you'll be in
  by then) gets no answer. A new connection starts with nothing to wait for.
  The same logic in all three: `web/js/voice-asks.js`, `VoiceAsks` in
  `desktop/src/core/voice.rs` and `VoiceAsks.swift`. Then:
  - You're in a call only when the last of them is here and it's the channel
    you want. Anything before that would put you in a call you've left.
  - A `null` you're waiting for isn't the server taking you out, also when you
    want that same channel again (another channel and straight back; Join,
    Leave, Join): the mic and a screen share stay on.
  - A join for the channel the server already has you in (you had passed over
    its answer, on your way to another one) isn't answered: enter the call as
    you send it.
  - Send `voice.state` whenever you enter a call: a mute, deafen or share since
    that join was sent is in nothing the server has. (It tells the others only
    when something changed.)
  - Send a join only once you've had `ready`: before it, a Leave can't take it
    back.
- **A refused join** (`error` with `re: "voice.join"`; `no_channel` for a
  channel archived a moment ago) is the only answer to that join, and it leaves
  you where you were. So take that join out of what you sent, and only that
  one: the answers to the others are still coming, and a switch that was
  refused doesn't bring the `null` either. `no_channel` is about the first of
  them whose channel you don't have (`channel.archived` always comes before
  it); another code about the first one with an answer to come. Once nothing is
  left to wait for and the channel you want is the refused one, or gone, you're
  in the channel the server has you in: go back to it, or leave voice and close
  the mic when there's none. Never stay on "Connecting…" with the mic open.
- Nothing else changes: signals still go `to` a sid, the server never sees
  audio, and a resume costs one HMAC check.

**Your socket drops while you're in a call**
1. Don't hang up. Keep the mic and every peer connection; queue each peer's
   outgoing signals (ICE candidates, offers) instead of sending them.
   Remember `{ sid: <your old sid>, key: <its resumeKey>, at: now }`.
2. Not back in voice within **20 s**: give up — close every connection and
   join as a newcomer when you're connected again (unless that's **5
   minutes** later or more: *Away for 5 minutes or more*, below).
3. On `ready` (a new sid): first *match* `ready.sessions` (below). Any kept
   connection whose far side isn't in `ready.sessions` stays, waiting: they
   may be reconnecting too (after a deploy everyone is). Then send
   `voice.join { channelId, muted, deafened, resume: true, prev, proof, screen? }`.
4. Your own `voice` echo **with `prev`**: for each kept connection whose far
   side is in your channel now — `Session.voice.resume` set: keep it (send its
   queued signals to its current sid; if an offer of yours is still
   unanswered, send it again: the answer may have gone to your old sid);
   not set: close it (that's an older client, which hung up on you when your
   socket dropped). Then offer to everyone in the channel you have no
   connection with, exactly like a newcomer. No join chime.
5. A kept connection that isn't `connected` 4 s after the handover: close it
   and offer a fresh one (rule *fresh start* below lets the far side follow).
6. Echo **without `prev`**: close everything and join as a newcomer.

**Someone else's socket drops**
- `voice { sid: X, channelId: null, lost: true }` for someone in your channel
  whose `Session.voice.resume` was set and whom you have a connection with:
  keep the connection and keep showing them ("reconnecting…"), no leave
  chime, for up to **30 s** — or until the connection goes `failed`/`closed`
  or stays `disconnected` for 5 s. Then close it (and chime). The
  `session.leave X` that follows doesn't close it either.
- Anyone else, or a leave without `lost`: close at once, as before.

**Matching (moving a connection to a new sid)** — whenever a session in your
channel has `voice.prev` = a sid you have a connection with (in
`ready.sessions`, or a `voice` broadcast): if it's the same account, move that
connection (and anything else you keep per sid: speaking state, the screen
you're watching) to the new sid and forget the old session. *Polite* is
recomputed from the current sids (both may have changed). Send that peer's
queued signals, and re-send an unanswered offer.
- A plain join (no `prev`) by the same account while you're keeping a
  connection for one of its old sessions = they couldn't resume (or their app
  can't): close the kept one quietly; they offer as a newcomer.
- *Fresh start:* an offer whose DTLS `a=fingerprint` differs from the one
  you already have for that sid means the far side started a new connection:
  close yours and answer with a new one.

**Chimes** (every client): a `lost` leave plays its leave chime only after
**5 s**, and if the same account joins your channel again within those 5 s,
neither chime plays. A deliberate leave chimes at once. **Leaving for real**:
send `voice.leave` before closing (the web does on `pagehide`), so nobody
waits for you.

**With older clients** (no `resume`): they see `voice {…, lost}` as a plain
leave and hang up; they see a resumed session as a plain join and wait for
its offer — which it sends (step 4). When *they* reconnect they hang up and
join as newcomers, offering to everyone; resuming clients close the kept
connection on that plain join (above). So a call between an older client and
a resuming one behaves exactly as it always has.

### Rejoin after a restart (client only)
A page that reloads, an app that restarts (after an update or a crash) or one
the system stopped can't keep its call (the connections went with it), so it
offers it back instead of rejoining by itself (a click also starts the
audio on the web):
- While you're in a voice channel, keep `{channelId, at}` somewhere that
  outlives a restart (web: `sessionStorage` `yap.call`, this tab only),
  written on joining and every 30 s in the call, and as the page/app goes.
- Leaving on purpose (Leave, or the server taking you out: the channel was
  archived) forgets it.
- After a restart, signed in, not in voice, the channel still a voice
  channel, and `at` at most **10 minutes** ago: a bar **You were in
  {channel}.** with **Rejoin** (joins as clicking the channel does) and ×
  (forgets it). It goes on ×, on joining any voice channel, and when the
  10 minutes are up.

### Away for 5 minutes or more (client only)
Since 2026-12-27, on computers: the web, the desktop app and the Mac app. A
client that was out of touch with the server for **5 minutes or more** during a
call, because its computer slept or its connection was gone, doesn't go back in
by itself: nobody may be at that computer any more, and its microphone would be
live.
- Remember when the server was last heard (any frame; the heartbeat makes that
  every 15 s at least) by the clock on the wall, which goes on during sleep
  (web: `Date.now()`; desktop: `SystemTime`; Mac: `Date()`). Timers and
  monotonic clocks (`performance.now()`, Rust's `Instant`) can stand still.
  Compare on every frame before noting it, on a timer, and on every report from
  the mic, so the first thing that runs after waking notices, whether the
  socket survived or not. The desktop app's audio runs apart from the rest of
  the app, so each connection's encoder also checks before it sends a frame,
  and holds it back until the call is over.
- 5 minutes or more: leave the call (`voice.leave` if the socket is up), close
  the mic, stop a screen share, no leave chime for yourself. Without a
  connection this happens when the 5 minutes are up, not once it's back.
- Then offer **You were in {channel}.** with **Rejoin**, as above, once
  connected. This one has no 10 minutes: it stays until Rejoin, × or joining
  a voice channel, through a restart too (keep `away: true` with the
  `{channelId, at}` above, and don't look at its `at`).
- Less than 5 minutes: exactly as in *Keeping calls across reconnects*.
- The iPhone and iPad app has its own rule instead: off screen it leaves after a
  minute without the server (`apple/README.md`); on screen it goes back in by
  itself however long it took. (The web follows the rule above on phones too.)

## Updates

**Web.** `tools/stamp.mjs` (run by `npm install`, `npm run dev`, `dev:test`,
`check` and `deploy`; the files aren't committed) hashes the web client into
`web/js/build.js` and `worker/build.ts`: `style` = the stylesheet
(`style.css`), `app` = every other file
under `web/`, folders included (`js/app/*` too), except `_headers` and
`downloads/`. A deploy restarts the Durable Object, which drops
every socket; pages reconnect and get the new `build` in `ready`. Sockets that
survive get a `build` message when the new version first starts.
- Only `style` differs → the page points its stylesheet
  (`link[rel=stylesheet]`) at `?v=<style>`: swapped in place, no reload.
- `app` differs → an "update ready" bar, and the page reloads itself once it's
  safe: not in voice, nothing typed, no dialog open, the tab hidden or
  idle for 5 minutes, and the server heard in the last 2 minutes by the clock
  on the wall (without a connection a reload is a browser error page, and a
  computer that just woke up still thinks it's connected). The draft, channel
  and open place survive the reload.

Native clients ignore `build`, and so does the OBS page (`/obs`).

**Staying compatible.** A page can run an older build for a long time: in a
call, with a draft or a dialog open, or as an OBS source, which never reloads.
So the server keeps accepting what the previous web build sends for at least
a day after a deploy, and the OBS page's few messages (`hello` with a token,
`voice.join`, `voice.leave`, `voice.state`, `signal`) for good. A change that
can't do that is a breaking one (`PROTOCOL_VERSION`).

**Desktop apps.** `GET /downloads/latest.json` (a static file, so it costs no
Worker requests):
```json
{ "version": "0.2.0", "date": "2026-10-05", "notes": ["…"],
  "files": { "windows-x86_64": { "path": "/downloads/<name>", "size": 123, "sha256": "<hex>", "sig": "<base64>", "sig2": "<base64>" } } }
```
Platforms: `linux-x86_64`, `windows-x86_64`, `macos-aarch64`. `sig2` is an
Ed25519 signature over the UTF-8 text `yap-update-v2\n<platform>\n<version>\n<sha256 lowercase hex>`
(nothing after the hash), so a signed build can't be relabelled as another
version or served to another platform; apps after desktop 0.16.0 require it,
and install only a version newer than their own. `sig` signs the file's raw
bytes, for apps from before `sig2`. The apps carry the publisher's
public key (compiled in at build time: `YAP_UPDATE_PUBKEY` or
`desktop/update-pubkey.txt`) and refuse anything it doesn't verify, so even a
compromised server can't push a binary, or an old one. Builds without a key don't
self-update. `tools/publish-desktop.mjs` signs (with `YAP_UPDATE_SIGNING_KEY`,
or a macOS Keychain item) and publishes.
Apps check at launch and every 6 h and install only when the person clicks.

## Backups

All admin calls take `Authorization: Bearer <ADMIN_KEY>` (Worker secret; the
tools read it as `tools/instance.mjs` says). Unset key = admin API off.

| Endpoint | |
|---|---|
| `GET /api/admin/stats` | `{ hub: { databaseBytes, messages, users, channels, emojis, sessions, pending }, media: { blobs, bytes, databaseBytes } }`: row counts and database sizes (each database's limit is 1 GB on the free plan). |
| `GET /api/admin/export?after=<ts>` | The chat database, paged 5000 messages at a time (follow `next` until `null`): archived channels, deleted messages (`deletedAt`, as empty rows), deleted emojis, and on the first page reactions, edits, strokes, drawings (pictures, `drawPages`, `drawVersions`), poll votes, sounds, hangs, invites, links, the mod log, device-token hashes and Draw's page number. A page also ends early once it holds about 2 million characters. With `&paged=1` (since 2026-12-24; `tools/backup.mjs` asks for it) the first page leaves out the tables that grow with use and names them in `more` (reactions, edits, strokes, `drawVersions`, poll votes, the mod log): `GET /api/admin/export?table=<name>&after=0` → `{ rows, next }`, on with `after=<next>` until `null`. All in one page, they'd one day pass the 32 MiB a Durable Object can answer with, and every backup would fail from then on. **Not in it:** When's good, browser push subscriptions, sign-in lockouts, the media trash, and the server's own bookkeeping (Watch together's state, its address, the voice resume secret). After a restore, When's good and Watch start empty, and browser pushes come back as each browser opens Yap again. |
| `GET /api/admin/media` | Every stored file `{ id, mime, size }` (emojis, pictures, avatars, drawings, doodles, clips, sealed pictures). |
| `GET /api/admin/media/<id>` | One stored file's bytes, `Cache-Control: no-store` (backups use this, so nothing a post's deletion should erase lingers in a cache). |
| `POST /api/admin/emoji?name=N` | Add an emoji without a live session (bulk imports); body = image bytes. Uploader shows as `admin`. |
| `POST /api/admin/role?uid=&role=owner\|mod\|member\|banned` | Set a role (also lets someone out of the waiting room). |
| `POST /api/admin/main-key` / `DELETE /api/admin/main-key` | A new main key (like `invite.resetMain`) / back to `YAP_KEY`; the mod log says which. |
| `POST /api/admin/reset-pin?uid=` | A temporary password for someone who forgot theirs (or never set one) → `{ ok, name, pin }`. |
| `POST /api/admin/channels?names=a,b[&kind=voice]` | Add channels by name (names that exist are skipped); `?archive=a,b` archives instead (messages kept), `?unarchive=a,b` brings archived ones back with their history. Clients get the usual `channel` / `channel.archived`. |
| `POST /api/admin/merge-users?from=<dup uid>&into=<real uid>` | Merge a duplicate account: `from` reads as `into` everywhere (messages, emojis, deletes) and leaves the member list; its devices adopt `into` on reconnect. Nothing is rewritten. Everyone is bounced to reconnect. |
| `POST /api/admin/unmerge-user?alias=<uid>` | Undo a merge. |
| `POST /api/admin/media-put` | Store a file from a backup (pictures, clips, sealed pictures; content-addressed) → `{ ok, id, mime }`. For restores. |
| `POST /api/admin/import` | Rebuild from a backup: `{phase:'check'}`, `{phase:'begin', data}` (all tables but messages), `{phase:'rows', table, rows}` (more of one of the tables that grow, in pieces: `begin` can't be over 32 MiB either), `{phase:'messages', messages}` (pages), `{phase:'finish'}`. **Only into an empty server** (no users, no messages) — 409 otherwise. |
| `POST /api/admin/restore?to=<ISO time>` | **Point-in-time recovery** of the chat database to any moment in the last 30 days (Cloudflare keeps this history). Restarts the server; clients reconnect. Returns `undo` — `POST ?bookmark=<undo>` reverses it. |

`tools/backup.mjs` pulls a full snapshot (`backups/yap-YYYY-MM-DD.json.gz` +
`backups/media/`), keeps 60 days; `tools/install-backup.sh` runs it daily via
launchd (macOS). Put `backups/` (or `YAP_BACKUP_DIR`) somewhere synced for an
off-site, versioned copy. `backups/media/` keeps a file while the server has it
or a kept snapshot refers to it (`referencedMedia()` in `tools/lib.mjs`), so a
deleted post's picture leaves the backups once no kept snapshot shows it.
When the server has less than half the messages or stored files that a kept
snapshot had, it may have been emptied by mistake (or be a new one at the same
address): the backup then deletes nothing, of its snapshots or its files, and
says so in a `WARNING` line after `backup ok`, every run until the server is
restored or everything in the folder is moved somewhere else. Move `media/` along
with the snapshots: they need its files, and the next run deletes those no
snapshot left in the folder refers to. A second run on the same day won't replace
that day's snapshot with one from a server that has lost half its messages since
(`backup FAILED`).

**Disaster recovery** (Cloudflare account gone, database lost beyond the 30-day
window): deploy Yap to the new place with the **same `PIN_PEPPER`** (keep a copy
somewhere safe; without it nobody's password works) and the same `YAP_KEY`, then
`node tools/restore.mjs backups/yap-<date>.json.gz --to https://<new server>`.
Files go back first (only those the snapshot refers to, plus sealed pictures,
whose ids are inside encrypted notes), then every table, then messages. A
deleted post comes back as an empty row even from a backup taken before
deleting erased everything. `npm run test:all` runs this round trip every time
(`test/roundtrip.test.mjs`). Admin calls skip the per-IP limit.
