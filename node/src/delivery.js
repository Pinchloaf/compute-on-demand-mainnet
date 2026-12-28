// Chunked, resumable result delivery. A result that is small is returned inline in the run response; a big
// one (images, video, long thinking-model output) is returned as metadata and pulled by the buyer in
// independent 1 MiB chunk requests (type "fetch" with an offset). A relay connection reset (relay data/time
// limit, NAT rebind, restart of the relay) then only costs the chunk in flight: the buyer reconnects and
// continues at the same offset. The hash of the assembled bytes is what the provider committed on-chain.
import { ethers } from "ethers";

export const INLINE_MAX = 1024 * 1024; // results up to this size ride in the run response
export const CHUNK = 1024 * 1024; // raw bytes per chunk (base64 on the wire: under the 4 MiB message cap)

/** Provider side: what to answer for `run` / `fetch` (no offset) for a committed job. */
export function describeDelivery(base, bytes, field = "result") {
  // field "sealed": `bytes` is the JSON of an encrypted envelope (the result encrypted to the buyer); chunked deliveries say so
  return bytes.length <= INLINE_MAX
    ? { ...base, [field]: JSON.parse(Buffer.from(bytes).toString("utf8")) }
    : { ...base, ...(field === "sealed" ? { sealed: true } : {}), chunked: { bytes: bytes.length, chunk: CHUNK } };
}

/** Provider side: one chunk of the committed result bytes. */
export function sliceChunk(bytes, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) throw Object.assign(new Error("bad offset"), { code: "bad_offset" });
  const end = Math.min(bytes.length, offset + CHUNK);
  return { offset, data: Buffer.from(bytes.subarray(offset, end)).toString("base64"), next: end, eof: end >= bytes.length };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Buyer side: pull all bytes through `getChunk(offset) -> { data, next, eof }`, resuming at the same offset
 * after any failure. Gives up after `maxFailures` consecutive failures on one chunk. `onProgress(done, total)`.
 */
export async function pullChunks(getChunk, total, { maxFailures = 12, backoffMs = 1000, onProgress } = {}) {
  const parts = [];
  let offset = 0, fails = 0;
  while (offset < total) {
    try {
      const c = await getChunk(offset);
      const buf = Buffer.from(String(c.data), "base64");
      if (c.offset !== offset || c.next !== offset + buf.length || buf.length === 0 || offset + buf.length > total) throw new Error("bad chunk");
      parts.push(buf);
      offset += buf.length;
      fails = 0;
      onProgress?.(offset, total);
    } catch (e) {
      if (e && e.remote && e.code !== "not_ready") throw e; // the provider refused: retrying won't help
      if (++fails >= maxFailures) throw e;
      await sleep(Math.min(backoffMs * fails, 10000));
    }
  }
  return Buffer.concat(parts, total);
}

export const hashBytes = (bytes) => ethers.keccak256(bytes);
