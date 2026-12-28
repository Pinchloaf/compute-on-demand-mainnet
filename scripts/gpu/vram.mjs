// VRAM ceiling: model x ctx (x parallel) x ngl via the hardened launcher. node vram.mjs OUT.json
import fs from "node:fs";
import { startServer, chat, smi, lorem, sleep, M } from "./lib.mjs";
const out = process.argv[2] || "vram.json";
const rows = [];
const plan = [
  ["1.5b", [2048, 8192, 32768], [99]],
  ["4b", [2048, 4096, 8192, 16384, 32768], [99]],
  ["7b", [1024, 2048, 4096, 8192], [99]],
  ["12b", [1024, 2048, 4096, 8192, 16384], [99]],
];
for (const [model, ctxs, ngls] of plan) for (const ngl of ngls) for (const ctx of ctxs) {
  const base = smi().usedMiB;
  const extra = process.env.NOFIT ? ["-fit", "off"] : [];
  const s = await startServer({ model, ctx, ngl, port: 18090, extra });
  const row = { model, ctx, ngl, fit: process.env.NOFIT ? "off" : "default", loaded: s.ok, loadMs: s.loadMs };
  try {
    if (!s.ok) { row.exited = s.exited; row.vramAfterFail = smi().usedMiB; }
    else {
      row.vramMiB = smi().usedMiB - base;
      // prompt that nearly fills the context
      const want = Math.max(64, Math.floor(ctx * 0.8 / 1.3));
      const r = await chat(18090, { messages: [{ role: "user", content: lorem(want, "Summarize the following in one word: ") }], max_tokens: 16, temperature: 0 }, { timeoutMs: 600000 }).catch((e) => ({ err: String(e) }));
      row.fillStatus = r.status; row.fillMs = r.ms && Math.round(r.ms); row.promptTokens = r.j && r.j.usage && r.j.usage.prompt_tokens; row.err = r.err || (r.status !== 200 ? JSON.stringify(r.j).slice(0, 200) : undefined);
      row.vramAfterReqMiB = smi().usedMiB - base; row.alive = !s.exited;
    }
  } finally {
    if (s.stop) await s.stop();
    if (s.ok) await sleep(1500);
  }
  row.vramAfterStopMiB = smi().usedMiB - base;
  rows.push(row); console.log(JSON.stringify(row)); fs.writeFileSync(out, JSON.stringify(rows, null, 1));
}
