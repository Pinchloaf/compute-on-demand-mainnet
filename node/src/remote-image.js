// Structurally fail-closed remote image detector & neutralizer for untrusted peer text.
// Zero external dependencies; strictly O(N) linear time; zero HTML5/CommonMark/GFM parser-skipping.
//
// Invariant:
//   1. Markdown images MUST contain "![".
//   2. Raw HTML (tags, comments, bogus comments, PIs, declarations, CDATA, SVG, MathML) MUST
//      contain "<" followed by [A-Za-z/!?] (excluding strict <https?://...>, <mailto:...>,
//      and <email> autolinks, which markdown-it renders as inert <a> links).
//   3. A string is flagged by hasRemoteImage(s) if it contains either "![" or non-autolink raw
//      HTML AND contains a remote URL indicator (http:/https:/ftp:/protocol-relative //, checked
//      after iterative HTML-entity decoding, CSS/Markdown backslash decoding, and control/blockquote
//      normalization) or active HTML/script loader (<script, on*=, javascript:, data:text/html,
//      data:image/svg).
//   4. When hasRemoteImage(s) is true, neutralizeImageString(s) eliminates every "![" and every
//      "<[A-Za-z/!?]" (escaping "<" to "&lt;" and breaking "!["), and defangs http(s)/ftp and
//      protocol-relative "//" outside reference-definition lines. After neutralization it is
//      mathematically impossible for markdown-it({ html: true }) + Chrome to render an <img> or
//      any raw HTML element.

const NAMED_ENTITIES = Object.freeze({
  colon: ":",
  sol: "/",
  bsol: "\\",
  tab: "\t",
  newline: "\n",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  num: "#",
  excl: "!",
  lpar: "(",
  rpar: ")",
});

const URI_AUTOLINK_RE = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;
const EMAIL_AUTOLINK_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

// Strict CommonMark autolink at index i (where s[i] === "<").
// Returns index right after closing ">" if s[i..] is a strict http/https/mailto/email autolink, else -1.
function matchStrictAutolink(s, i) {
  const n = s.length;
  let j = i + 1;
  while (j < n) {
    const c = s.charCodeAt(j);
    if (c === 62 /* > */) break;
    if (c <= 0x20 || c === 0x7f || c === 60 /* < */ || c === 34 /* " */ || c === 39 /* ' */) return -1;
    j++;
  }
  if (j >= n || s.charCodeAt(j) !== 62) return -1;
  const inner = s.slice(i + 1, j);
  if (URI_AUTOLINK_RE.test(inner) || EMAIL_AUTOLINK_RE.test(inner)) return j + 1;
  return -1;
}

function isHtmlOpenerNext(c) {
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 47 || // /
    c === 33 || // !
    c === 63 // ?
  );
}

// True if s contains any "<" followed by [A-Za-z/!?] that is NOT a strict autolink. Strictly O(N).
function hasNonAutolinkHtml(s) {
  const n = s.length;
  let i = s.indexOf("<");
  while (i !== -1 && i + 1 < n) {
    if (isHtmlOpenerNext(s.charCodeAt(i + 1))) {
      const end = matchStrictAutolink(s, i);
      if (end === -1) return true;
      i = s.indexOf("<", end);
      continue;
    }
    i = s.indexOf("<", i + 1);
  }
  return false;
}

// Single-pass O(N) HTML character reference decoder (numeric with optional ";", key named entities).
// Out-of-range code points (> 0x10FFFF) are replaced with U+FFFD (never throws RangeError).
function decodeHtmlEntitiesOnce(s) {
  if (s.indexOf("&") === -1) return s;
  return s.replace(/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([A-Za-z]+);?)/g, (m, hex, dec, name) => {
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "\uFFFD";
      return String.fromCodePoint(cp);
    }
    if (dec !== undefined) {
      const cp = parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "\uFFFD";
      return String.fromCodePoint(cp);
    }
    const low = name.toLowerCase();
    const hasSemi = m.charCodeAt(m.length - 1) === 59;
    if (hasSemi && Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, low)) {
      return NAMED_ENTITIES[low];
    }
    if (!hasSemi && (low === "amp" || low === "lt" || low === "gt" || low === "quot")) {
      return NAMED_ENTITIES[low];
    }
    return m;
  });
}

