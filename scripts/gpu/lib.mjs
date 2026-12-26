// GPU test helpers (run on the Z640). Starts llama-server through the worker's own hardened launcher (worker/lib/privacy.cjs).
import { createRequire } from "node:module";
import { execFileSync, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
const require = createRequire(import.meta.url);
export const REPO = process.env.COD_REPO || new URL("../..", import.meta.url).pathname;
export const PRIV = require(`${REPO}/worker/lib/privacy.cjs`);
export const LLAMA = process.env.LLAMA_BIN || `${os.homedir()}/cod-gpu/llama.cpp/build-cuda/bin`;
export const MODELS = `${os.homedir()}/cod-gpu/models`;
export const M = { "1.5b": "qwen2.5-1.5b-instruct-q4_k_m.gguf", "4b": "qwen3-4b-heretic-q4ks.gguf", "7b": "qwen2.5-7b-q8_0.gguf", "12b": "qwen3.6-12b-iq4ks.gguf" };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const KEY = "gpu-test-key-" + Math.random().toString(36).slice(2);
export function smi() {
  const o = execFileSync("nvidia-smi", ["--query-gpu=memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,clocks.sm,clocks.mem,clocks_throttle_reasons.active,fan.speed", "--format=csv,noheader,nounits"]).toString().trim().split(",").map((s) => s.trim());
  return { usedMiB: +o[0], totalMiB: +o[1], util: +o[2], tempC: +o[3], powerW: +o[4], smMHz: +o[5], memMHz: +o[6], throttle: o[7], fan: o[8] };
}
export async function startServer({ model, port = 18080, ctx = 4096, parallel = 1, ngl = 99, extra = [], cuda = true, env = {}, bin } = {}) {
  const penv = { ...process.env, ...env, LD_LIBRARY_PATH: LLAMA };
  if (!cuda) penv.CUDA_VISIBLE_DEVICES = "";
  const { child, args } = PRIV.launchLlamaServer({ bin: bin || `${LLAMA}/llama-server`, apiKey: KEY, env: penv, model: `${MODELS}/${M[model] || model}`, port, ctx, parallel, gpuLayers: ngl, extra });
  let exited = null; child.on("exit", (c, s) => { exited = { code: c, signal: s }; });
  const t0 = Date.now();
  for (;;) {
    if (exited) return { ok: false, exited, child, args, loadMs: Date.now() - t0 };
    try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }); if (r.ok) break; } catch {}
    if (Date.now() - t0 > 180000) { child.kill("SIGKILL"); return { ok: false, exited: "timeout", child, args }; }
    await sleep(500);
  }
  return { ok: true, child, args, port, loadMs: Date.now() - t0, get exited() { return exited; }, stop: () => stopProc(child) };
}
export function stopProc(child, sig = "SIGTERM") { return new Promise((res) => { if (child.exitCode !== null || child.signalCode) return res(); child.once("exit", res); child.kill(sig); setTimeout(() => child.kill("SIGKILL"), 8000).unref(); }); }
export async function chat(port, body, { stream = false, timeoutMs = 600000, key = KEY } = {}) {
  const t0 = performance.now();
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ model: "x", ...body, ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}) }), signal: AbortSignal.timeout(timeoutMs) });
  if (!stream) { const txt = await r.text(); let j; try { j = JSON.parse(txt); } catch { j = { raw: txt.slice(0, 300) }; } return { status: r.status, ms: performance.now() - t0, j }; }
  let first = null, n = 0, text = "", usage = null, buf = "";
  const dec = new TextDecoder();
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) { const ev = buf.slice(0, i); buf = buf.slice(i + 2); const m = ev.match(/^data: (.*)$/m); if (!m || m[1] === "[DONE]") continue; try { const j = JSON.parse(m[1]); if (j.usage) usage = j.usage; if (j.timings) usage = { ...(usage || {}), timings: j.timings }; const d = j.choices && j.choices[0] && j.choices[0].delta; if (d && (d.content || d.reasoning_content)) { if (first === null) first = performance.now() - t0; n++; text += d.content || ""; } } catch {} }
  }
  return { status: r.status, ms: performance.now() - t0, ttftMs: first, chunks: n, text, usage };
}
export const lorem = (words, seed = "") => { const w = ["alpha", "bravo", "delta", "echo", "foxtrot", "gamma", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango", "uniform"]; let s = seed, x = 12345; for (let i = 0; i < words; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; s += " " + w[x % w.length]; } return s; };
export const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
export function pidsVram() { try { return execFileSync("nvidia-smi", ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]).toString().trim(); } catch { return ""; } }
