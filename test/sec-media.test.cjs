// Security hardening R1-10 / R1-11 (2026-12-05): media inputs must be priced and bounded by what they really are.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../hub/lib/safety.cjs");
const pricing = require("../hub/pricing.json");

function jpeg(w, h) { // SOI + APP0 stub + SOF0 with the given size + EOI (enough for a decoder to allocate w*h)
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), sof, Buffer.from([0xff, 0xd9])]);
}
function webp(w, h) { // VP8X canvas size (24-bit, minus one)
  const b = Buffer.alloc(30);
  b.write("RIFF", 0); b.writeUInt32LE(22, 4); b.write("WEBP", 8); b.write("VP8X", 12); b.writeUInt32LE(10, 16);
  b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3);
  return b;
}
function wav(seconds, rate = 8000) {
  const data = rate * seconds; // 8-bit mono
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate, 28); h.writeUInt16LE(1, 32); h.writeUInt16LE(8, 34); h.write("data", 36); h.writeUInt32LE(data, 40);
  return Buffer.concat([h, Buffer.alloc(data, 128)]);
}
const b64 = (b) => b.toString("base64");

test("R1-10 images: a non-PNG decompression bomb is refused or priced by its real size (upscale, remove_background)", () => {
  for (const [name, buf] of [["jpeg", jpeg(30000, 30000)], ["webp", webp(16000, 16000)]]) {
    let up;
    try { up = S.normalizeArgs("upscale_image", { image_base64: b64(buf), scale: 4 }, pricing); } catch (e) { up = e; }
    assert.ok(up instanceof Error || up.input_megapixels >= 256, `EXPLOIT: a ${name} declaring ${name === "jpeg" ? "30000x30000" : "16000x16000"} px passed the 2048 px upscale limit and was priced as ${up.input_megapixels} MP`);
    let rb;
    try { rb = S.normalizeArgs("remove_background", { image_base64: b64(buf) }, pricing); } catch (e) { rb = e; }
    assert.ok(rb instanceof Error, `EXPLOIT: remove_background accepted a ${name} bomb (no size limit at all, flat price)`);
  }
  const ok = S.normalizeArgs("upscale_image", { image_base64: b64(jpeg(1024, 768)), scale: 2 }, pricing);
  assert.ok(Math.abs(ok.input_megapixels - 0.786432) < 1e-6, "a normal JPEG is priced by its real size");
  assert.ok(S.normalizeArgs("remove_background", { image_base64: b64(jpeg(1024, 768)) }, pricing).image_base64);
  assert.throws(() => S.normalizeArgs("upscale_image", { image_base64: b64(Buffer.from("not an image at all, just bytes")) }, pricing), /image/i, "unknown formats are refused (cannot be sized)");
});

test("R1-11 audio: audio longer than the paid duration_seconds is refused before it runs", () => {
  let r;
  try { r = S.normalizeArgs("transcribe_audio", { audio_base64: b64(wav(600)), duration_seconds: 1 }, pricing); } catch (e) { r = e; }
  assert.ok(r instanceof Error, "EXPLOIT: 10 minutes of WAV were accepted at the price of duration_seconds=1");
  assert.ok(S.normalizeArgs("transcribe_audio", { audio_base64: b64(wav(30)), duration_seconds: 30 }, pricing).duration_seconds === 30);
  // opaque formats: at most 40 KB of audio per paid second (320 kbps)
  let o;
  try { o = S.normalizeArgs("transcribe_audio", { audio_base64: b64(Buffer.alloc(4_000_000, 7)), duration_seconds: 1 }, pricing); } catch (e) { o = e; }
  assert.ok(o instanceof Error, "EXPLOIT: 4 MB of audio priced as 1 second");
});

// R2-6: an aborted cod job must not interrupt the owner's own ComfyUI generation that is running ahead of it
test("R2-6 ComfyUI: an aborted job interrupts only its own running prompt", async () => {
  const http = require("node:http");
  const { Comfy } = require("../worker/lib/backends.cjs");
  let interrupts = [];
  let running = "owner-prompt";
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/prompt") return res.end(JSON.stringify({ prompt_id: "cod-1" }));
      if (req.url.startsWith("/history/")) return res.end("{}");
      if (req.url === "/queue" && req.method === "GET") return res.end(JSON.stringify({ queue_running: [[0, running]], queue_pending: [[1, "cod-1"]] }));
      if (req.url === "/interrupt") { interrupts.push(body); return res.end("{}"); }
      res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const c = new Comfy({ url: `http://127.0.0.1:${srv.address().port}` }, { allowRemoteBackends: false });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 400);
    await assert.rejects(c.run({}, ac.signal), /time limit/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(interrupts.length, 0, "EXPLOIT: the owner's running generation was interrupted by an aborted cod job");
    running = "cod-1";
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 400);
    await assert.rejects(c.run({}, ac2.signal), /time limit/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(interrupts.length, 1, "our own running prompt is still interrupted");
    assert.equal(JSON.parse(interrupts[0]).prompt_id, "cod-1");
  } finally { srv.close(); }
});
