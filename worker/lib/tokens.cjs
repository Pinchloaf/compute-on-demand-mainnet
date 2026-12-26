"use strict";
// Prompt-size estimates for the context-window pre-check (issue #21).
// Real tokenizers need about 4 ASCII characters per token for English, but text outside ASCII is far denser:
// an emoji is 4 UTF-8 bytes and 2+ tokens, CJK 3 bytes and 1-2 tokens, Cyrillic / Arabic 2 bytes and ~1 token.
// "chars / 4" therefore under-counted emoji-heavy prompts 4x (a 3000-emoji prompt needs ~6000 tokens, chars/4 said
// 1500) and they were accepted, funded and then refused by the backend. The estimate here is byte-based:
// 1 token per 4 ASCII letters/spaces, 1 per digit, 0.8 per symbol, plus 1 token per 2 non-ASCII bytes, rounded up. It is an UPPER-ish estimate for dense
// scripts and the same as before for English; where the backend has a tokenizer endpoint (llama.cpp /tokenize) the
// exact count is used instead (see jobs.cjs).
const ASCII_PER_TOKEN = 4;
const NON_ASCII_BYTES_PER_TOKEN = 2;
const PUNCT_TOKENS = 0.8;
const PER_MESSAGE_OVERHEAD = 4; // role markers / template tokens per chat message
const REPLY_PRIMING = 8;

function utf8Split(text) {
  let ascii = 0;
  let other = 0;
  let digits = 0;
  let punct = 0;
  const s = String(text == null ? "" : text);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      ascii++;
      if (c >= 0x30 && c <= 0x39) digits++;
      else if (c > 0x20 && c < 0x7f && !((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a))) punct++;
    } else if (c < 0x800) other += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      other += 4; // surrogate pair = one astral character (emoji)
      i++;
    } else other += 3;
  }
  return { ascii, other, digits, punct };
}
/** Estimated tokens of one text (see above). */
function estimateTokens(text) {
  const { ascii, other, digits, punct } = utf8Split(text);
  // letters and spaces: ~4 per token. Digits: one token each (Qwen/Llama-style tokenizers split numbers: a 4.7k-char
  // "0,7,14,..." prompt was 4705 tokens, chars/4 said 1175 - the #21 token-dense soak case). Symbols: ~0.8 each.
  const words = ascii - digits - punct;
  return Math.ceil(words / ASCII_PER_TOKEN + digits + punct * PUNCT_TOKENS + other / NON_ASCII_BYTES_PER_TOKEN);
}
/** Estimated prompt tokens of a chat: content + a small per-message template overhead. */
function estimateMessagesTokens(messages) {
  let n = REPLY_PRIMING;
  for (const m of messages || []) n += estimateTokens(m && m.content) + PER_MESSAGE_OVERHEAD;
  return n;
}
module.exports = { estimateTokens, estimateMessagesTokens, utf8Split };
