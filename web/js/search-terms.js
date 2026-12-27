// What a search asks for, and marking it in the results. One reading of the
// box for the server (worker/hub-messages.ts imports this file) and the page
// (your encrypted notes are searched there, and matches are marked), so the
// two always agree (PROTOCOL.md › `search`).

import { esc } from './format.js';

const QUOTES = /^"|"$/g;
const HAS = { image: 'image', picture: 'image', gif: 'gif', link: 'link' };

/**
 * Words must all appear, in any case; "words in quotes" together. `from:Name`
 * (or from:"Two Words") and `has:image|picture|gif|link` narrow it.
 * @param {string} q
 * @returns {{ words: string[], from: string[], has: ('image' | 'gif' | 'link')[] }} words lowercased
 */
export function searchTerms(q) {
  const terms = { words: [], from: [], has: [] };
  // (A quote still open, while you type, runs to the end; one inside a word, 27", is just that.)
  for (const token of String(q ?? '').match(/(?:from|has):"[^"]*$|(?:[^\s"]+|"[^"]*")+|"[^"]*$/gi) ?? []) {
    const [, key, value] = token.match(/^(from|has):(.*)$/is) ?? [];
    if (key?.toLowerCase() === 'from') {
      const name = value.replace(QUOTES, '').trim();
      if (name) terms.from.push(name);
    } else if (key) {
      const what = Object.keys(HAS).find((k) => value.toLowerCase().replace(QUOTES, '').startsWith(k));
      if (what) terms.has.push(HAS[what]);
    } else {
      const word = token.replace(QUOTES, '').trim().toLowerCase();
      if (word) terms.words.push(word);
    }
  }
  return terms;
}

/** Is `name` who a from:… means? The start of a name will do. */
export const fromMatches = (from, name) => String(name ?? '').toLowerCase().startsWith(from.toLowerCase());

/**
 * Escaped text with every word marked. In one pass: marking word by word
 * found the later ones inside the tags of the earlier ("good m" showed
 * "<mark>" itself), and "am" inside an escaped "&amp;".
 */
export function markWords(html, words) {
  const any = words.filter(Boolean).map((w) => esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
  if (!any.length) return html;
  // (An entity is either part of a word that was searched, or stepped over whole.)
  return html.replace(new RegExp(`(${any.join('|')})|&(?:amp|lt|gt|quot|#39);`, 'gi'), (all, word) => (word ? `<mark>${word}</mark>` : all));
}
