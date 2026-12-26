#!/usr/bin/env node
// Launch fuzzer: structure-aware mutation of real protocol messages fed straight into every network-facing handler
// (provider /cod/job /cod/host /cod/verify, buyer /cod/market accepts, gas relayer /cod/relay, every gossip topic handler of
// provider + buyer, validateGossip, MarketBook.ingest), plus MCP tools/call over stdio.
// Checks: no uncaught exception / unhandled rejection, no handler hang (> 15 s), no prototype pollution, bounded memory,
// and the network still runs a normal paid job afterwards.
//   node fuzz.mjs DIR [--minutes 10] [--seed 1]
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createCodNode, validateGossip, TOPICS, PROTO } from "../../src/p2p.js";
import { contracts, usd } from "../../src/chain.js";
import { AgentWallet } from "../../src/wallet.js";
import { Buyer } from "../../src/buyer.js";
import { ProviderNode } from "../../src/provider.js";
import { Relayer } from "../../src/gas.js";
import { createRequire } from "node:module";
import { C, OPS, ROOT } from "../../src/shared.js";
import { chainFrom, fund, readJson } from "./node.mjs";

const { fakeLmStudio } = createRequire(import.meta.url)(path.join(ROOT, "mock/backends.cjs"));
const H = path.dirname(fileURLToPath(import.meta.url));
const [DIR, ...rest] = process.argv.slice(2);
const flag = (n, d) => { const i = rest.indexOf(n); return i < 0 ? d : rest[i + 1]; };
const MINUTES = Number(flag("--minutes", 10));
let seed = Number(flag("--seed", 1)) >>> 0 || 1;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const ri = (n) => Math.floor(rnd() * n);
const pick = (a) => a[ri(a.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(DIR, { recursive: true });
const logf = path.join(DIR, "fuzz.log");
const log = (...a) => { const l = `${new Date().toISOString()} ${a.join(" ")}`; fs.appendFileSync(logf, l + "\n"); console.log(l); };
const stats = { calls: 0, ok: 0, threw: 0, hung: 0, uncaught: 0, unhandled: 0, byTarget: {}, errors: {}, crashes: [] };
process.on("uncaughtException", (e) => { stats.uncaught++; stats.crashes.push({ kind: "uncaught", msg: String(e.stack || e).slice(0, 400), last: lastInput }); log("UNCAUGHT", e.stack || e); });
process.on("unhandledRejection", (e) => { stats.unhandled++; stats.crashes.push({ kind: "unhandledRejection", msg: String((e && e.stack) || e).slice(0, 400), last: lastInput }); log("UNHANDLED", (e && e.stack) || e); });
let lastInput = null;

// ---- chain + nodes ----
const kids = [];
const chainP = spawn("node", [path.join(H, "node.mjs"), "chain", DIR, "--block-time", "0"], { detached: true, stdio: "ignore" });
kids.push(chainP);
process.on("exit", () => { for (const k of kids) try { process.kill(-k.pid, "SIGKILL"); } catch {} });
for (let i = 0; i < 100 && !fs.existsSync(path.join(DIR, "chain.json")); i++) await sleep(300);
const { chain, cfg } = await chainFrom(DIR);
const quiet = (l) => { l = String(l); if (/job #|WARNING|refund|locked|could not|failed|error|timed out|deadline/i.test(l) && !/bid-debug/.test(l)) fs.appendFileSync(path.join(DIR, "nodes.log"), `${new Date().toISOString()} ${l.slice(0, 400)}\n`); };
// provider
const lm = fakeLmStudio();
await new Promise((r) => lm.listen(0, "127.0.0.1", r));
const phome = path.join(DIR, "prov");
const penv = { ...process.env, COD_WORKER_HOME: path.join(phome, "worker"), COD_FAKE_IDLE_SECONDS: "3600" };
const pw = new AgentWallet({ home: path.join(phome, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
C.write("config.json", { ...C.defaultConfig(), name: "fuzzprov", nvidiaSmi: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { url: `http://127.0.0.1:${lm.address().port}` }, whisper: { enabled: false } } }, penv);
OPS.approve(penv, { ownerName: "Fuzz", passphrase: "fuzz-owner-pass-123", limits: { allowedJobTypes: ["llm_chat", "run_cpu_task"], maxConcurrentJobs: 4, maxJobsPerDay: 100000 } });
await pw.create({ ownerSecretHash: C.read("consent.json", null, penv).ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400" });
await fund(chain, cfg, await pw.signer(chain), 2);
const pp2p = await createCodNode({ home: path.join(phome, "p2p"), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
const prov = new ProviderNode({ p2p: pp2p, wallet: pw, chain, cfg, workerEnv: penv, name: "fuzzprov", log: quiet, offerEverySec: 3 });
await prov.start({ stakeUsd: 1, ownerPassphrase: "fuzz-owner-pass-123" });
// buyer
const bhome = path.join(DIR, "buyer");
const bp2p = await createCodNode({ home: path.join(bhome, "p2p"), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: pp2p.addrs() });
const bw = new AgentWallet({ home: path.join(bhome, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
await bw.create({ ownerPassphrase: "fuzz-buyer-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 1000, maxJobUsd: 1, allowanceCapUsd: 100 } });
await fund(chain, cfg, await bw.signer(chain), 50);
const buyer = new Buyer({ p2p: bp2p, wallet: bw, chain, cfg, log: quiet });
await buyer.start();
// relayer (signer = anvil public account #2)
const relayer = new Relayer({ p2p: pp2p, signer: new ethers.Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", chain), cfg, log: quiet });

// ---- seeds: record real traffic of a normal job ----
const seeds = { job: [], host: [], verify: [], accept: [], relay: [], gossip: {} };
const wrap = (obj, fn, bucket) => { const orig = obj[fn].bind(obj); obj[fn] = (req, from) => { try { seeds[bucket].push(structuredClone(req)); } catch {} return orig(req, from); }; return orig; };
const origOnJob = wrap(prov, "onJob", "job");
const origOnAccept = wrap(buyer, "onAccept", "accept");
for (const p of [pp2p, bp2p]) {
  const pub = p.publish.bind(p);
  p.publish = async (topic, obj) => { (seeds.gossip[topic] ||= []).push(structuredClone(obj)); return pub(topic, obj); };
}
for (let i = 0; i < 120 && !buyer.offers.size; i++) await sleep(250);
const health = async (label) => {
  const r = await buyer.runJob("llm_chat", { messages: [{ role: "user", content: "fuzz health " + label }], max_tokens: 8 }, { disputable: false }).catch((e) => ({ status: "error", error: e.message }));
  const r2 = await buyer.runJob("run_cpu_task", { task: "sha256", input: "fuzz " + label }, { disputable: false }).catch((e) => ({ status: "error", error: e.message }));
  (stats.healthDetail ||= {})[label] = [r, r2].map((x) => ({ status: x.status, jobId: x.jobId, reason: String(x.reason || x.error || x.note || "").slice(0, 300) }));
  return [r.status, r2.status];
};
log("seed jobs:", (await health("seed")).join(","));
prov.onJob = origOnJob; buyer.onAccept = origOnAccept;
// host / verify / relay seeds are synthesized from the handlers' expected shapes
seeds.host = [{ type: "host_quote", spec: { image: "python:3.12-slim", cpus: 1, memMb: 512, minutes: 5 } }, { type: "host_open", spec: { image: "python:3.12-slim", cpus: 1, memMb: 512, minutes: 5 }, sessionId: "1", auth: { peerId: "x", sig: "0x" } }, { type: "host_heartbeat", sessionId: "1" }, { type: "host_exec", sessionId: "1", cmd: ["echo", "hi"], voucher: { sessionId: "1", amount: "1", sig: "0x" } }, { type: "host_stop", sessionId: "1" }];
seeds.verify = [{ type: "evidence", jobId: "1", sig: "0x", ts: Date.now() }];
seeds.relay = [{ op: "createJobWithSig", args: [ethers.Wallet.createRandom().address, ethers.ZeroAddress, "1000", "0", "1", ethers.ZeroHash, "0x"] }, { op: "registerWithSig", args: [ethers.ZeroAddress, "12D3Koo", "0", "0", "0x"] }, { op: "commitResultWithSig", args: ["1", ethers.ZeroHash, "0x"] }, { op: "releaseWithSig", args: ["1", "0x"] }];
log("seeds:", JSON.stringify({ job: seeds.job.length, accept: seeds.accept.length, gossip: Object.fromEntries(Object.entries(seeds.gossip).map(([k, v]) => [k, v.length])) }));
fs.writeFileSync(path.join(DIR, "seeds.json"), JSON.stringify(seeds, null, 1).slice(0, 2e6));

// ---- mutation ----
const WEIRD = () => pick([null, true, false, 0, -1, 1e308, -1e308, 2 ** 53 + 1, NaN, "", " ", "0x", "0x" + "f".repeat(64), "0x" + "0".repeat(40), "-1", "1e999", "115792089237316195423570985008687907853269984665640564039457584007913129639936", "x".repeat(ri(2) ? 70000 : 300), "\u202e\u0000\u001b[31mred", "__proto__", "constructor", "../../etc/passwd", "12D3KooWInvalid", [], [[[[[[]]]]]], {}, { __proto__: { polluted: 1 } }, Array.from({ length: 5000 }, (_, i) => i), deep(60)]);
function deep(n) { let o = {}; const r = o; for (let i = 0; i < n; i++) o = o.x = {}; return r; }
function paths(o, pre = [], out = []) { if (o && typeof o === "object" && out.length < 400) for (const k of Object.keys(o)) { out.push([...pre, k]); paths(o[k], [...pre, k], out); } return out; }
function mutate(seed0) {
  if (rnd() < 0.05) return WEIRD();
  const o = JSON.parse(JSON.stringify(seed0 ?? {}));
  const n = 1 + ri(3);
  for (let i = 0; i < n; i++) {
    const ps = paths(o);
    if (!ps.length || rnd() < 0.1) { o[pick(["type", "kind", "op", "jobId", "bidId", "peerId", "__proto__", "constructor", "prototype", "args", "auth", "sig"])] = WEIRD(); continue; }
    const p = pick(ps);
    let parent = o; for (const k of p.slice(0, -1)) parent = parent[k];
    const k = p.at(-1), v = parent[k];
    const r = rnd();
    if (r < 0.15) delete parent[k];
    else if (r < 0.55) parent[k] = WEIRD();
    else if (typeof v === "string" && r < 0.75) parent[k] = v.length && rnd() < 0.5 ? v.slice(0, ri(v.length)) + String.fromCharCode(ri(65536)) + v.slice(ri(v.length)) : v + v;
    else if (typeof v === "number" && r < 0.75) parent[k] = pick([v + 1, v - 1, -v, v * 1e9, 0, String(v)]);
    else if (r < 0.85) parent[k] = Array.isArray(v) ? [...v, ...v] : [v];
    else parent[k] = typeof v === "object" && v ? JSON.stringify(v) : { value: v };
  }
  if (rnd() < 0.03) return JSON.parse('{"__proto__":{"polluted":"yes"},' + JSON.stringify(o).slice(1).replace(/^}$/, '"z":1}'));
  return o;
}
// p2p.handle() answers bad_request for anything that is not a JSON object before a handler runs (same as the wire)
const obj = (m) => { if (m === null || typeof m !== "object") { stats.transportRejected = (stats.transportRejected || 0) + 1; throw Object.assign(new Error("request must be a JSON object"), { code: "bad_request" }); } return m; };
const PEERS = [pp2p.peerId, bp2p.peerId, "12D3KooWJWEKvSFbben74C2qJtgN5ugS4JwKazTBEJYbZ7pbBFdA", ""];
async function call(target, fn) {
  stats.calls++;
  const t = (stats.byTarget[target] ||= { calls: 0, threw: 0, hung: 0 });
  t.calls++;
  let to;
  try {
    const r = await Promise.race([Promise.resolve().then(fn), new Promise((_, rej) => (to = setTimeout(() => rej(Object.assign(new Error("HANG"), { hang: true })), 15000)))]);
    stats.ok++;
    return r;
  } catch (e) {
    if (e.hang) { stats.hung++; t.hung++; stats.crashes.push({ kind: "hang", target, last: lastInput }); }
    else { stats.threw++; t.threw++; const k = `${target}: ${String(e.message || e).slice(0, 80)}`; stats.errors[k] = (stats.errors[k] || 0) + 1; if (/TypeError|RangeError|ReferenceError|Maximum call stack|Cannot read prop|is not a function|undefined/.test(String(e.stack || e.message))) { const kk = "TYPEERR " + k; if (!stats.errors[kk]) stats.crashes.push({ kind: "typeerror", target, msg: String(e.stack || e).slice(0, 500), last: lastInput }); stats.errors[kk] = (stats.errors[kk] || 0) + 1; } }
  } finally { clearTimeout(to); }
}
const short = (x) => { try { const s = JSON.stringify(x); return s && s.length > 600 ? s.slice(0, 600) + "…" : s; } catch { return String(x); } };
const targets = [
  ["provider.onJob", () => { const m = mutate(pick(seeds.job)); lastInput = { t: "job", m: short(m) }; return prov.onJob(obj(m), pick(PEERS)); }],
  ["provider.onHost", () => { const m = mutate(pick(seeds.host)); lastInput = { t: "host", m: short(m) }; return prov.onHost(obj(m), pick(PEERS)); }],
  ["provider.onVerify", () => { const m = mutate(pick(seeds.verify)); lastInput = { t: "verify", m: short(m) }; return prov.onVerify(obj(m), pick(PEERS)); }],
  ["buyer.onAccept", () => { const m = mutate(pick(seeds.accept.length ? seeds.accept : [{}])); lastInput = { t: "accept", m: short(m) }; return buyer.onAccept(obj(m), pick(PEERS)); }],
  ["relayer.onRelay", () => { const m = mutate(pick(seeds.relay)); lastInput = { t: "relay", m: short(m) }; return relayer.onRelay(obj(m), pick(PEERS)); }],
  ["validateGossip", () => {
    const topic = pick(Object.keys(seeds.gossip));
    const m = mutate(pick(seeds.gossip[topic]));
    lastInput = { t: "validateGossip", topic, m: short(m) };
    const data = rnd() < 0.1 ? Uint8Array.from({ length: ri(3000) }, () => ri(256)) : new TextEncoder().encode(JSON.stringify(m) ?? "null");
    const v = validateGossip(topic, data, pick([m && m.peerId, undefined, PEERS[2]]));
    if (!["accept", "reject", "ignore"].includes(v)) throw new TypeError("validateGossip returned " + v);
    if (v === "accept" && topic !== "/cod/relays/1") {
      // a changed message must never verify: only byte-identical (no-op) mutations may pass
      const same = seeds.gossip[topic].some((s0) => JSON.stringify(s0) === JSON.stringify(m));
      if (same) stats.acceptedNoop = (stats.acceptedNoop || 0) + 1;
      else { stats.acceptedMutants = (stats.acceptedMutants || 0) + 1; stats.crashes.push({ kind: "ACCEPTED MUTANT", topic, m: short(m) }); }
    }
    return v;
  }],
  ["gossip handlers", async () => {
    const topic = pick(Object.keys(seeds.gossip));
    const m = mutate(pick(seeds.gossip[topic]));
    lastInput = { t: "gossipHandler", topic, m: short(m) };
    for (const p of [pp2p, bp2p]) for (const h of p.gossipHandlers.get(topic) || []) await h(m, pick(PEERS));
  }],
  ["buyer.book.ingest", () => { const topic = TOPICS.market; const m = mutate(pick(seeds.gossip[topic] || [{}])); lastInput = { t: "ingest", m: short(m) }; return buyer.book.ingest(m, pick(PEERS)); }],
];

// ---- MCP over stdio ----
async function mcpFuzz(ms) {
  const env = { ...process.env, COD_NODE_HOME: path.join(DIR, "mcp-home"), COD_CHAIN_FILE: path.join(DIR, "mcp-chain.json"), COD_KEYSTORE_SCRYPT_N: "1024", COD_BOOTSTRAP: pp2p.addrs()[0], COD_LISTEN: "/ip4/127.0.0.1/tcp/0", COD_MDNS: "0", COD_AUTO_REFUND: "1" };
  fs.mkdirSync(env.COD_NODE_HOME, { recursive: true });
  fs.writeFileSync(path.join(env.COD_NODE_HOME, "node.json"), JSON.stringify({ mdns: false, lan: true, bootstrap: [pp2p.addrs()[0]], listen: ["/ip4/127.0.0.1/tcp/0"] }));
  fs.writeFileSync(env.COD_CHAIN_FILE, JSON.stringify({ ...cfg, rpcUrl: readJson(path.join(DIR, "chain.json")).rpc }));
  const child = spawn("node", [path.join(H, "../../src/cli.js"), "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "", stderr = "";
  const pending = new Map();
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); pending.get(m.id)?.(m); pending.delete(m.id); } catch {} } });
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-20000); });
  let id = 0, died = null;
  child.on("exit", (c, s) => { died = `exit ${c} ${s}`; });
  const rpc = (method, params, ms2 = 20000) => new Promise((res) => { const i = ++id; pending.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); setTimeout(() => { if (pending.has(i)) { pending.delete(i); res({ timeout: true }); } }, ms2); });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fuzz", version: "1" } });
  const list = await rpc("tools/list", {});
  const tools = (list.result?.tools || []).filter((t) => !/^(host_|enable_hosting|start_earning|worker_start|export_key|disable_hosting)/.test(t.name));
  const st = { tools: tools.length, calls: 0, errors: 0, timeouts: 0, toolErrors: 0, crashedServer: null, rawJunk: 0, typeErrors: [] };
  const end = Date.now() + ms;
  const argFor = (t) => { const props = t.inputSchema?.properties || {}; const o = {}; for (const [k, s] of Object.entries(props)) if (rnd() < 0.8) o[k] = rnd() < 0.5 ? WEIRD() : s.type === "string" ? pick(["1", "llm_chat", "abc", "0x" + "1".repeat(40)]) : s.type === "number" ? pick([0, 1, -5, 1e12]) : s.type === "array" ? [WEIRD()] : s.type === "object" ? { k: WEIRD() } : WEIRD(); if (rnd() < 0.2) o[pick(["__proto__", "constructor", "extra"])] = WEIRD(); return o; };
  while (Date.now() < end && !died) {
    if (rnd() < 0.05) { st.rawJunk++; child.stdin.write(pick(["{", "null\n", "[]\n", '{"jsonrpc":"2.0","id":{"a":1},"method":"tools/call"}\n', "\u0000\u0001\n", JSON.stringify({ jsonrpc: "2.0", id: 999999, method: "tools/call", params: null }) + "\n"]) + "\n"); continue; }
    const t = pick(tools);
    const a = rnd() < 0.1 ? WEIRD() : argFor(t);
    st.calls++;
    const r = await rpc("tools/call", { name: rnd() < 0.03 ? pick(["nope", "__proto__", ""]) : t.name, arguments: a }, 30000);
    if (r.timeout) st.timeouts++;
    else if (r.error) st.errors++;
    else if (r.result?.isError) { st.toolErrors++; const txt = JSON.stringify(r.result.content).slice(0, 300); if (/TypeError|is not a function|Cannot read prop|undefined is not|Maximum call stack/.test(txt) && st.typeErrors.length < 20) st.typeErrors.push({ tool: t.name, args: short(a), out: txt }); }
  }
  const alive = !died && (await rpc("tools/call", { name: "wallet_balance", arguments: {} }, 30000));
  st.crashedServer = died;
  st.aliveAfter = !!(alive && !alive.timeout);
  child.kill("SIGTERM");
  st.stderrTail = stderr.split("\n").filter((l) => /Error|unhandled|uncaught/i.test(l)).slice(-8);
  return st;
}

// ---- run ----
const rss0 = process.memoryUsage().rss;
const endAt = Date.now() + MINUTES * 60000 * 0.8;
let lastReport = Date.now();
while (Date.now() < endAt) {
  const [name, fn] = pick(targets);
  await call(name, fn);
  if (({}).polluted !== undefined || Object.prototype.polluted !== undefined) { stats.crashes.push({ kind: "PROTOTYPE POLLUTION", last: lastInput }); delete Object.prototype.polluted; }
  if (Date.now() - lastReport > 30000) { lastReport = Date.now(); log("progress", JSON.stringify({ calls: stats.calls, threw: stats.threw, hung: stats.hung, uncaught: stats.uncaught, unhandled: stats.unhandled, crashes: stats.crashes.length, rssMb: Math.round(process.memoryUsage().rss / 1e6) })); fs.writeFileSync(path.join(DIR, "fuzz-stats.json"), JSON.stringify(stats, null, 1)); }
}
stats.rssGrowthMb = Math.round((process.memoryUsage().rss - rss0) / 1e6);
log("handler fuzz done; MCP fuzz…");
stats.mcp = await mcpFuzz(MINUTES * 60000 * 0.2).catch((e) => ({ error: e.stack || String(e) }));
stats.healthAfter = await health("after");
stats.providerJobsActive = prov.active?.size ?? null;
fs.writeFileSync(path.join(DIR, "fuzz-stats.json"), JSON.stringify(stats, null, 1));
log("DONE", JSON.stringify({ calls: stats.calls, ok: stats.ok, threw: stats.threw, hung: stats.hung, uncaught: stats.uncaught, unhandled: stats.unhandled, crashes: stats.crashes.length, acceptedMutants: stats.acceptedMutants || 0, acceptedNoop: stats.acceptedNoop || 0, rssGrowthMb: stats.rssGrowthMb, healthAfter: stats.healthAfter, mcp: stats.mcp && { calls: stats.mcp.calls, timeouts: stats.mcp.timeouts, crashed: stats.mcp.crashedServer, aliveAfter: stats.mcp.aliveAfter, typeErrors: stats.mcp.typeErrors?.length } }));
await buyer.stop?.(); await prov.stop().catch(() => {}); await bp2p.stop().catch(() => {}); await pp2p.stop().catch(() => {}); lm.close();
process.exit(0);
