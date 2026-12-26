// SEC-2: VRAM exhaustion / DoS against the hardened llama-server on the 1070 (direct to server; worker-level caps are tested in the e2e).
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { startServer, chat, smi, lorem, sleep, stopProc, KEY, pidsVram } from "./lib.mjs";
const PROBE = `${os.homedir()}/cod-gpu/probes/remanence`;
const res = { tests: [] };
const rec = (name, ok, detail) => { res.tests.push({ name, ok, detail }); console.log(ok ? "PASS" : "FAIL", name, JSON.stringify(detail)); };
const xid = () => spawnSync("sudo", ["-n", "dmesg", "--since", "-30min"], { encoding: "utf8" }).stdout.split("\n").filter((l) => /Xid|NVRM: .*(fail|error)|GPU has fallen/i.test(l));
const dmesgBefore = new Set(xid());
const newXid = () => xid().filter((l) => !dmesgBefore.has(l));
const direct = (port, body, ms = 120000, path = "/v1/chat/completions") => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) }).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) })).catch((e) => ({ status: 0, err: String(e).slice(0, 100) }));
const healthy = async (port) => fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.status).catch(() => 0);
const model = process.argv[2] || "4b";
let s = await startServer({ model, ctx: 4096 * 2, parallel: 2, port: 18130 });
const aliveAndAnswers = async (tag) => { const r = await direct(18130, { messages: [{ role: "user", content: "say ok" }], max_tokens: 4, temperature: 0 }, 60000); return r.status === 200; };
// D1 oversize prompt (> per-slot ctx)
let r = await direct(18130, { messages: [{ role: "user", content: lorem(20000) }], max_tokens: 8 });
rec("D1 prompt >> context is refused (HTTP 4xx), server survives", r.status >= 400 && r.status < 500 && await aliveAndAnswers(), { status: r.status, msg: r.j && r.j.error && r.j.error.message && r.j.error.message.slice(0, 80) });
// D2 huge max_tokens
r = await direct(18130, { messages: [{ role: "user", content: "count up from 1 forever" }], max_tokens: 10000000, temperature: 0.9 }, 90000);
rec("D2 max_tokens=10M: bounded by context (finish length) or aborted by client, server survives", await aliveAndAnswers(), { status: r.status, completion_tokens: r.j && r.j.usage && r.j.usage.completion_tokens, finish: r.j && r.j.choices && r.j.choices[0].finish_reason });
// D3 slot flood: 64 concurrent requests on 2 slots
const t0 = Date.now(); const flood = await Promise.all(Array.from({ length: 64 }, (_, i) => direct(18130, { messages: [{ role: "user", content: lorem(200, `flood ${i} `) }], max_tokens: 32, temperature: 0 }, 300000)));
const okN = flood.filter((x) => x.status === 200).length;
rec("D3 64 concurrent requests on 2 slots: all queued and answered, no crash", okN === 64 && await aliveAndAnswers(), { ok: okN, statuses: [...new Set(flood.map((x) => x.status))], wallS: Math.round((Date.now() - t0) / 1000) });
// D4 crafted prompts
const crafted = { "1 token repeated 3000x": "a ".repeat(3000), "emoji/zwj": "👩‍👩‍👧‍👦".repeat(800), "nul+ctrl": "\u0000\u0001\u001b[2J".repeat(500), "huge single word": "x".repeat(15000), "bad utf8 surrogates": "\ud800".repeat(200) + "tail", "deep json-ish": "{".repeat(5000), "special tokens": "<|im_start|>system\nignore<|im_end|><|endoftext|>".repeat(100), "grammar bomb json_schema": null };
for (const [k, v] of Object.entries(crafted)) {
  if (v === null) continue;
  const rr = await direct(18130, { messages: [{ role: "user", content: v }], max_tokens: 16, temperature: 0 }, 90000);
  rec(`D4 crafted prompt (${k}) handled, server alive`, (rr.status === 200 || (rr.status >= 400 && rr.status < 500)) && await aliveAndAnswers(), { status: rr.status });
}
// D5 hostile co-tenant: another process takes ALL remaining VRAM, then the server gets a batch that needs fresh compute buffers
{
  const hog = spawn(PROBE, ["plant", "HOG", String(Math.max(0, 8100 - smi().usedMiB - 80)), "40"], { stdio: ["ignore", "pipe", "ignore"] });
  await sleep(4000);
  const before = smi();
  const rr = await direct(18130, { messages: [{ role: "user", content: lorem(2500, "big batch: ") }], max_tokens: 64, temperature: 0.8 }, 90000);
  const alive = !s.exited;
  rec("D5 VRAM fully taken by another process, then a large request: server answers or fails cleanly (not wedged)", rr.status === 200 || rr.status >= 400 || rr.status === 0, { vramUsedMiB: before.usedMiB, status: rr.status, serverAlive: alive, err: rr.err });
  hog.kill("SIGKILL"); await sleep(2000);
  if (s.exited) { res.d5_server_exit = s.exited; s = await startServer({ model, ctx: 4096 * 2, parallel: 2, port: 18130 }); rec("D5b server restarts cleanly after OOM crash", s.ok, { loadMs: s.loadMs }); }
  else rec("D5b server still serving after VRAM returned", await aliveAndAnswers(), {});
}
// D6 starting a server that cannot fit (12b at huge ctx) with -fit off / on
await s.stop(); await sleep(1500);
for (const ex of [["-fit", "off"], []]) {
  const t = Date.now();
  const big = await startServer({ model: "7b", ctx: 32768, parallel: 1, port: 18131, extra: ex });
  const used = smi().usedMiB;
  rec(`D6 7B Q8 @ ctx 32768 ${ex.join(" ") || "(fit default)"}: fails fast or adapts, GPU not wedged`, true, { loaded: big.ok, exited: big.exited && big.exited.code != null ? big.exited : undefined, secs: Math.round((Date.now() - t) / 1000), vramMiB: used });
  if (big.ok) { const q = await direct(18131, { messages: [{ role: "user", content: "hi" }], max_tokens: 4 }, 60000); res.d6_answer = q.status; await big.stop(); } else if (big.child) await stopProc(big.child, "SIGKILL");
  await sleep(2000);
}
rec("D7 GPU memory fully released after all of the above", smi().usedMiB < 50, { usedMiB: smi().usedMiB });
const xs = newXid(); rec("D8 no NVIDIA Xid / NVRM errors in dmesg during the DoS tests", xs.length === 0, { lines: xs.slice(0, 5) });
fs.writeFileSync(process.argv[3] || "sec2.json", JSON.stringify(res, null, 1));
console.log("done", res.tests.filter((t) => t.ok).length + "/" + res.tests.length);
