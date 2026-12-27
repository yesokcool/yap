const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** HTML-escape anything user-supplied before it touches innerHTML. */
export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/**
 * Tiny, safe message formatter: escape first, then a handful of Markdown
 * bits — ```blocks```, `code`, **bold**, *italic*, _italic_, ~~strike~~,
 * ||spoilers||, "> quotes", and bare links. Code is set aside first so
 * nothing inside it gets formatted.
 */
let mentionKey = null;
let mentionCache = null;
/** One compiled @mention regex per member list (names longest-first, so "@Sam Lee" beats "@Sam"). */
function mentionRegex(names) {
  const key = names.join('\u0000');
  if (key !== mentionKey) {
    const who = ['everyone', 'here', ...names].map((n) => esc(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
    // (Set-aside code, links and custom emojis, \ue000N\ue001, count as words on both sides, like mentions.js.)
    mentionCache = new RegExp(`(^|[^\\w@\ue001])@(${who.join('|')})(?![\\w\ue000])`, 'gi');
    mentionKey = key;
  }
  mentionCache.lastIndex = 0;
  return mentionCache;
}

export function renderBody(text, names = []) {
  const slots = [];
  const keep = (html) => `${slots.push(html) - 1}`;
  let s = esc(text).replace(/[\ue000-\ue003]/g, ''); // (this function's own marks, if someone typed them)
  s = s.replace(/```(?:[\w+-]*\n)?([\s\S]*?)```/g, (_, code) => keep(`<pre><code>${code.replace(/^\n+|\n+$/g, '')}</code></pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${code}</code>`));
  // Custom emoji tokens <:name:id> (escaped by now). Images come only from our own /emoji/.
  s = s.replace(/&lt;:([A-Za-z0-9_]{2,32}):([a-f0-9]{32})&gt;/g, (_, name, id) =>
    keep(`<img class="emoji" src="/emoji/${id}" alt=":${name}:" title=":${name}:" draggable="false" loading="lazy">`));
  // Spoilers: marked before links are found, so one that ends in a link is closed by its || and not swallowed.
  s = s.replace(SPOILER, '\ue002$1\ue003');
  s = s.replace(/\bhttps?:\/\/(?:(?!&[lg]t;)[^\s<\ue000-\ue003])+/g, (run) => {
    const raw = unesc(run);
    const url = trimLink(raw);
    const href = esc(url);
    return keep(`<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>`) + esc(raw.slice(url.length));
  });
  // @mentions (after links, so "@name" inside a URL stays part of the link)
  const mentionRe = mentionRegex(names);
  s = s.replace(mentionRe, (_, pre, name) => `${pre}${keep(`<span class="mention">@${name}</span>`)}`);
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?![*\w])/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<s>$1</s>');
  // Hidden until clicked (per message; nothing remembered).
  s = s.replace(/\ue002([^\ue003]*)\ue003/g, '<span class="spoiler" data-action="reveal-spoiler" role="button" tabindex="0" title="Spoiler — click to show">$1</span>');
  s = s.replace(/^&gt; ?(.*)$/gm, '<span class="quote">$1</span>');
  s = s.replace(/\n/g, '<br>');
  return s.replace(/(\d+)/g, (_, i) => slots[i] ?? '');
}

const UNESC = Object.fromEntries(Object.entries(ESC).map(([c, entity]) => [entity, c]));
const unesc = (html) => html.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => UNESC[e]);

/**
 * Where the link ends in a run of text that starts with http(s)://. What
 * closes the sentence or the formatting around it isn't part of it: ".", ",",
 * quotes, the ** of **https://…**, and a ")" with no "(" in the link (so
 * "(see https://a.com)" loses it and …/wiki/Yap_(app) keeps it).
 */
function trimLink(run) {
  let end = run.length;
  let unopened = run.split(')').length - run.split('(').length;
  for (; end > 0; end--) {
    const last = run[end - 1];
    if (last === ')' ? unopened-- <= 0 : !'.,!?;:\'"*~'.includes(last)) break;
  }
  const url = run.slice(0, end);
  return /^https?:\/\/./.test(url) ? url : run;
}

const SPOILER = /\|\|((?:(?!\|\|)[^\n])+)\|\|/g;
/** Plain-text places (quotes, search, notifications) show spoilers as blocks. */
export const hideSpoilers = (text) => String(text ?? '').replace(SPOILER, '▒▒▒');

const CUSTOM_EMOJI = /<:([A-Za-z0-9_]{2,32}):([a-f0-9]{32})>/g;

/**
 * A message as plain text, for every place that shows a snippet of one:
 * reply quotes, the reply bar, pins, search results, catch-up and
 * notifications (and phone pushes). The formatting marks go — **bold**,
 * __bold__, *italic*, _italic_, ~~strike~~, `code`, ```blocks```, "> " —
 * spoilers become ▒▒▒ and custom emojis their :name:. Code and links are
 * kept as written (an underscore in a link isn't italics). `line: true`
 * folds it onto one line.
 */
