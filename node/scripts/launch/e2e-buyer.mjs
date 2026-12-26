// e2e buyer against the GPU provider harness (local anvil 31337, throwaway wallets).
//   node e2e-buyer.mjs DIR MODE [opts]   (run from ~/cod-gpu/cod/node/scripts/launch so imports resolve: copied there)
//   MODE jobs   --n 20 --conc 2 --max-tokens 64 [--canary X]     paid llm_chat jobs, sealed (default), canary in prompt
//   MODE big    --max-tokens 4096                                  one long job (GPU-3 time limit)
//   MODE discover                                                 what a buyer sees about the provider(s) (gpus, models, tps)
//   MODE crash  --kill-after-ms 3000 --sig KILL|STOP --pidfile F   job while the llama-server gets killed / frozen
import fs from "node:fs";
import path from "node:path";
import { createCodNode } from "../../src/p2p.js";
import { contracts, usd } from "../../src/chain.js";
import { AgentWallet } from "../../src/wallet.js";
import { Buyer } from "../../src/buyer.js";
import { chainFrom, fund, readJson } from "./node.mjs";
const [DIR, mode, ...rest] = process.argv.slice(2);
const flag = (n, d) => { const i = rest.indexOf(n); return i < 0 ? d : rest[i + 1]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logf = path.join(DIR, `e2e-buyer-${mode}.log`);
const log = (...a) => fs.appendFileSync(logf, `${new Date().toISOString()} ${a.join(" ")}\n`);
const { chain, cfg } = await chainFrom(DIR);
const boot = readJson(path.join(DIR, "starter.json")).boot;
const home = path.join(DIR, `ebuyer-${mode}-${process.pid}`);
const p2p = await createCodNode({ home: path.join(home, "p2p"), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: boot });
const wallet = new AgentWallet({ home: path.join(home, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
await wallet.create({ ownerPassphrase: "e2e-buyer-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 1000, maxJobUsd: 1, allowanceCapUsd: 100 } }).catch((e) => log("create", e.message));
const signer = await wallet.signer(chain);
await fund(chain, cfg, signer, 50);
const buyer = new Buyer({ p2p, wallet, chain, cfg, log: (m) => log("[b]", m) });
await buyer.start();
const want = fs.readdirSync(DIR).filter((f) => /^provider-.*\.json$/.test(f)).length;
for (let i = 0; i < 240 && buyer.offers.size < want; i++) await sleep(250);
const esc = contracts(cfg, chain).escrow;
const usdc = contracts(cfg, chain).usdc;
const bal0 = usd(await usdc.balanceOf(signer.address));
const out = { mode, offers: buyer.offers.size, runs: [] };
const one = async (i, maxTokens, content) => {
  const t0 = Date.now();
  try {
    const r = await buyer.runJob("llm_chat", { messages: [{ role: "user", content }], max_tokens: maxTokens, temperature: 0.7 }, { disputable: false });
    const res = r.result || {};
    let st = null; try { st = Number((await esc.jobs(r.jobId)).status); } catch {}
    return { i, ms: Date.now() - t0, status: r.status, reason: r.reason, jobId: r.jobId && String(r.jobId), chainStatus: st, textLen: (res.text || "").length, completion: res.usage && res.usage.completion_tokens, capped: res.max_tokens_capped, finish: res.finish_reason, encrypted: !!(r.encrypted || r.sealed || (r.result && r.result.sealed === undefined)) };
  } catch (e) { return { i, ms: Date.now() - t0, status: "error", reason: String(e.message || e).slice(0, 240) }; }
};
if (mode === "discover") {
  const offers = [...buyer.offers.values()].map((o) => ({ name: o.name, gpus: o.gpus, models: o.models && o.models.llm, tools: o.tools }));
  out.offers = offers;
  try { out.discover = (await buyer.discover("/cod/tool/llm_chat")).map((d) => ({ name: d.name, gpus: d.gpus, models: d.models && d.models.llm, gpuClaim: d.gpuClaim, score: d.score, completed: d.completed, failed: d.failed })); } catch (e) { out.discoverErr = e.message; }
  try { out.gpuKeys = {}; for (const k of ["/cod/gpu/8gb", "/cod/gpu/80gb", "/cod/gpu"]) out.gpuKeys[k] = (await p2p.findProviders(k, { timeoutMs: 4000 })).length; } catch (e) { out.gpuKeysErr = e.message; }
}
if (mode === "jobs") {
  const n = Number(flag("--n", 10)), conc = Number(flag("--conc", 1)), mt = Number(flag("--max-tokens", 64)), canary = flag("--canary", "CANARY-E2E");
  let next = 0; const t0 = Date.now();
  await Promise.all(Array.from({ length: conc }, async () => { while (next < n) { const i = next++; out.runs.push(await one(i, mt, `Job ${i}. Private note ${canary}-${i}. Reply with one short sentence about GPUs.`)); log("run", JSON.stringify(out.runs.at(-1))); } }));
  out.wallMs = Date.now() - t0;
}
if (mode === "big") out.runs.push(await one(0, Number(flag("--max-tokens", 4096)), "Write an extremely long, detailed story about a lighthouse keeper. Never stop; keep going with new chapters."));
if (mode === "crash") {
  const pidf = flag("--pidfile"), after = Number(flag("--kill-after-ms", 3000)), sig = flag("--sig", "KILL");
  const p = one(0, 1500, "Write a long essay about the history of the transistor. CANARY-CRASH-" + Date.now());
  await sleep(after);
  const pid = Number(fs.readFileSync(pidf, "utf8").trim());
  process.kill(pid, "SIG" + sig); log("sent SIG" + sig, pid);
  out.killedPid = pid; out.sig = sig;
  if (sig === "STOP") { setTimeout(() => { try { process.kill(pid, "SIGCONT"); } catch {} }, Number(flag("--resume-after-ms", 200000))).unref(); }
  out.runs.push(await p);
}
out.balanceDeltaUsd = +(usd(await usdc.balanceOf(signer.address)) - bal0).toFixed(6);
out.escrowsLocked = [];
for (const r of out.runs) if (r.jobId) try { const j = await esc.jobs(r.jobId); out.escrowsLocked.push({ jobId: r.jobId, status: Number(j.status) }); } catch {}
fs.writeFileSync(path.join(DIR, `e2e-${mode}-${Date.now()}.json`), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
await buyer.stop?.().catch?.(() => {}); await p2p.stop().catch(() => {}); process.exit(0);
