// Concurrency: parallel slots x concurrent clients, throughput + latency. node conc.mjs MODEL OUT.json
import fs from "node:fs";
import { startServer, chat, smi, lorem, pct, sleep } from "./lib.mjs";
const model = process.argv[2] || "4b", out = process.argv[3] || "conc.json";
const rows = [];
const roundOrNull = (v) => (v == null ? null : Math.round(v));
const save = () => fs.writeFileSync(out, JSON.stringify(rows, null, 1));
for (const slots of [1, 2, 4, 8]) {
  const ctxPer = 2048;
  const s = await startServer({ model, ctx: ctxPer * slots, parallel: slots, ngl: 99, port: 18091 });
  if (!s.ok) { rows.push({ model, slots, loaded: false, exited: s.exited }); console.log("load fail", slots); save(); continue; }
  try {
    await chat(18091, { messages: [{ role: "user", content: "hi" }], max_tokens: 4 }); // warm
    for (const clients of [1, 2, 4, 8, 16]) {
      const N = Math.max(clients * 2, 8);
      const lat = [], ttft = [], toks = []; let ok = 0, fail = 0, next = 0;
      const t0 = performance.now();
      await Promise.all(Array.from({ length: clients }, async () => { while (next < N) { const i = next++; try { const r = await chat(18091, { messages: [{ role: "user", content: lorem(300, `Req ${i}: continue this list of words: `) }], max_tokens: 64, temperature: 0.7 }, { stream: true, timeoutMs: 300000 }); if (r.status === 200 && r.chunks > 0) { ok++; lat.push(r.ms); ttft.push(r.ttftMs); const nTok = r.usage && r.usage.completion_tokens != null ? r.usage.completion_tokens : r.chunks; toks.push(nTok); } else fail++; } catch { fail++; } } }));
      const dur = (performance.now() - t0) / 1000;
      const row = { model, slots, clients, jobs: N, ok, fail, wallS: +dur.toFixed(1), jobsPerMin: +(ok / dur * 60).toFixed(1), genTokPerS: +(toks.reduce((a, b) => a + b, 0) / dur).toFixed(1), latP50: roundOrNull(pct(lat, 50)), latP95: roundOrNull(pct(lat, 95)), ttftP50: roundOrNull(pct(ttft, 50)), ttftP95: roundOrNull(pct(ttft, 95)), vramMiB: smi().usedMiB };
      rows.push(row); console.log(JSON.stringify(row)); save();
    }
  } finally {
    await s.stop(); await sleep(1500);
  }
}