export function plainText(text, { line = false } = {}) {
  const slots = [];
  const keep = (s) => `${slots.push(s) - 1}`;
  let s = String(text ?? '');
  s = s.replace(/```(?:[\w+-]*\n)?([\s\S]*?)```/g, (_, code) => keep(code.replace(/^\n+|\n+$/g, '')));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(code));
  s = s.replace(CUSTOM_EMOJI, (_, name) => keep(`:${name}:`));
  s = s.replace(SPOILER, '▒▒▒'); // (before links: one that ends a spoiler would take its || along and show)
  s = s.replace(/\bhttps?:\/\/[^\s<>\ue000\ue001]+/g, (run) => {
    const url = trimLink(run);
    return keep(url) + run.slice(url.length);
  });
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '$1');
  s = s.replace(/__(?=\S)([\s\S]*?\S)__/g, '$1');
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?![*\w])/g, '$1$2');
  s = s.replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, '$1$2');
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1');
  s = s.replace(/^> ?/gm, '');
  if (line) s = s.replace(/\s*\n\s*/g, ' ').trim();
  return s.replace(/(\d+)/g, (_, i) => slots[i] ?? '');
}

/** At most `n` characters, cut at a word where there's one nearby, with "…" (never "end.…"). */
export function clip(text, n) {
  if (text.length <= n) return text;
  // (Never half an emoji: a cut between the two halves of one would show as "�".)
  const cut = text.slice(0, /[\ud800-\udbff]/.test(text[n - 1]) ? n - 1 : n);
  const space = /\s/.test(text[n]) ? n : cut.lastIndexOf(' '); // (a cut that ends a word keeps it)
  return `${(space > n * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?…—-]+$/, '')}…`;
}

const EMOJI_MARK = 0xe100; // custom emojis in a snippet: one private-use character each
const EMOJI_MARKS = /[-]/g;

/**
 * plainText as HTML, with custom emojis drawn as small pictures. `cut(text)`
 * may shorten the plain text first (each emoji counts as one character, so a
 * cut never splits one) and `mark(html)` may highlight the escaped text.
 */
export function plainHtml(text, { line = true, cut = (t) => t, mark = (h) => h } = {}) {
  const emojis = [];
  const swapped = String(text ?? '').replace(CUSTOM_EMOJI, (token, name, id) =>
    emojis.length < 0xf8ff - EMOJI_MARK ? String.fromCharCode(EMOJI_MARK + emojis.push({ name, id }) - 1) : token);
  const html = mark(esc(cut(plainText(swapped, { line }))));
  return html.replace(EMOJI_MARKS, (c) => {
    const e = emojis[c.charCodeAt(0) - EMOJI_MARK];
    return e ? `<img class="emoji" src="/emoji/${e.id}" alt=":${e.name}:" title=":${e.name}:" draggable="false" loading="lazy">` : '';
  });
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * The 11-character video id in a YouTube link (watch, youtu.be, shorts,
 * music.youtube, embed, live), or a bare id. null if it isn't one.
 */
export function youtubeId(input) {
  const text = String(input ?? '').trim();
  if (VIDEO_ID.test(text)) return text;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([^/]+)/)?.[1];
  }
  return id && VIDEO_ID.test(id) ? id : null;
}

/** The first YouTube video a message links to (its "Watch together" button), or null. */
export function youtubeLinkIn(text) {
  for (const [url] of String(text ?? '').matchAll(/\bhttps?:\/\/[^\s<]+/g)) {
    const id = youtubeId(url.replace(/[).,!?;:'"]+$/, ''));
    if (id) return id;
  }
  return null;
}

const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|‍|️|\s)*$/u;
const CUSTOM_TOKEN = /<:[A-Za-z0-9_]{2,32}:[a-f0-9]{32}>/g;
/** A short all-emoji message (unicode and/or custom) renders big, like everywhere else. */
export function isJumbo(text) {
  const custom = text.match(CUSTOM_TOKEN)?.length ?? 0;
  const rest = text.replace(CUSTOM_TOKEN, '');
  if (!EMOJI_ONLY.test(rest)) return false;
  const count = custom + [...rest.matchAll(/\p{Extended_Pictographic}/gu)].length;
  return count > 0 && count <= 8;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

export const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
export const formatTime = (ts) => timeFmt.format(ts);
export const formatDay = (ts) => dayFmt.format(ts);

/**
 * A moment that's gone by, by the calendar and not by hours (at 9 in the morning, 11:50 PM was
 * yesterday): "9:41 PM" today, "yesterday, 9:41 PM", "Monday, 9:41 PM" this past week, then
 * "Dec 5" (with its year once it could be another one). The iPhone and Mac app says the same.
 */
export function formatPast(ts, now = Date.now()) {
  const today = new Date(now);
  const daysBefore = (n) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - n);
  if (sameDay(ts, now)) return formatTime(ts);
  if (sameDay(ts, daysBefore(1))) return `yesterday, ${formatTime(ts)}`;
  const day = new Date(ts);
  if (ts >= daysBefore(6)) return `${day.toLocaleDateString(undefined, { weekday: 'long' })}, ${formatTime(ts)}`;
  return day.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: ts < daysBefore(300) ? 'numeric' : undefined });
}

export function initial(name) {
  return [...(name || '?').trim()][0]?.toUpperCase() ?? '?';
}
