// Versioned text normalization (Foundation IV-A). Names, captions and titles are untrusted data: this module only
// produces auxiliary representations for matching. The original text is always returned unchanged and nothing
// here is ever written back over evidence.
//
// Representations:
//   original    the input, untouched (stored by callers as evidence)
//   clean       NFKC, invisible/bidi/control characters removed (the text the parser reads; spans refer to it)
//   folded      matching key: lower case, Latin diacritics removed, separators and brackets collapsed to spaces
//   loose       folded with long-vowel romanization variants collapsed (ou/oo/ō -> o, uu -> u): similarity only
//   numericKey  folded with a trailing Roman numeral token written in Arabic digits ('title ii' -> 'title 2')
// Kana and kanji are kept as they are (NFKC turns half-width katakana into full-width); there is no kana-to-romaji
// transliteration: romanized titles are matched as aliases.
export const normalizerVersion = 'norm-1';

export const defaultLimits = Object.freeze({
  maxInput: 512, // code units of the input; longer inputs are refused, never truncated silently
  maxTokens: 48,
  maxTokenLength: 64,
});

const invisible = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ￰-￸]|\uDB40[\uDC00-\uDDEF]/g;
const bidi = /[؜‎‏‪-‮⁦-⁩]/;
const control = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const romanValues = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12, xiii: 13 };

// Script of each letter in a token: a word mixing Latin with Cyrillic or Greek letters is a confusable and is
// never matched as if it were the Latin word (no homoglyph mapping: a spoof must not become an alias match).
function scriptsOf(token) {
  const scripts = new Set();
  for (const char of token) {
    if (/\p{Script=Latin}/u.test(char)) scripts.add('latin');
    else if (/\p{Script=Cyrillic}/u.test(char)) scripts.add('cyrillic');
    else if (/\p{Script=Greek}/u.test(char)) scripts.add('greek');
    else if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(char)) scripts.add('japanese');
  }
  return scripts;
}

export function foldText(text) {
  return text
    .normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
    .toLowerCase()
    .replace(/['’`´]/g, '')
    .replace(/[\s._\-–—~:;,!?/\\|+*=&"“”«»()[\]{}<>【】「」『』〈〉《》（）［］｛｝・、。]+/gu, ' ')
    .trim();
}

export function looseKey(folded) {
  return folded.replace(/ou/g, 'o').replace(/oo/g, 'o').replace(/uu/g, 'u').replace(/aa/g, 'a').replace(/ei/g, 'e')
    .replace(/ii/g, 'i').replace(/ee/g, 'e');
}

export function numericKey(folded) {
  const tokens = folded.split(' ');
  const last = tokens.at(-1);
  if (tokens.length > 1 && romanValues[last]) tokens[tokens.length - 1] = String(romanValues[last]);
  return tokens.join(' ');
}

// Returns { ok: true, ... } or { ok: false, reason } for inputs refused by the limits. Never throws on any string.
export function normalize(input, limits = defaultLimits) {
  if (typeof input !== 'string') return { ok: false, reason: 'not_text', version: normalizerVersion };
  if (input.length > limits.maxInput) return { ok: false, reason: 'too_long', version: normalizerVersion, length: input.length };
  const flags = { invisible: 0, bidi: bidi.test(input), control: 0, mixedScript: [], truncated: false };
  let clean = input.normalize('NFKC');
  clean = clean.replace(invisible, () => { flags.invisible++; return ''; });
  clean = clean.replace(control, () => { flags.control++; return ' '; });
  clean = clean.replace(/\s+/gu, ' ').trim();
  const folded = foldText(clean);
  let tokens = folded ? folded.split(' ') : [];
  if (tokens.length > limits.maxTokens) {
    tokens = tokens.slice(0, limits.maxTokens);
    flags.truncated = true;
  }
  tokens = tokens.map(token => token.slice(0, limits.maxTokenLength));
  for (const token of tokens) {
    const scripts = scriptsOf(token);
    if (scripts.has('latin') && (scripts.has('cyrillic') || scripts.has('greek'))) flags.mixedScript.push(token);
  }
  const key = tokens.join(' ');
  return { ok: true, version: normalizerVersion, original: input, clean, folded: key, loose: looseKey(key), numericKey: numericKey(key),
    tokens, flags, suspicious: flags.bidi || flags.invisible > 0 || flags.control > 0 || flags.mixedScript.length > 0 };
}
