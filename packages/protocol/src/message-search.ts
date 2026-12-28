import type { ChatMessage } from './schema.js';

const DIACRITICS_RE = /[\u0300-\u036f]/g;
const WORD_RE = /[\p{L}\p{N}]+/gu;
const SINGLE_WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;

// Lookup table for U+0000..U+00FF built from the exact Unicode NFD + [\p{L}\p{N}] rules:
// 0 = separator, 48..57 / 97..122 = folded ASCII alnum charCode, 255 = defer to full Unicode path.
const LATIN1_FOLD = new Uint8Array(256);
for (let c = 0; c < 256; c += 1) {
  const ch = String.fromCharCode(c);
  const folded = ch.normalize('NFD').replace(DIACRITICS_RE, '').toLowerCase();
  if (folded.length === 1) {
    const fc = folded.charCodeAt(0);
    if ((fc >= 97 && fc <= 122) || (fc >= 48 && fc <= 57)) {
      LATIN1_FOLD[c] = fc;
    } else if (SINGLE_WORD_CHAR_RE.test(folded)) {
      LATIN1_FOLD[c] = 255;
    }
  } else if (WORD_RE.test(folded)) {
    WORD_RE.lastIndex = 0;
    LATIN1_FOLD[c] = 255;
  }
}

function wordsUnicode(text: string): string[] {
  return text.normalize('NFD').replace(DIACRITICS_RE, '').toLowerCase().match(WORD_RE) ?? [];
}

function words(text: string): string[] {
  const len = text.length;
  if (len === 0) return [];
  const out: string[] = [];
  let codes: number[] | null = null;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 256) return wordsUnicode(text);
    const mapped = LATIN1_FOLD[c]!;
    if (mapped === 255) return wordsUnicode(text);
    if (mapped !== 0) {
      if (codes === null) codes = [mapped];
      else codes.push(mapped);
    } else if (codes !== null) {
      out.push(String.fromCharCode(...codes));
      codes = null;
    }
  }
  if (codes !== null) {
    out.push(String.fromCharCode(...codes));
  }
  return out;
}

const LATIN1_DECODER =
  typeof TextDecoder !== 'undefined' ? new TextDecoder('latin1') : null;
const SCRATCH_U8 = new Uint8Array(8192);

// Fast single-string index (" word1 word2 ...") for Latin-1/ASCII messages (zero per-call closure or array alloc).
function buildIndexedTerms(name: string, text: string): string {
  const nameLen = name.length;
  const textLen = text.length;
  if (nameLen + textLen === 0) return '';

  // Fast path: encode directly into static SCRATCH_U8 and decode via native Latin-1 TextDecoder
  if (LATIN1_DECODER && (nameLen + textLen) * 2 + 2 <= SCRATCH_U8.length) {
    let p = 0;
    let inWord = false;
    let ok = true;

    for (let i = 0; i < nameLen; i += 1) {
      const c = name.charCodeAt(i);
      if (c >= 256) {
        ok = false;
        break;
      }
      const mapped = LATIN1_FOLD[c]!;
      if (mapped === 255) {
        ok = false;
        break;
      }
      if (mapped !== 0) {
        if (!inWord) {
          SCRATCH_U8[p++] = 32;
          inWord = true;
        }
        SCRATCH_U8[p++] = mapped;
      } else {
        inWord = false;
      }
    }

    if (ok) {
      inWord = false;
      for (let i = 0; i < textLen; i += 1) {
        const c = text.charCodeAt(i);
        if (c >= 256) {
          ok = false;
          break;
        }
        const mapped = LATIN1_FOLD[c]!;
        if (mapped === 255) {
          ok = false;
          break;
        }
        if (mapped !== 0) {
          if (!inWord) {
            SCRATCH_U8[p++] = 32;
            inWord = true;
          }
          SCRATCH_U8[p++] = mapped;
        } else {
          inWord = false;
        }
      }
    }

    if (ok) {
      return p === 0 ? '' : LATIN1_DECODER.decode(SCRATCH_U8.subarray(0, p));
    }
  } else {
    const buf: number[] = [];
    let inWord = false;
    let ok = true;
    for (let pass = 0; pass < 2 && ok; pass += 1) {
      const part = pass === 0 ? name : text;
      const len = part.length;
      for (let i = 0; i < len; i += 1) {
        const c = part.charCodeAt(i);
        if (c >= 256) {
          ok = false;
          break;
        }
        const mapped = LATIN1_FOLD[c]!;
        if (mapped === 255) {
          ok = false;
          break;
        }
        if (mapped !== 0) {
          if (!inWord) {
            buf.push(32);
            inWord = true;
          }
          buf.push(mapped);
        } else {
          inWord = false;
        }
      }
      inWord = false;
    }
    if (ok) {
      if (buf.length === 0) return '';
      if (buf.length <= 4096) {
        return String.fromCharCode(...buf);
      }
      let str = '';
      for (let i = 0; i < buf.length; i += 4096) {
        str += String.fromCharCode(...buf.slice(i, i + 4096));
      }
      return str;
    }
  }

  const unicodeWords = wordsUnicode(name + ' ' + text);
  return unicodeWords.length > 0 ? ' ' + unicodeWords.join(' ') : '';
}

interface SearchIndexEntry {
  name: string;
  text: string;
  filename: string;
  indexed: string;
}

const msgIndexCache = new WeakMap<object, SearchIndexEntry>();

type SearchableMessage = Pick<ChatMessage, 'name' | 'text'> & Partial<Pick<ChatMessage, 'file'>>;

function getIndexedTerms(msg: SearchableMessage): string {
  const name = msg.name ?? '';
  const text = msg.text ?? '';
  const filename = typeof msg.file?.name === 'string' ? msg.file.name : '';
  const cached = msgIndexCache.get(msg);
  if (cached && cached.name === name && cached.text === text && cached.filename === filename) {
    return cached.indexed;
  }
  const indexed = buildIndexedTerms(name, filename ? text + ' ' + filename : text);
  msgIndexCache.set(msg, { name, text, filename, indexed });
  return indexed;
}

// Keep the live chat and IndexedDB search aligned with the FTS5 prefix-AND query.
export function messageSearchTokens(query: string): string[] {
  const found = words(query);
  const limit = Math.min(8, found.length);
  const out: string[] = new Array(limit);
  for (let i = 0; i < limit; i += 1) {
    const word = found[i]!;
    if (word.length <= 40) {
      out[i] = word;
    } else {
      // Surrogate-safe code-point truncation only when > 40 code units
      out[i] = [...word].slice(0, 40).join('');
    }
  }
  return out;
}

export function matchesMessageSearch(
  msg: SearchableMessage,
  tokens: readonly string[]
): boolean {
  const tokLen = tokens.length;
  if (tokLen === 0) return false;
  const indexed = getIndexedTerms(msg);
  if (indexed.length === 0) return false;
  for (let i = 0; i < tokLen; i += 1) {
    const token = tokens[i]!;
    let pos = indexed.indexOf(token);
    while (pos !== -1) {
      if (indexed.charCodeAt(pos - 1) === 32) break;
      pos = indexed.indexOf(token, pos + 1);
    }
    if (pos === -1) return false;
  }
  return true;
}