// Single-pass O(N) CSS Syntax Level 3 + Markdown backslash escape decoder using V8 native replace.
// Also strips CSS string line continuations ("\\" + newline + optional blockquote "> " prefixes).
const BACKSLASH_RE = /\\(?:(?:\r\n|\r|\n|\f)(?:[ \t]*>[ \t]?)*|([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([\s\S]))/g;
function decodeBackslashEscapes(s) {
  if (s.indexOf("\\") === -1) return s;
  return s.replace(BACKSLASH_RE, (m, hex, ch) => {
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      return !Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff ? "\uFFFD" : String.fromCodePoint(cp);
    }
    return ch !== undefined ? ch : "";
  });
}

const REMOTE_SCHEME_RE = /(?:https?|ftp)\s*:/i;
const PROTO_REL_RE = /(?:(?:^|[^A-Za-z0-9+.:\/\\-])|\]:\s*)(?:\/\/+|\/\\|\\\/|\\\\)[^\s"'<>]/;
const ACTIVE_HTML_RE = /<script\b|\bon[a-z]+\s*=|\bjavascript\s*:|\bdata\s*:\s*(?:text\/html|image\/svg)/i;

function matchesRemoteUrl(s) {
  return REMOTE_SCHEME_RE.test(s) || PROTO_REL_RE.test(s);
}

const MAX_ENTITY_PASSES = 4;

// True if s contains any remote URL indicator (raw, entity-encoded, CSS/Markdown-escaped,
// control-char-split, or blockquote-line-split). Strictly O(N).
function hasRemoteUrlIndicator(s, hasHtml) {
  if (matchesRemoteUrl(s)) return true;
  if (hasHtml && ACTIVE_HTML_RE.test(s)) return true;

  // Decode HTML entities iteratively up to MAX_ENTITY_PASSES (handles nested <iframe srcdoc="...">).
  // Fail closed if entities are still peeling at the depth cap inside raw HTML.
  let dec = s;
  for (let pass = 0; pass < MAX_ENTITY_PASSES; pass++) {
    const next = decodeHtmlEntitiesOnce(dec);
    if (next === dec) break;
    dec = next;
    if (matchesRemoteUrl(dec) || (hasHtml && ACTIVE_HTML_RE.test(dec))) return true;
    if (pass === MAX_ENTITY_PASSES - 1 && hasHtml && /\bsrcdoc\s*=/i.test(dec)) return true;
  }

  // Decode CSS / Markdown backslash escapes & line continuations
  const unesc = decodeBackslashEscapes(dec);
  if (unesc !== dec) {
    if (matchesRemoteUrl(unesc) || (hasHtml && ACTIVE_HTML_RE.test(unesc))) return true;
  }

  // Strip newlines + blockquote ">" continuations and ASCII C0/DEL control chars
  const flat = unesc
    .replace(/(?:\r\n|\r|\n)(?:[ \t]*>[ \t]?)*/g, "")
    .replace(/[\x00-\x1f\x7f]+/g, "");
  if (flat !== unesc) {
    if (matchesRemoteUrl(flat) || (hasHtml && ACTIVE_HTML_RE.test(flat))) return true;
  }

  return false;
}

/** True if s contains a markdown or HTML image/raw-HTML construct that can load a remote resource. Linear time. */
export function hasRemoteImage(s) {
  if (typeof s !== "string" || s.length === 0) return false;
  const hasMdImg = s.indexOf("![") !== -1;
  const hasHtml = hasNonAutolinkHtml(s);
  if (!hasMdImg && !hasHtml) return false;
  return hasRemoteUrlIndicator(s, hasHtml);
}

const inertEcho = (t) => String(t).replace(/!\[/g, "&#33;[").replace(/</g, "&lt;");
const defangScheme = (url) => url.replace(/^(https?|ftp)(?=:\/\/)/i, (x) => x[0] + "xx" + x.slice(3));

// Right-to-left delimiter index for strictly O(N) forward lookups (no rescans from every "![").
// nextDelim(s, ch) returns an Int32Array d of length n + 1 where d[p] is the smallest index >= p
// holding ch, or n if none. Built once per call in a single backward pass.
function nextDelim(s, code) {
  const n = s.length;
  const d = new Int32Array(n + 1);
  d[n] = n;
  for (let p = n - 1; p >= 0; p--) d[p] = s.charCodeAt(p) === code ? p : d[p + 1];
  return d;
}

// Position of the next "![" at or after p, or -1 (same convention as s.indexOf("![", p)).
function nextBang(s, nextBangArr, p) {
  const n = s.length;
  if (p >= n) return -1;
  const q = nextBangArr[p];
  return q >= n ? -1 : q;
}

// Positions where "![" starts, indexed like nextDelim: b[p] = smallest j >= p with s[j..j+1] === "![", or n.
function nextBangTable(s) {
  const n = s.length;
  const b = new Int32Array(n + 1);
  b[n] = n;
  for (let p = n - 1; p >= 0; p--) {
    b[p] = s.charCodeAt(p) === 33 /* ! */ && p + 1 < n && s.charCodeAt(p + 1) === 91 /* [ */ ? p : b[p + 1];
  }
  return b;
}

// Rewrite simple explicit reference images ![alt][label] when no remote URL is present in s
// (preserves A13/A14 protection against cross-field reference definition concatenation).
// Strictly O(N): delimiter positions are precomputed once instead of rescanned from every "![";
// the decision logic is identical to the original forward-indexOf version.
function neutralizeExplicitRefsOnly(s, count) {
  if (s.indexOf("![") === -1) return s;
  let out = "";
  let pos = 0;
  const n = s.length;
  const bang = nextBangTable(s);
  let i = nextBang(s, bang, 0);
  let rb = null; // next "]" table
  let lb = null; // next "[" table
  let nl = null; // next "\n" table
  while (i !== -1) {
    if (rb === null) {
      rb = nextDelim(s, 93 /* ] */);
      lb = nextDelim(s, 91 /* [ */);
      nl = nextDelim(s, 10 /* \n */);
    }
    const closeAlt = rb[i + 2];
    if (closeAlt >= n) break; // s.indexOf("]", i + 2) === -1
    const nextImg = nextBang(s, bang, i + 2);
    if (
      closeAlt + 1 < n &&
      s.charCodeAt(closeAlt + 1) === 91 /* [ */ &&
      (nextImg === -1 || nextImg > closeAlt)
    ) {
      const closeLbl = rb[Math.min(closeAlt + 2, n)];
      if (closeLbl < n && closeLbl > closeAlt + 2) {
        // alt = s[i+2, closeAlt): contains "[" / "\n" iff the next one lies before closeAlt.
        // lbl = s[closeAlt+2, closeLbl): same test against closeLbl.
        if (lb[i + 2] >= closeAlt && nl[i + 2] >= closeAlt && lb[closeAlt + 2] >= closeLbl && nl[closeAlt + 2] >= closeLbl) {
          const alt = s.slice(i + 2, closeAlt);
          const lbl = s.slice(closeAlt + 2, closeLbl);
          out += s.slice(pos, i) + "[remote image removed: " + inertEcho(alt) + "][" + inertEcho(lbl) + "]";
          count.n++;
          pos = closeLbl + 1;
          i = nextBang(s, bang, pos);
          continue;
        }
      }
    }
    i = nextBang(s, bang, i + 2);
  }
  return pos === 0 ? s : out + s.slice(pos);
}

// Fast-path clean rewrite for simple standalone inline markdown images ![alt](https?://...)
// or ![alt](<https?://...> "title") when no raw HTML is present.
// Strictly O(N): every "![", "]", "(" and ")" lookup uses precomputed delimiter tables.
function trySimpleInlineRewrite(s, count) {
  if (hasNonAutolinkHtml(s)) return null;
  let out = "";
  let pos = 0;
  let changed = false;
  const n = s.length;
  const bang = nextBangTable(s);
  let i = nextBang(s, bang, 0);
  let rb = null;
  let lb = null;
  let nl = null;
  let rp = null; // next ")" table
  while (i !== -1) {
    if (rb === null) {
      rb = nextDelim(s, 93 /* ] */);
      lb = nextDelim(s, 91 /* [ */);
      nl = nextDelim(s, 10 /* \n */);
      rp = nextDelim(s, 41 /* ) */);
    }
    const closeAlt = rb[i + 2];
    if (closeAlt >= n || closeAlt + 1 >= n || s.charCodeAt(closeAlt + 1) !== 40 /* ( */) return null;
    // alt = s[i+2, closeAlt) never contains "]" (closeAlt is the first "]" at/after i+2).
    if (lb[i + 2] < closeAlt || nl[i + 2] < closeAlt) return null;
    const alt = s.slice(i + 2, closeAlt);
    const closeParen = rp[Math.min(closeAlt + 2, n)];
    if (closeParen >= n) return null;
    const inner = s.slice(closeAlt + 2, closeParen).trim();
    let url = inner;
    if (inner.startsWith("<")) {
      const gt = inner.indexOf(">");
      if (gt === -1) return null;
      url = inner.slice(1, gt);
    }
    if (url.indexOf("(") !== -1 || url.indexOf("\n") !== -1 || /[\s"'<>]/.test(url)) return null;
    if (!/^(?:https?|ftp):\/\//i.test(url)) return null;
    out += s.slice(pos, i) + "[remote image removed: " + alt + "] (" + defangScheme(url) + ")";
    count.n++;
    changed = true;
    pos = closeParen + 1;
    i = nextBang(s, bang, pos);
  }
  if (!changed) return null;
  const res = out + s.slice(pos);
  if (res.indexOf("![") !== -1 || hasRemoteImage(res)) return null;
  return res;
}

// Defang http(s)/ftp:// and protocol-relative // outside Markdown reference-definition lines.
function defangNonRefDefLines(s) {
  if (!/(?:https?|ftp):\/\/|\/\//i.test(s)) return s;
  return s
    .split("\n")
    .map((line) => {
      if (/^[ \t]{0,3}\[[^\]]+\]:/.test(line)) return line;
      return line
        .replace(/(?:https?|ftp)(?=:)/gi, (x) => x[0] + "xx" + x.slice(3))
        .replace(/\/\//g, "[//]");
    })
    .join("\n");
}

/**
 * Rewrite remote images and raw HTML in s into inert text; adds the count to count.n.
 * Strictly O(N) linear time and fail-closed: when hasRemoteImage(s) is true, the returned
 * string is guaranteed to contain zero "![" sequences and zero "<[A-Za-z/!?]" raw HTML openers.
 */
export function neutralizeImageString(s, count = { n: 0 }) {
  if (typeof s !== "string" || s.length === 0) return s;

  if (!hasRemoteImage(s)) {
    return neutralizeExplicitRefsOnly(s, count);
  }

  // Human-readable fast path for clean inline markdown images with no raw HTML
  const simple = trySimpleInlineRewrite(s, count);
  if (simple !== null) return simple;

  // Fail-closed linear rewrite:
  // 1. Rewrite clean explicit ref images ![alt][label] into "[remote image removed: alt][label]"
  let out = neutralizeExplicitRefsOnly(s, count);

  // 2. Break every remaining "![" -> "&#33;[" so markdown-it can never emit an <img>
  if (out.indexOf("![") !== -1) {
    out = out.replace(/!\[/g, () => {
      count.n++;
      return "&#33;[";
    });
  }

  // 3. Escape every "<" followed by [A-Za-z/!?] -> "&lt;" so HTML5 can never parse any tag/comment/PI/CDATA
  if (out.indexOf("<") !== -1) {
    out = out.replace(/<(?=[A-Za-z/!?])/g, () => {
      count.n++;
      return "&lt;";
    });
  }

  // 4. Defang live http(s)/ftp:// and protocol-relative // outside reference-definition lines
  out = defangNonRefDefLines(out);

  return out;
}
