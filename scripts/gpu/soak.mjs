// Sustained load with nvidia-smi logging every 5 s. node soak.mjs MODEL MINUTES OUTPREFIX
import fs from "node:fs";
import { startServer, chat, smi, lorem, pct, sleep } from "./lib.mjs";
const model = process.argv[2] || "4b", minutes = Number(process.argv[3] || 20), pre = process.argv[4] || "soak";
if (!Number.isFinite(minutes) || minutes <= 0) { console.error("invalid duration: expected a positive number of minutes"); process.exit(1); }
const slots = 2;
const s = await startServer({ model, ctx: 4096 * slots, parallel: slots, ngl: 99, port: 18092 });
if (!s.ok) { console.log("load fail", s.exited); process.exit(1); }
try {
  const csv = fs.createWriteStream(`${pre}-smi.csv`); csv.write("t,usedMiB,util,tempC,powerW,smMHz,memMHz,throttle,fan\n");
  const t0 = Date.now(); let stop = false;
  const mon = setInterval(() => { try { const m = smi(); csv.write([Math.round((Date.now() - t0) / 1000), m.usedMiB, m.util, m.tempC, m.powerW, m.smMHz, m.memMHz, m.throttle, m.fan].join(",") + "\n"); } catch (e) { csv.write([Math.round((Date.now() - t0) / 1000), "", "", "", "", "", "", "", ""].join(",") + "\n"); console.error("sensor poll failed:", e); } }, 5000);
  const lat = [], tps = []; let ok = 0, fail = 0; const per = [];
  const roundOrNull = (v) => (v == null ? null : Math.round(v));
  const worker = async () => { while (!stop) { const t = performance.now(); try { const r = await chat(18092, { messages: [{ role: "user", content: lorem(500, "Write a long story using these words: ") }], max_tokens: 400, temperature: 0.8 }, { stream: true, timeoutMs: 300000 }); if (r.status === 200 && r.chunks > 0) { ok++; lat.push(r.ms); const nTok = r.usage?.completion_tokens ?? r.chunks; tps.push(nTok / (r.ms / 1000)); per.push({ t: Math.round((Date.now() - t0) / 1000), tps: +(nTok / (r.ms / 1000)).toFixed(1) }); } else fail++; } catch { fail++; } } };
  const ws = [worker(), worker()];
  await sleep(minutes * 60000); stop = true; await Promise.all(ws); clearInterval(mon); csv.end();
  const q = (a, k) => a.slice(0, Math.floor(a.length / 5)).concat([]);
  const third = Math.floor(per.length / 3);
  const avg = (a) => a.length ? +(a.reduce((x, y) => x + y.tps, 0) / a.length).toFixed(1) : null;
  const res = { model, minutes, ok, fail, latP50: roundOrNull(pct(lat, 50)), latP95: roundOrNull(pct(lat, 95)), perStreamTokPerS_first3rd: third ? avg(per.slice(0, third)) : null, last3rd: third ? avg(per.slice(-third)) : null, alive: !s.exited };
  fs.writeFileSync(`${pre}-summary.json`, JSON.stringify(res, null, 1)); console.log(JSON.stringify(res));
} finally {
  await s.stop();
}
