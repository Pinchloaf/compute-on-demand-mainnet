// Issue #9 BUG-069 / BUG-070 / BUG-071: hub PNG result validation, WAV duration pricing, llm_chat sum canary.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const S = require("../hub/lib/safety.cjs");
const C = require("../hub/lib/canary.cjs");
const pricing = require("../hub/pricing.json");
const { png } = require("../mock/png.cjs");

const b64 = (b) => b.toString("base64");

function pngStub(w, h, ct) {
  const b = Buffer.alloc(33); // signature + IHDR only: no IDAT, no IEND, zeroed CRC
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = 8;
  b[25] = ct;
  return b;
}

function wavPcm({ seconds = 100, sampleRate = 16000, channels = 1, bits = 16, byteRate, blockAlign } = {}) {
  const frame = channels * (bits / 8);
  const dataLen = Math.round(sampleRate * frame * seconds);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + dataLen, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(byteRate == null ? sampleRate * frame : byteRate, 28);
  h.writeUInt16LE(blockAlign == null ? frame : blockAlign, 32);
  h.writeUInt16LE(bits, 34);
  h.write("data", 36);
  h.writeUInt32LE(dataLen, 40);
  return Buffer.concat([h, Buffer.alloc(dataLen)]);
}

test("BUG-069: a 33-byte PNG signature+IHDR stub is not a valid image result", () => {
  const gen = S.validateResult("generate_image", { width: 1024, height: 1024 }, { type: "image", mime: "image/png", base64: b64(pngStub(1024, 1024, 2)) }, pricing);
  assert.equal(gen.ok, false, "EXPLOIT: generate_image accepted a header-only PNG stub");
  assert.equal(gen.reason, "not a valid PNG");
  const rb = S.validateResult("remove_background", {}, { type: "image", mime: "image/png", base64: b64(pngStub(10, 10, 6)) }, pricing);
  assert.equal(rb.ok, false, "EXPLOIT: remove_background accepted a header-only PNG stub");
  const garbage = S.validateResult("generate_image", { width: 1024, height: 1024 }, { type: "image", mime: "image/png", base64: b64(Buffer.alloc(64, 7)) }, pricing);
  assert.equal(garbage.ok, false);
  const honest = S.validateResult("generate_image", { width: 64, height: 64 }, { type: "image", mime: "image/png", base64: b64(png(64, 64)) }, pricing);
  assert.equal(honest.ok, true, honest.reason);
  const honestRgba = S.validateResult("remove_background", {}, { type: "image", mime: "image/png", base64: b64(png(32, 32, { alpha: true })) }, pricing);
  assert.equal(honestRgba.ok, true, honestRgba.reason);
});

test("BUG-069: PNG input sizing still reads IHDR from a prefix, without requiring IEND", () => {
  const full = png(128, 96);
  const prefix = full.subarray(0, 33);
  const info = S.imageInfo(prefix);
  assert.ok(info, "imageInfo must size a PNG from its header prefix");
  assert.equal(info.width, 128);
  assert.equal(info.height, 96);
  const sized = S.normalizeArgs("upscale_image", { image_base64: b64(full), scale: 2 }, pricing);
  assert.ok(Math.abs(sized.input_megapixels - 0.012288) < 1e-9);
});

test("BUG-069: PNG with a bad CRC, missing IEND, or trailing bytes is rejected", () => {
  const good = png(16, 16);
  const badCrc = Buffer.from(good);
  badCrc[29] ^= 0xff; // IHDR CRC
  assert.equal(S.validateResult("generate_image", { width: 16, height: 16 }, { type: "image", mime: "image/png", base64: b64(badCrc) }, pricing).ok, false);
  const noEnd = good.subarray(0, good.length - 12);
  assert.equal(S.validateResult("generate_image", { width: 16, height: 16 }, { type: "image", mime: "image/png", base64: b64(noEnd) }, pricing).ok, false);
  const trailing = Buffer.concat([good, Buffer.from("xxxx")]);
  assert.equal(S.validateResult("generate_image", { width: 16, height: 16 }, { type: "image", mime: "image/png", base64: b64(trailing) }, pricing).ok, false);
});

test("BUG-070: WAV duration is derived from sampleRate/channels/bits, not a spoofed byteRate", () => {
  const honest = wavPcm({ seconds: 100, byteRate: 32000 });
  const spoofed = wavPcm({ seconds: 100, byteRate: 3200000 });
  assert.equal(S.audioMinSeconds(honest), 100);
  assert.equal(S.audioMinSeconds(spoofed), 100, "EXPLOIT: inflated byteRate made 100 s of PCM look like 1 s");
  assert.throws(() => S.normalizeArgs("transcribe_audio", { audio_base64: b64(honest), duration_seconds: 1 }, pricing), /100 s long/);
  assert.throws(() => S.normalizeArgs("transcribe_audio", { audio_base64: b64(spoofed), duration_seconds: 1 }, pricing), /100 s long/);
  const paid = S.normalizeArgs("transcribe_audio", { audio_base64: b64(spoofed), duration_seconds: 100 }, pricing);
  assert.equal(paid.duration_seconds, 100);
});

test("BUG-070: honest 8-bit WAV from the existing media tests still prices by real length", () => {
  const rate = 8000, seconds = 30, data = rate * seconds;
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate, 28); h.writeUInt16LE(1, 32); h.writeUInt16LE(8, 34); h.write("data", 36); h.writeUInt32LE(data, 40);
  const buf = Buffer.concat([h, Buffer.alloc(data, 128)]);
  assert.equal(S.audioMinSeconds(buf), 30);
  assert.equal(S.normalizeArgs("transcribe_audio", { audio_base64: b64(buf), duration_seconds: 30 }, pricing).duration_seconds, 30);
});

test("BUG-071: llm_chat sum canary rejects a reply that enumerates every possible sum", () => {
  const enumeration = Array.from({ length: 179 }, (_, i) => i + 20).join(" ");
  for (const value of [20, 42, 99, 198]) {
    const r = C.checkCanary("llm_chat", { kind: "sum", value }, { text: enumeration });
    assert.equal(r.ok, false, `EXPLOIT: enumeration passed sum canary for ${value}`);
  }
  assert.equal(C.checkCanary("llm_chat", { kind: "sum", value: 42 }, { text: "42" }).ok, true);
  assert.equal(C.checkCanary("llm_chat", { kind: "sum", value: 42 }, { text: "The answer is 42." }).ok, true);
  assert.equal(C.checkCanary("llm_chat", { kind: "sum", value: 75 }, { text: "47 + 28 = 75" }).ok, true);
  assert.equal(C.checkCanary("llm_chat", { kind: "sum", value: 42 }, { text: "hello" }).ok, false);
  const shortRun = C.checkCanary("llm_chat", { kind: "sum", value: 42 }, { text: "40 41 42 43 44 45" });
  assert.equal(shortRun.ok, false, "a consecutive run that includes the answer is still an enumeration");
});

test("BUG-069 helper: mock PNG CRCs stay valid under the stricter result parser", () => {
  const buf = png(8, 8, { alpha: true });
  assert.equal(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true);
  assert.equal(zlib.crc32(buf.subarray(12, 29)) >>> 0, buf.readUInt32BE(29));
});
