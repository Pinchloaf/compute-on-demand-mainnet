#!/usr/bin/env node
// Market-scale sim: COUNT providers (mock LLM + CPU) in ONE process, registered on the harness chain (node.mjs chain).
//   node scale-providers.mjs DIR START COUNT [--offer-sec 10]
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createCodNode } from "../../src/p2p.js";
import { AgentWallet } from "../../src/wallet.js";
import { ProviderNode } from "../../src/provider.js";
import { C, OPS, ROOT } from "../../src/shared.js";
import { chainFrom, fund, readJson, metricsRow } from "./node.mjs";
const require = createRequire(import.meta.url);
const { fakeLmStudio } = require(path.join(ROOT, "mock/backends.cjs"));
const [DIR, START, COUNT, ...rest] = process.argv.slice(2);
const offerSec = Number(rest[rest.indexOf("--offer-sec") + 1]) || 10;
const log = (...a) => fs.appendFileSync(path.join(DIR, `scale-prov-${START}.log`), `${new Date().toISOString()} ${a.join(" ")}\n`);
process.on("unhandledRejection", (e) => log("unhandled", e && (e.stack || e)));
const { chain, cfg } = await chainFrom(DIR);
const boot = readJson(path.join(DIR, "starter.json")).boot;
const lm = fakeLmStudio();
await new Promise((r) => lm.listen(0, "127.0.0.1", r));
const nodes = [];
const t0 = Date.now();
for (let i = Number(START); i < Number(START) + Number(COUNT); i++) {
  const name = `s${i}`, home = path.join(DIR, name);
  const env = { ...process.env, COD_WORKER_HOME: path.join(home, "worker"), COD_FAKE_IDLE_SECONDS: "3600" };
  C.write("config.json", { ...C.defaultConfig(), name, nvidiaSmi: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { url: `http://127.0.0.1:${lm.address().port}` }, whisper: { enabled: false } } }, env);
  OPS.approve(env, { ownerName: "Launch", passphrase: "launch-owner-pass", limits: { allowedJobTypes: ["llm_chat", "run_cpu_task"], maxConcurrentJobs: 4, maxJobsPerDay: 100000 } });
  const wallet = new AgentWallet({ home: path.join(home, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  await wallet.create({ ownerSecretHash: C.read("consent.json", null, env).ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400" });
  await fund(chain, cfg, await wallet.signer(chain), 2);
  await new Promise((r) => setTimeout(r, 220)); // < 5 new connections / s / host at the starter
  const p2p = await createCodNode({ home: path.join(home, "p2p"), listen: [`/ip4/${process.env.LAUNCH_HOST || "127.0.0.1"}/tcp/0`], mdns: false, lan: true, bootstrap: boot });
  const prov = new ProviderNode({ p2p, wallet, chain, cfg, workerEnv: env, name, log: () => {}, offerEverySec: offerSec, askRatios: { llm_chat: 0.9 + Math.random() * 0.2 } });
  await prov.start({ stakeUsd: 1, ownerPassphrase: "launch-owner-pass" });
  nodes.push({ p2p, prov });
}
fs.writeFileSync(path.join(DIR, `scale-prov-${START}.json`), JSON.stringify({ pid: process.pid, count: nodes.length, startMs: Date.now() - t0, peers: nodes.map((n) => n.p2p.peerId) }));
log("up", nodes.length, Date.now() - t0, "ms");
const f = path.join(DIR, "metrics.csv");
setInterval(() => fs.appendFileSync(f, metricsRow(`scaleprov-${START}x${nodes.length}`, nodes[0].p2p) + "\n"), 10000).unref();
// aggregated provider stats (where do bids go: seen / rate-limited / price / deposit / busy / accepted)
setInterval(() => { const agg = {}; for (const n of nodes) for (const [k, v] of Object.entries(n.prov.stats || {})) if (typeof v === "number") agg[k] = (agg[k] || 0) + v; agg.conns = nodes.reduce((a, n) => a + n.p2p.node.getConnections().length, 0); fs.writeFileSync(path.join(DIR, `scale-prov-${START}.stats.json`), JSON.stringify({ at: Date.now(), ...agg })); }, 5000).unref();
process.on("SIGTERM", async () => { for (const n of nodes) { await n.prov.stop().catch(() => {}); await n.p2p.stop().catch(() => {}); } process.exit(0); });
await new Promise(() => {});
