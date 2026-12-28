#!/usr/bin/env node
// Launch-readiness load driver: B buyer agents (own wallet + libp2p node each) against a harness network (node.mjs).
//   node load.mjs DIR sweep  [--levels 1,2,4,8,16] [--jobs 24] [--tools llm_chat,run_cpu_task] [--paths direct,relay] [--out f.json]
//   node load.mjs DIR soak   --minutes 90 [--buyers 4] [--out soak.json]       continuous jobs, alternating tool / path
//   node load.mjs DIR one    [--tool llm_chat]                                 single job (smoke / chaos)
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { createCodNode } from "../../src/p2p.js";
import { contracts, usd } from "../../src/chain.js";
import { AgentWallet } from "../../src/wallet.js";
import { Buyer } from "../../src/buyer.js";
import { chainFrom, fund, readJson, metricsRow } from "./node.mjs";

const [DIR, mode, ...rest] = process.argv.slice(2);
const flag = (n, d) => { const i = rest.indexOf(n); return i < 0 ? d : rest[i + 1]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logf = path.join(DIR, `load-${mode}.log`);
const log = (...a) => fs.appendFileSync(logf, `${new Date().toISOString()} ${a.join(" ")}\n`);
process.on("unhandledRejection", (e) => log("unhandled", e && (e.stack || e)));
const { chain, cfg } = await chainFrom(DIR);
const boot = readJson(path.join(DIR, "starter.json")).boot;
const providers = () => fs.readdirSync(DIR).filter((f) => /^provider-.*\.json$/.test(f)).map((f) => readJson(path.join(DIR, f)));
const ARGS = {
  llm_chat: (i) => ({ messages: [{ role: "user", content: `launch perf ${i}: say ok` }], max_tokens: 32 }),
  run_cpu_task: (i) => ({ task: "sha256", input: `launch perf ${i}` }),
};
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

async function mkBuyer(i) {
  const home = path.join(DIR, `buyer${i}`);
  const p2p = await createCodNode({ home: path.join(home, "p2p"), listen: [`/ip4/${process.env.LAUNCH_HOST || "127.0.0.1"}/tcp/0`], mdns: false, lan: true, bootstrap: boot });
  const wallet = new AgentWallet({ home: path.join(home, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  if (!fs.existsSync(path.join(home, "wallet", "wallet.json"))) await wallet.create({ ownerPassphrase: "launch-buyer-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 1000, maxJobUsd: 1, allowanceCapUsd: 100 } });
  const signer = await wallet.signer(chain);
  if (usd(await contracts(cfg, chain).usdc.balanceOf(signer.address)) < 20) await fund(chain, cfg, signer, 50);
  const buyer = new Buyer({ p2p, wallet, chain, cfg, log: (m) => log(`[b${i}]`, m) });
  await buyer.start();
  return { i, p2p, buyer, wallet, address: signer.address };
}
async function ready(buyers) {
  const want = providers().map((p) => p.peerId);
  const end = Date.now() + 60000;
  while (Date.now() < end && !buyers.every((b) => want.every((id) => b.buyer.offers.has(id)))) await sleep(250);
  return buyers.map((b) => b.buyer.offers.size);
}
async function runOne(b, tool, pathSel, i) {
  if (pathSel !== "relay" && pathSel !== "direct" && pathSel !== "any") throw new Error("unknown path selector: " + pathSel);
  const set = new Set(providers().filter((p) => (pathSel === "relay" ? p.relay : pathSel === "direct" ? !p.relay : true)).map((p) => p.peerId));
  const t0 = Date.now();
  try {
    const r = await b.buyer.runJob(tool, ARGS[tool](i), { disputable: false, pick: (left) => left.find((x) => set.has(x.peerId)) || null });
    return { ms: Date.now() - t0, status: r.status, ok: r.status === "Paid", reason: r.status === "Paid" ? undefined : r.reason, jobId: r.jobId, provider: r.provider && r.provider.peerId };
  } catch (e) {
    return { ms: Date.now() - t0, status: "error", ok: false, reason: String(e.message || e).slice(0, 200) };
  }
}
const summarize = (rows, wallMs) => {
  const okMs = rows.filter((r) => r.ok).map((r) => r.ms);
  const fails = rows.filter((r) => !r.ok);
  return { jobs: rows.length, paid: okMs.length, failed: fails.length, p50: pct(okMs, 50), p95: pct(okMs, 95), p99: pct(okMs, 99), max: okMs.length ? Math.max(...okMs) : null, jpm: +(okMs.length / (wallMs / 60000)).toFixed(1), failReasons: [...new Set(fails.map((f) => `${f.status}: ${f.reason}`))].slice(0, 5) };
};

const parseLevels = (raw) => {
  const levels = String(raw).split(",").map((x) => Number(x));
  if (!levels.length || levels.some((n) => !Number.isInteger(n) || n <= 0)) throw new Error("invalid --levels: expected positive integers, got " + raw);
  return levels;
};
const nBuyers = mode === "sweep" ? Math.max(...parseLevels(flag("--levels", "1,2,4,8,16"))) : Number(flag("--buyers", 1));
const buyers = [];
for (let i = 0; i < nBuyers; i += 4) { // 4 at a time, 1 s apart: libp2p admits 5 new connections / s / host
  buyers.push(...(await Promise.all(Array.from({ length: Math.min(4, nBuyers - i) }, (_, k) => new Promise((r) => setTimeout(r, k * 250)).then(() => mkBuyer(i + k))))));
  await sleep(1000);
}
log("buyers ready, offers seen:", (await ready(buyers)).join(","));
const out = flag("--out", path.join(DIR, `${mode}-${Date.now()}.json`));
const result = { mode, providers: providers().map(({ name, relay, startMs }) => ({ name, relay, startMs })), startedAt: new Date().toISOString(), runs: [] };
let seq = 0;
if (mode === "sweep") {
  const jobsPer = Number(flag("--jobs", 24));
  for (const tool of String(flag("--tools", "llm_chat,run_cpu_task")).split(","))
    for (const pathSel of String(flag("--paths", "direct,relay")).split(","))
      for (const c of parseLevels(flag("--levels", "1,2,4,8,16"))) {
        const total = Math.max(jobsPer, c * 3);
        const rows = [];
        let next = 0;
        const t0 = Date.now();
        await Promise.all(buyers.slice(0, c).map(async (b) => { while (next < total) { next++; rows.push(await runOne(b, tool, pathSel, seq++)); } }));
        const s = { tool, path: pathSel, concurrency: c, ...summarize(rows, Date.now() - t0) };
        result.runs.push(s);
        log("RUN", JSON.stringify(s));
        console.log(JSON.stringify(s));
        fs.writeFileSync(out, JSON.stringify(result, null, 1));
        await sleep(1500);
      }
} else if (mode === "soak") {
  const until = Date.now() + Number(flag("--minutes", 90)) * 60000;
  const csv = path.join(DIR, "soak-jobs.csv");
  if (!fs.existsSync(csv)) fs.writeFileSync(csv, "ts,buyer,tool,path,ms,status,reason\n");
  const mt = setInterval(() => fs.appendFileSync(path.join(DIR, "metrics.csv"), buyers.map((b) => metricsRow(`buyer-proc`, b.p2p)).join("\n") + "\n"), 10000);
  await Promise.all(buyers.map(async (b) => {
    while (Date.now() < until) {
      const tool = seq % 2 ? "run_cpu_task" : "llm_chat", pathSel = seq % 3 === 0 ? "relay" : "direct";
      const r = await runOne(b, tool, pathSel, seq++);
      fs.appendFileSync(csv, `${new Date().toISOString()},${b.i},${tool},${pathSel},${r.ms},${r.status},"${String(r.reason || "").replace(/"/g, "'").slice(0, 120)}"\n`);
      if (!r.ok) await sleep(1000);
    }
  }));
  clearInterval(mt);
} else if (mode === "one") {
  const r = await runOne(buyers[0], flag("--tool", "llm_chat"), flag("--path", "any"), 0);
  console.log(JSON.stringify(r));
  result.runs.push(r);
}
result.endedAt = new Date().toISOString();
fs.writeFileSync(out, JSON.stringify(result, null, 1));
for (const b of buyers) { await b.buyer.stop?.().catch(() => {}); await b.p2p.stop().catch(() => {}); }
process.exit(0);
