// Shared pieces for the agent-chain and swarm harnesses: in-process "agent" nodes. Each agent is a provider AND a buyer on
// one libp2p node and one wallet (like `cod-node mcp --worker`), and its "model" is a local HTTP server that looks like LM
// Studio: a leaf answers with mock text; an agent hop calls its own buyer.runJob() for the next hop (= an LLM agent using the
// run_job tool) and returns the inner result.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { createCodNode, TOPICS } from "../../src/p2p.js";
import { AgentWallet } from "../../src/wallet.js";
import { ProviderNode } from "../../src/provider.js";
import { Buyer } from "../../src/buyer.js";
import { C, OPS, ROOT } from "../../src/shared.js";
import { contracts, JOB_STATUS } from "../../src/chain.js";
import { chainFrom, fund, readJson } from "./node.mjs";
const require = createRequire(import.meta.url);
const { fakeLmStudio } = require(path.join(ROOT, "mock/backends.cjs"));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };

export async function network(DIR) {
  const { chain, cfg } = await chainFrom(DIR);
  const boot = readJson(path.join(DIR, "starter.json")).boot;
  const leaf = fakeLmStudio();
  await new Promise((r) => leaf.listen(0, "127.0.0.1", r));
  const leafUrl = `http://127.0.0.1:${leaf.address().port}`;
  const c = contracts(cfg, chain);
  return { chain, cfg, boot, leaf, leafUrl, c, usdcOf: async (a) => Number(ethers.formatUnits(await c.usdc.balanceOf(a), 6)), statusOf: async (id) => JOB_STATUS[Number((await c.escrow.jobs(id)).status)] };
}

/** One agent. behave(prompt, agent) -> null (answer as a plain model) | { text } | { fail: true } | { delayMs }. */
export async function makeAgent(net, DIR, name, { usd = 2, stake = 1, behave = () => null, log = () => {} } = {}) {
  const home = path.join(DIR, name);
  const env = { ...process.env, COD_WORKER_HOME: path.join(home, "worker"), COD_FAKE_IDLE_SECONDS: "3600" };
  const seen = []; // every prompt this agent's "model" received (privacy check)
  const agent = { name, seen, env };
  const server = http.createServer(async (req, res) => {
    let buf = ""; for await (const ch of req) buf += ch;
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const j = JSON.parse(buf);
      const prompt = String(([...j.messages].reverse().find((m) => m.role === "user") || {}).content || "");
      seen.push(prompt);
      (agent.bodies ||= []).push(Object.keys(j).sort().join(","));
      let b = null;
      try { b = await behave(prompt, agent); } catch (e) { b = { text: `agent error: ${e.message}`, error: true }; }
      if (b && b.fail) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"id":"x","choi'); return res.destroy(); }
      if (b && b.delayMs) await sleep(b.delayMs);
      if (b && b.text != null) { res.writeHead(b.error ? 502 : 200, { "content-type": "application/json" }); return res.end(JSON.stringify(b.error ? { error: { message: b.text } } : { id: "agent", object: "chat.completion", model: j.model, choices: [{ index: 0, message: { role: "assistant", content: b.text }, finish_reason: "stop" }], usage: { prompt_tokens: 40 + Math.ceil(prompt.length / 2), completion_tokens: 16, total_tokens: 56 + Math.ceil(prompt.length / 2) } })); }
    }
    // plain model: proxy to the shared mock LM Studio
    const r = await fetch(net.leafUrl + req.url, { method: req.method, headers: { "content-type": "application/json" }, body: req.method === "POST" ? buf : undefined });
    res.writeHead(r.status, { "content-type": "application/json" }); res.end(await r.text());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  C.write("config.json", { ...C.defaultConfig(), name, nvidiaSmi: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { url: `http://127.0.0.1:${server.address().port}` }, whisper: { enabled: false } } }, env);
  OPS.approve(env, { ownerName: "Launch", passphrase: "launch-owner-pass", limits: { allowedJobTypes: ["llm_chat", "run_cpu_task"], maxConcurrentJobs: 8, maxJobsPerDay: 100000 } });
  const wallet = new AgentWallet({ home: path.join(home, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  await wallet.create({ ownerSecretHash: C.read("consent.json", null, env).ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: Number(process.env.AGENT_DAILY_CAP || 100), maxJobUsd: Number(process.env.AGENT_MAX_JOB || 1), allowanceCapUsd: 50 } });
  await fund(net.chain, net.cfg, await wallet.signer(net.chain), usd);
  await sleep(220); // < 5 new connections / s / host at the starter
  const p2p = await createCodNode({ home: path.join(home, "p2p"), listen: [`/ip4/${process.env.LAUNCH_HOST || "127.0.0.1"}/tcp/0`], mdns: false, lan: true, bootstrap: net.boot });
  const prov = new ProviderNode({ p2p, wallet, chain: net.chain, cfg: net.cfg, workerEnv: env, name, log, offerEverySec: 10, askRatios: { llm_chat: 0.95 + Math.random() * 0.1 } });
  await prov.start({ stakeUsd: stake, ownerPassphrase: "launch-owner-pass" });
  const buyer = new Buyer({ p2p, wallet, chain: net.chain, cfg: net.cfg, log });
  await buyer.start();
  buyer.chainCtx = () => prov.servingCtx(); prov.ownChain = (r) => buyer.inChain(r); // as context.js does in `cod-node mcp --worker` (X-4)
  Object.assign(agent, { p2p, prov, buyer, wallet, address: (await wallet.signer(net.chain)).address, server, peerId: p2p.peerId });
  return agent;
}

export async function stopAll(agents) { for (const a of agents) { await a.prov?.stop().catch(() => {}); a.server?.close(); await a.p2p?.stop().catch(() => {}); } }

/** passive listener on every gossip topic: returns () => all raw messages seen (privacy check) */
export async function listener(net) {
  const L = await createCodNode({ listen: [`/ip4/${process.env.LAUNCH_HOST || "127.0.0.1"}/tcp/0`], mdns: false, lan: true, bootstrap: net.boot });
  const all = [];
  for (const t of Object.values(TOPICS)) L.subscribe(t, (m) => all.push(JSON.stringify(m)));
  return { all, stop: () => L.stop() };
}
