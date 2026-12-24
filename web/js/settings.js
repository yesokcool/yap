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

/** What's saved right now (another tab may have changed it since this one looked), or null: nothing, or no storage. */
function stored() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || 'null');
  } catch {
    return null;
  }
}

const atStart = stored();
export const settings = { ...DEFAULTS, ...atStart };
/** Each setting as this tab last read or saved it (JSON): what's different now is this tab's own change. */
const known = new Map(Object.entries(atStart ?? {}).map(([k, v]) => [k, JSON.stringify(v)]));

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

/** The later of two read marks for every channel: a mark never moves back. */
const laterReads = (a, b) => {
  const out = { ...a };
  for (const [id, ts] of Object.entries(b ?? {})) out[id] = Math.max(out[id] ?? 0, ts);
  return out;
};

/**
 * Change settings and save them. Other tabs share the storage but not this
 * object, so only what this tab changed is written over what's there: a tab
 * left open since yesterday used to put its own copy back with every message
 * it read, and another tab's settings and read marks were gone.
 */
export function save(patch = {}) {
  Object.assign(settings, patch);
  const now = stored();
  settings.lastRead = laterReads(settings.lastRead, now?.lastRead);
  const out = { ...(now ?? settings) };
  for (const k of new Set([...known.keys(), ...Object.keys(settings)])) {
    const json = JSON.stringify(settings[k]);
    if (json === known.get(k)) continue;
    if (json === undefined) delete out[k];
    else out[k] = settings[k];
    known.set(k, json);
  }
  out.lastRead = settings.lastRead;
  try {
    localStorage.setItem(KEY, JSON.stringify(out));
  } catch {}
}
save();

/** The device token saved in this browser, by whichever tab signed in last ('' = signed out). */
export const savedToken = () => stored()?.token ?? '';

/** Another tab saved: what was read there is read here. True when that changed anything. */
export function adoptReads() {
  const before = JSON.stringify(settings.lastRead);
  settings.lastRead = laterReads(settings.lastRead, stored()?.lastRead);
  known.set('lastRead', JSON.stringify(settings.lastRead));
  return known.get('lastRead') !== before;
}
