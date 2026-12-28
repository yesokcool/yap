// ── Updates without a refresh ─────────────────────────────────────────────
// After a deploy the server's `ready` carries the new build (PROTOCOL.md ›
// Updates). CSS-only changes swap in place; anything else reloads the page
// once nobody would notice: not in voice, nothing typed or still sending, no
// dialog open, and the tab hidden or idle; and only while the server answers
// (a reload without a connection is a browser error page, and Yap is gone).
// Until then a bar offers "Restart now".

import { settings } from '../settings.js';
import { BUILD } from '../build.js';
import { $, state } from './state.js';
import { drawBoard, watchParty } from './places.js';

const IDLE_RELOAD_MS = 5 * 60_000;
// Heard from the server this recently, or there may be no connection: a computer that just woke up
// still thinks it's online. (Pongs come every 15 s, and every minute in a hidden tab.)
const HEARD_MS = 2 * 60_000;
let liveStyle = BUILD.style;
let lastActivity = Date.now();

export function onBuild(build) {
  if (!build?.app) return;
  if (build.app !== BUILD.app) {
    state.updateReady = true;
    renderUpdateBar();
    return maybeUpdate();
  }
  if (build.style !== liveStyle) {
    liveStyle = build.style;
    for (const link of document.querySelectorAll('link[rel=stylesheet]')) link.href = `${link.getAttribute('href').split('?')[0]}?v=${build.style}`;
  }
}

function renderUpdateBar() {
  const bar = $('update-bar');
  bar.hidden = !state.updateReady;
  if (!state.updateReady) return;
  bar.innerHTML = `<span>Yap has been updated. ${state.voiceWanted ? 'It restarts by itself after you leave voice.' : 'It restarts by itself when you step away.'}</span>
    <span class="spacer"></span><button class="btn small" data-action="update-now">Restart now</button>`;
}

/** (Once the server answers again, `ready` brings the build, and with it another look.) */
const serverAnswers = () => state.status !== 'offline' && Date.now() - state.heardAt < HEARD_MS;

function quietMoment() {
  // (Nothing written or on its way: a picture waiting in the tray, or still uploading, counts.)
  return serverAnswers() && !state.voiceWanted && !$('input').value.trim() && !state.staged && !state.stagedDrafts.size && !state.sendingPictures && !state.outbox.length && !state.edits.size && !document.querySelector('dialog[open]') && !drawBoard?.drawing && !drawBoard?.waiting() && !watchParty.busy()
    && (document.visibilityState === 'hidden' || Date.now() - lastActivity > IDLE_RELOAD_MS);
}

export function maybeUpdate() {
  if (state.updateReady && quietMoment()) reloadForUpdate();
  else if (state.updateReady) renderUpdateBar();
}

/** What's in the message box. In the middle of an edit: the words waiting behind it, and the edit if you'd changed anything. */
function typed() {
  const text = $('input').value;
  if (!state.editing) return text;
  const { draft, shown } = state.editing;
  return [draft, text === shown ? '' : text].filter((t) => t?.trim()).join('\n');
}

export function reloadForUpdate() {
  try {
    sessionStorage.setItem('yap.resume', JSON.stringify({ channel: settings.channel, draft: typed(), drafts: [...state.drafts], view: state.view }));
  } catch {}
  location.reload();
}

export function restoreAfterUpdate() {
  try {
    const resume = JSON.parse(sessionStorage.getItem('yap.resume') || 'null');
    sessionStorage.removeItem('yap.resume');
    if (!resume) return;
    // (Other channels' drafts too: an update never throws away what you'd typed. Which channel is
    // open may have changed: another window of yours can be on a different one.)
    for (const [id, text] of [...(Array.isArray(resume.drafts) ? resume.drafts : []), [resume.channel, resume.draft]]) if (typeof id === 'string' && typeof text === 'string' && text) state.drafts.set(id, text);
    $('input').value = state.drafts.get(settings.channel) ?? '';
    state.drafts.delete(settings.channel);
    if (resume.view && resume.view !== 'chat') state.restoreView = resume.view;
  } catch {}
}

/** Notice activity, and keep looking for a quiet moment (app.js calls this once, before boot). */
export function bindUpdates() {
  for (const type of ['pointerdown', 'keydown', 'wheel']) addEventListener(type, () => (lastActivity = Date.now()), { passive: true, capture: true });
  document.addEventListener('visibilitychange', maybeUpdate);
  setInterval(maybeUpdate, 60_000);
}
