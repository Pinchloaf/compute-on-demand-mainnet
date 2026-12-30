"use strict";
// Sec-2 #4: known-answer spot checks ("canaries") for llm_chat and transcribe_audio. Before, only run_cpu_task providers
// got canaries, and llm_chat / transcription results were only type-checked, so a provider selling only those could return
// junk and still be paid. A canary is unpaid, looks like any other job to the worker (same id format, normal args) and has
// a checkable answer that changes every time:
//   llm_chat         temperature 0: "repeat this code" (random code) or "what is A + B" (random 2-digit numbers)
//   transcribe_audio 4 random spoken digits, built from short CC BY-SA 4.0 recordings (Free Spoken Digit Dataset, attribution in hub/assets/canary-digits.json) with random gaps and gain
// Checks are tolerant (thinking blocks stripped, punctuation / case / digit words ignored, 3 of 4 digits in order) so a
// working small model or Whisper passes; text that does not contain the answer fails.
// Limits: the digit recordings are public, so a provider determined to cheat could build a matcher for them; canaries catch
// junk / no-backend providers, not a targeted adversary (paid disputes and reputation do that).
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const WORDS = ["amber", "basil", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kestrel", "lumen", "maple", "nectar", "onyx", "pepper", "quartz", "raven", "saffron", "tundra", "umber", "violet", "willow", "xenon", "yarrow", "zephyr"];
const DIGIT_WORDS = { zero: 0, oh: 0, o: 0, one: 1, won: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9 };
const CANARY_TOOLS = ["run_cpu_task", "llm_chat", "transcribe_audio"];

let DIGITS = null;
function digitSamples() {
  if (!DIGITS) {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "assets", "canary-digits.json"), "utf8"));
    DIGITS = { rate: j.sampleRate, pcm: j.digits.map((b) => { const buf = Buffer.from(b, "base64"); return new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2); }) };
  }
  return DIGITS;
}
function wav(samples, rate) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(samples[i], i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
/** Spoken digits as a 16-bit mono WAV: random silence (0.25-0.6 s) between digits, random gain per digit (0.6-1.0). */
function digitsWav(digits, rnd = Math.random) {
  const { rate, pcm } = digitSamples();
  const out = [];
  const gap = () => new Array(Math.round(rate * (0.25 + 0.35 * rnd()))).fill(0);
  out.push(...gap());
  for (const d of digits) {
    const g = 0.6 + 0.4 * rnd();
    for (const s of pcm[d]) out.push(Math.max(-32768, Math.min(32767, Math.round(s * g))));
    out.push(...gap());
  }
  return { wav: wav(out, rate), seconds: out.length / rate };
}

/** A canary job for tool: { args, expect } (expect is stored with the job, never sent to the worker). */
function makeCanary(tool, { rnd = Math.random } = {}) {
  const int = (n) => Math.floor(rnd() * n);
  if (tool === "run_cpu_task") {
    const input = crypto.randomBytes(24).toString("hex");
    return { args: { task: "sha256", input }, expect: null }; // fully recomputed by validateResult
  }
  if (tool === "llm_chat") {
    if (rnd() < 0.5) {
      const code = `${WORDS[int(WORDS.length)]}-${1000 + int(9000)}`;
      return { args: { messages: [{ role: "user", content: `Reply with exactly this code and nothing else: ${code}` }], max_tokens: 1024, temperature: 0 }, expect: { kind: "echo", code } };
    }
    const a = 10 + int(90);
    const b = 10 + int(90);
    return { args: { messages: [{ role: "user", content: `What is ${a} + ${b}? Answer with just the number.` }], max_tokens: 1024, temperature: 0 }, expect: { kind: "sum", value: a + b } };
  }
  if (tool === "transcribe_audio") {
    const digits = [int(10), int(10), int(10), int(10)];
    const { wav: w, seconds } = digitsWav(digits, rnd);
    return { args: { audio_base64: w.toString("base64"), duration_seconds: Math.max(1, Math.ceil(seconds) + 1), language: "en" }, expect: { kind: "digits", digits } };
  }
  return null;
}

function visibleText(t) {
  return String(t || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*<\/think>/i, "");
}
function spokenDigits(text) {
  const out = [];
  for (const tok of String(text || "").toLowerCase().match(/[a-z]+|\d/g) || []) {
    if (/^\d$/.test(tok)) out.push(Number(tok));
    else if (tok in DIGIT_WORDS) out.push(DIGIT_WORDS[tok]);
  }
  return out;
}
function lcs(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return dp[a.length][b.length];
}
/** { ok, reason } for a canary result (after validateResult accepted its shape). */
function checkCanary(tool, expect, result) {
  if (!expect) return { ok: true };
  const text = result && typeof result.text === "string" ? result.text : "";
  if (expect.kind === "echo") {
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const visible = visibleText(text).trim(); const codeTokens = visible.toLowerCase().match(/[a-z]+-[0-9]{4}/g) || []; if (visible.length > 256 || codeTokens.length > 3) return { ok: false, reason: "llm canary: echo reply enumerates the code space" }; return norm(visible).includes(norm(expect.code)) ? { ok: true } : { ok: false, reason: "llm canary: the reply did not contain the requested code" };
  }
  if (expect.kind === "sum") {
    const nums = (visibleText(text).replace(/(\d),(\d{3})/g, "$1$2").match(/-?\d+/g) || []).map(Number);
    // BUG-071: "includes the sum" is not enough: two 2-digit addends make every sum land in 20..198, so a reply
    // that enumerates that range would pass every canary. The prompt asks for just the number; a working model
    // may still restate the addends or a short calculation, but a long list / consecutive run is not an answer.
    if (!nums.includes(expect.value)) return { ok: false, reason: "llm canary: wrong or missing answer" };
    const distinct = [...new Set(nums)].sort((a, b) => a - b);
    if (nums.length > 8 || distinct.length > 8) return { ok: false, reason: "llm canary: wrong or missing answer" };
    let run = 1;
    for (let i = 1; i < distinct.length; i++) {
      run = distinct[i] === distinct[i - 1] + 1 ? run + 1 : 1;
      if (run >= 6) return { ok: false, reason: "llm canary: wrong or missing answer" };
    }
    return { ok: true };
  }
  if (expect.kind === "digits") {
    const heard = spokenDigits(text);
    return heard.length <= 12 && lcs(heard, expect.digits) >= 3 ? { ok: true } : { ok: false, reason: "transcription canary: the spoken digits were not in the transcript" };
  }
  return { ok: false, reason: "unknown canary" };
}

module.exports = { makeCanary, checkCanary, digitsWav, spokenDigits, visibleText, CANARY_TOOLS, digitSamples };
