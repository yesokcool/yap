// Per-device preferences in localStorage. Everything degrades to defaults
// if storage is unavailable (private windows, blocked site data).

const KEY = 'yap.settings';

export const COLORS = ['#5b6cff', '#e5484d', '#f76b15', '#f5a524', '#30a46c', '#12a594', '#0090ff', '#8e4ec6', '#d6409f', '#8d8d8d'];

const DEFAULTS = {
  /** Your account id, from the server (ready/pending). Empty until this device signs in. */
  uid: '',
  /** Device token from signing in (name + password). Empty until this device signs in. */
  token: '',
  /** "Choose a password" prompts answered with Later on this device, for good (ready.weakReason: pin | temporary | guessable). */
  passwordLater: [],
  name: '',
  color: '',
  key: '',
  inputId: '',
  outputId: '',
  mode: 'vad', // vad | ptt | open
  vadThreshold: -50, // dBFS
  pttKey: 'Backquote',
  pttClick: true, // a quiet click (your ears only) when push-to-talk opens and closes
  pushToMuteKey: '', // held = muted for a moment (a "cough button"), in any mode; '' = none
  bitrate: 128000,
  music: false,
  noiseSuppression: true, // the browser's own (WebRTC's): fans and hum (voice.js)
  strongerNoise: false, // Stronger noise removal: RNNoise instead, wherever it runs (voice.js)
  relayOnly: false, // voice only through the TURN relay, so people in a call never see your IP
  shareSurface: 'window', // screen sharing: window | monitor | browser
  shareQuality: 'smooth', // smooth (1080p60) | sharp (1440p30) | max (4K60)
  shareSound: true, // screen sharing: send the share's sound (a tab's, or the whole screen's on Windows)
  echoCancellation: true,
  autoGain: true,
  micVolume: 1, // 0..2, your mic before the gate (Settings › Voice › Mic volume; PROTOCOL.md › Transmit gate)
  sounds: true,
  soundboardVolume: 0.5, // 0..1 of each clip's measured (already capped) loudness
  soundboardMuted: false,
  notifications: false, // superseded by desktopNotify (kept so old settings still read)
  desktopNotify: '', // all | mentions | off; '' = derive from `notifications`
  muted: false,
  deafened: false,
  mutedReminder: true, // a soft blip and "You're muted" when you talk while muted (PROTOCOL.md › Transmit gate)
  mutedReminderExplained: false, // the first reminder on this device said what the sound means
  volumes: {}, // uid -> 0..2 (their voice)
  screenVolumes: {}, // uid -> 0..1 (the sound of their screen share)
  duckMedia: false, // Watch together and screen-share sound go to half while friends talk (PROTOCOL.md › Shared media, for yourself)
  channel: 'general',
  lastRead: {}, // channelId -> ts
  theme: 'dark', // dark | light | system
};

function load() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

export const settings = load();

// Before the 3-way choice there was one switch: on = everything, off = mentions only.
if (!settings.desktopNotify) settings.desktopNotify = settings.notifications ? 'all' : 'mentions';
if (!settings.color) settings.color = COLORS[Math.floor(Math.random() * COLORS.length)];
// One Noise suppression switch since 2026-10 (it uses RNNoise wherever it runs): the old
// "Stronger noise removal" (rnnoise) was noise removal too, so either one on keeps it on.
if (settings.rnnoise) settings.noiseSuppression = true;
delete settings.rnnoise;
// One look since the Apple and Arch skins went (2026-10): a skin saved before then
// is dropped, so everyone is on Windows 98 with the light or dark they picked.
delete settings.skin;

/**
 * Same-origin API call with the invite key in a header (never in the URL,
 * where it would end up in logs and history).
 */
export function api(path, init = {}, key = settings.key) {
  return fetch(path, { ...init, headers: { ...init.headers, 'X-Yap-Key': key } });
}

/**
 * POST bytes to an upload route (/api/image, /api/emoji, …) with `params` in
 * the query (sid, ut, …) → its JSON. Throws the server's message if it says no.
 */
export async function upload(path, body, params, type = body.type || 'application/octet-stream') {
  const res = await api(`${path}?${new URLSearchParams(params)}`, { method: 'POST', body, headers: { 'Content-Type': type } });
  const json = await res.json().catch(() => ({ ok: false, message: `Upload failed (HTTP ${res.status}).` }));
  if (!json.ok) throw new Error(json.message ?? 'Upload failed.');
  return json;
}

/** WebSocket subprotocols carrying the key: ["yap", "key.<key>"] (only letters, digits, - and _ fit in one). */
export const keyProtocols = (key = settings.key) => (/^[A-Za-z0-9_-]+$/.test(key) ? ['yap', `key.${key}`] : ['yap']);

/** The socket's address. The key rides in the subprotocol, or (when it can't) in ?key=; no key (an OBS link), neither. */
export const socketUrl = (key = settings.key) =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${!key || keyProtocols(key).length > 1 ? '' : `?key=${encodeURIComponent(key)}`}`;

/** Settings that hold one value per person or channel: two windows can each change a different one. */
const MAPS = ['lastRead', 'volumes', 'screenVolumes'];

/** What's stored right now (another Yap window may have changed it), or null: nothing, or unreadable. */
function stored() {
  try {
    const now = JSON.parse(localStorage.getItem(KEY));
    return now && typeof now === 'object' ? now : null;
  } catch {
    return null;
  }
}

/** Two copies of the read marks: the furthest in each channel. */
function furthest(a = {}, b = {}) {
  const out = { ...a };
  for (const [id, ts] of Object.entries(b)) out[id] = Math.max(out[id] ?? 0, ts);
  return out;
}

/**
 * Change settings and keep them. Only what changed goes over what's stored: a second window (a tab,
 * the installed app) has a copy of its own from when it opened, and writing all of it put back
 * the read marks, theme or push-to-talk key changed in the first one.
 */
export function save(patch) {
  const now = stored();
  const next = { ...now, ...patch };
  for (const map of MAPS) {
    if (!now?.[map] || !patch[map]) continue;
    const changed = Object.entries(patch[map]).filter(([id, value]) => settings[map]?.[id] !== value);
    next[map] = map === 'lastRead' ? furthest(now[map], patch[map]) : { ...now[map], ...Object.fromEntries(changed) };
  }
  Object.assign(settings, patch);
  keep(now ? next : settings);
}

function keep(all) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {}
}
keep(settings);

/** The device token saved in this browser, by whichever window signed in last ('' = signed out). */
export const savedToken = () => stored()?.token ?? '';

/** Another Yap window saved: `onRead` runs if it had read further than this one knew. */
export function onReadElsewhere(onRead) {
  addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    const lastRead = furthest(settings.lastRead, stored()?.lastRead);
    const channels = Object.keys(lastRead).filter((id) => lastRead[id] !== settings.lastRead[id]);
    if (!channels.length) return;
    settings.lastRead = lastRead;
    onRead(channels);
  });
}
