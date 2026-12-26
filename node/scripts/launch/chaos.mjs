#!/usr/bin/env node
// Launch chaos suite: kills / restarts / partitions / RPC faults / clock skew / reorgs / full disk against a local harness network,
// then audits the escrow: every job must end Paid or refundable, nothing paid twice, nothing stuck.
//   node chaos.mjs DIR [--only C1,C3] [--block-time 1]
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createCodNode } from "../../src/p2p.js";
import { contracts, usd, FailoverJsonRpcProvider, JOB_STATUS } from "../../src/chain.js";
import { AgentWallet } from "../../src/wallet.js";
import { Buyer } from "../../src/buyer.js";
import { fund, readJson } from "./node.mjs";

const H = path.dirname(fileURLToPath(import.meta.url));
const [DIR, ...rest] = process.argv.slice(2);
const flag = (n, d) => { const i = rest.indexOf(n); return i < 0 ? d : rest[i + 1]; };
const ONLY = flag("--only", "") ? new Set(flag("--only").split(",")) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(DIR, { recursive: true });
const logf = path.join(DIR, "chaos.log");
const log = (...a) => { const l = `${new Date().toISOString()} ${a.join(" ")}`; fs.appendFileSync(logf, l + "\n"); console.log(l); };
process.on("unhandledRejection", (e) => log("unhandled", e && (e.stack || e)));
const kids = new Set();
const spawnNode = (args, out, env = {}) => {
  const c = spawn("node", args, { detached: true, stdio: ["ignore", fs.openSync(out, "a"), fs.openSync(out, "a")], env: { ...process.env, ...env } });
  kids.add(c); c.on("exit", () => kids.delete(c));
  return c;
};
const cleanup = () => { for (const c of kids) try { process.kill(-c.pid, "SIGKILL"); } catch {} };
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
async function waitFor(fn, ms, every = 250) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(every); } return null; }
const freePort = () => 21000 + Math.floor(Math.random() * 11000); // below the ephemeral range (32768+): no clash with outgoing sockets

// ---------- network ----------
const chainProc = spawnNode([path.join(H, "node.mjs"), "chain", DIR, "--block-time", flag("--block-time", "1")], path.join(DIR, "chain.out"));
await waitFor(() => fs.existsSync(path.join(DIR, "chain.json")), 30000);
const C = readJson(path.join(DIR, "chain.json"));
const rpc = new ethers.JsonRpcProvider(C.rpc, 31337, { staticNetwork: true, pollingInterval: 250 });
const cfg = C.cfg || readJson(path.join(DIR, "chain.json")).cfg;
const X = contracts(cfg, rpc);
const STARTER_PORT = freePort();
let starter;
const startStarter = async () => {
  try { fs.unlinkSync(path.join(DIR, "starter.json")); } catch {}
  starter = spawnNode([path.join(H, "node.mjs"), "starter", DIR, "--port", String(STARTER_PORT)], path.join(DIR, "starter.out"));
  await waitFor(() => fs.existsSync(path.join(DIR, "starter.json")), 30000);
};
await startStarter();
const boot = readJson(path.join(DIR, "starter.json")).boot;

const provs = {};
async function startProv(name, args = [], env = {}, wrap = null) {
  const pj = path.join(DIR, `provider-${name}.json`);
  try { fs.unlinkSync(pj); } catch {}
  const port = provs[name]?.port || freePort();
  const base = [path.join(H, "node.mjs"), "provider", DIR, name, ...(args.includes("--relay") ? [] : ["--port", String(port)]), ...args];
  const child = wrap ? (() => { const c = spawn(wrap[0], [...wrap.slice(1), "node " + base.map((a) => `'${a}'`).join(" ")], { detached: true, stdio: ["ignore", fs.openSync(path.join(DIR, `p-${name}.out`), "a"), fs.openSync(path.join(DIR, `p-${name}.out`), "a")], env: { ...process.env, ...env } }); kids.add(c); c.on("exit", () => kids.delete(c)); return c; })() : spawnNode(base, path.join(DIR, `p-${name}.out`), env);
  const info = await waitFor(() => fs.existsSync(pj) && readJson(pj), 90000);
  if (!info) throw new Error(`provider ${name} did not start (see p-${name}.out)`);
  provs[name] = { ...info, child, port, args, env, wrap };
  return provs[name];
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const killProv = (name, sig = "SIGKILL") => { const p = provs[name]; try { process.kill(-p.child.pid, sig); } catch { try { process.kill(p.pid, sig); } catch {} } };
const restartProv = async (name) => { const p = provs[name]; killProv(name); await waitFor(() => !alive(p.pid), 5000); return startProv(name, p.args, p.env, p.wrap); };
const logLines = (name) => { let s = ""; for (const f of [`provider-${name}.log`, `p-${name}.out`]) try { s += fs.readFileSync(path.join(DIR, f), "utf8"); } catch {} return s; };

async function warp(sec) { await rpc.send("evm_increaseTime", [sec]); await rpc.send("evm_mine", []); }
async function job(id) { const j = await X.escrow.jobs(id); return { status: JOB_STATUS[Number(j.status)], amount: usd(j.amount), deadline: Number(j.deadline), buyer: j.buyer, provider: j.provider }; }
const bal = async (a) => usd(await X.usdc.balanceOf(a));

// ---------- buyers ----------
async function mkBuyer(name, chain = rpc) {
  const home = path.join(DIR, `buyer-${name}`);
  const p2p = await createCodNode({ home: path.join(home, "p2p"), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: boot });
  const wallet = new AgentWallet({ home: path.join(home, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  if (!fs.existsSync(path.join(home, "wallet", "wallet.json"))) await wallet.create({ ownerPassphrase: "launch-buyer-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 1000, maxJobUsd: 1, allowanceCapUsd: 100 } });
  const signer = await wallet.signer(rpc);
  if ((await bal(signer.address)) < 20) await fund(rpc, cfg, signer, 50);
  const buyer = new Buyer({ p2p, wallet, chain, cfg, log: (m) => log(`[buyer-${name}]`, m) });
  await buyer.start();
  return { p2p, buyer, address: signer.address, close: async () => { await buyer.stop?.().catch(() => {}); await p2p.stop().catch(() => {}); } };
}
async function seen(b, names, ms = 60000) { return waitFor(() => names.every((n) => b.buyer.offers.has?.(provs[n].peerId) || [...b.buyer.offers.values()].some((o) => o.peerId === provs[n].peerId)), ms); }
function runOn(b, name, { tool = "llm_chat", onFunded, ...o } = {}) {
  const st = { jobId: null };
  const p = b.buyer.runJob(tool, tool === "llm_chat" ? { messages: [{ role: "user", content: `chaos ${name} ${Date.now()}` }], max_tokens: 16 } : { task: "sha256", input: `chaos ${Date.now()}` }, {
    disputable: false, ...o,
    pick: (left) => left.find((x) => x.peerId === provs[name].peerId) || null,
    onUpdate: (u) => { if (u.jobId && !st.jobId) { st.jobId = String(u.jobId); st.fundedAt = Date.now(); onFunded?.(st.jobId); } },
  }).then((r) => ({ ...st, ...r }), (e) => ({ ...st, status: "error", error: String(e.message || e).slice(0, 300) }));
  return { st, p };
}
// a job that did not reach Paid: wait out the deadline, refund, and check the buyer got the amount back
async function settleOrRefund(b, jobId) {
  if (!jobId) return { onchain: "no job created" };
  let j = await job(jobId);
  if (j.status === "Funded") {
    const now = Number((await rpc.getBlock("latest")).timestamp);
    if (now <= j.deadline) await warp(j.deadline - now + 5);
    const before = await bal(b.address);
    const r = await b.buyer.refund(jobId).catch((e) => ({ error: e.shortMessage || e.message }));
    const after = await bal(b.address);
    j = await job(jobId);
    return { onchain: j.status, refund: r.error ? r.error : `+$${(after - before).toFixed(6)} (amount $${j.amount})`, refundOk: !r.error && Math.abs(after - before - j.amount) < 1e-9 };
  }
  return { onchain: j.status };
}

const results = [];
const save = () => fs.writeFileSync(path.join(DIR, "chaos-results.json"), JSON.stringify(results, null, 1));
async function scenario(id, title, fn) {
  if (ONLY && !ONLY.has(id)) return;
  log(`=== ${id} ${title}`);
  const t0 = Date.now();
  try { const r = await fn(); results.push({ id, title, sec: Math.round((Date.now() - t0) / 1000), ...r }); }
  catch (e) { results.push({ id, title, error: String(e.stack || e).slice(0, 600) }); }
  log(`--- ${id}`, JSON.stringify(results.at(-1)));
  save();
}

await Promise.all([startProv("slow", ["--llm-ms", "8000"]), startProv("fast", ["--llm-ms", "300"]), startProv("rslow", ["--relay", "--llm-ms", "6000"])]);
const B = await mkBuyer("main");
await seen(B, ["slow", "fast", "rslow"]);
log("network up", Object.keys(provs).join(","));

await scenario("C1", "provider SIGKILL mid-compute; refund after the deadline; restarted provider does not resurrect it", async () => {
  const { st, p } = runOn(B, "slow", { onFunded: () => setTimeout(() => killProv("slow"), 2000) });
  await waitFor(() => st.jobId && !alive(provs.slow.pid), 60000);
  await sleep(1000);
  await warp(700); // deadline (600 s) passes; the buyer's awaitDelivery gives up
  const r = await p;
  await startProv("slow", provs.slow.args);
  await sleep(8000);
  const s = await settleOrRefund(B, r.jobId);
  return { buyerSaw: r.status, reason: r.error || r.note, ...s, pass: s.onchain === "Refunded" && s.refundOk };
});

await scenario("C2", "provider SIGKILL right after commit (before the buyer has the result); restart on the same port", async () => {
  let killed = false;
  const commits = () => (logLines("slow").match(/done; committed/g) || []).length;
  const c0 = commits();
  const watcher = setInterval(() => { if (!killed && commits() > c0) { killed = true; killProv("slow"); } }, 20);
  const { st, p } = runOn(B, "slow");
  await waitFor(() => killed, 60000);
  clearInterval(watcher);
  await sleep(1500);
  await startProv("slow", provs.slow.args);
  const r = await Promise.race([p, sleep(120000).then(() => ({ status: "still waiting after 120 s" }))]);
  const s = await settleOrRefund(B, st.jobId);
  return { killedAfterCommit: killed, buyerSaw: r.status, reason: r.error || r.note, ...s, pass: ["Paid", "Refunded"].includes(s.onchain) };
});

await scenario("C3", "buyer process dies right after locking funds; provider must still get paid (finalize after the dispute window)", async () => {
  const out = path.join(DIR, "c3-buyer.out");
  const child = spawnNode([path.join(H, "chaos-buyer.mjs"), DIR, provs.fast.peerId, "llm_chat", "--llm-wait"], out);
  const jobId = await waitFor(() => { const m = /FUNDED (\d+)/.exec(fs.existsSync(out) ? fs.readFileSync(out, "utf8") : ""); return m && m[1]; }, 90000);
  process.kill(-child.pid, "SIGKILL");
  const provBefore = await bal(provs.fast.wallet);
  await waitFor(async () => (await job(jobId)).status === "Committed", 30000);
  await warp(2 * 86400);
  const paid = await waitFor(async () => (await job(jobId)).status === "Paid", 90000, 2000);
  const provAfter = await bal(provs.fast.wallet);
  const j = await job(jobId);
  return { jobId, onchain: j.status, providerGot: +(provAfter - provBefore).toFixed(6), amount: j.amount, pass: !!paid && provAfter - provBefore > 0 && provAfter - provBefore <= j.amount };
});

await scenario("C4", "starter / relay restarted while a relay-only provider is computing", async () => {
  const { st, p } = runOn(B, "rslow", { onFunded: async () => { await sleep(1500); process.kill(-starter.pid, "SIGKILL"); await sleep(2000); await startStarter(); } });
  const r = await Promise.race([p, sleep(150000).then(() => ({ status: "still waiting after 150 s" }))]);
  const s = r.status === "Paid" ? { onchain: (await job(st.jobId)).status } : await settleOrRefund(B, st.jobId);
  const back = await waitFor(() => [...B.buyer.offers.values()].some((o) => o.peerId === provs.rslow.peerId), 60000);
  return { buyerSaw: r.status, reason: r.error || r.note, ...s, relayProviderBackInMarket: !!back, pass: ["Paid", "Refunded"].includes(s.onchain) };
});

await scenario("C5", "LLM backend dies mid-response (socket destroyed) on every call", async () => {
  await startProv("bad", ["--llm-ms", "500", "--llm-mode", "fail"]);
  await seen(B, ["bad"]);
  const { st, p } = runOn(B, "bad");
  const r = await Promise.race([p, sleep(90000).then(() => ({ status: "still waiting after 90 s" }))]);
  const s = await settleOrRefund(B, st.jobId);
  const provAlive = alive(provs.bad.pid);
  killProv("bad");
  return { buyerSaw: r.status, reason: (r.error || r.note || "").slice(0, 200), ...s, providerAlive: provAlive, pass: provAlive && ["Refunded", "Paid"].includes(s.onchain) && s.onchain !== "Paid" };
});

await scenario("C6", "RPC faults: 15% HTTP 503, 10% JSON-RPC rate limit (-32005/429), 5% dropped connections, 0-300 ms latency (buyer + provider)", async () => {
  const stats = { req: 0, e503: 0, e429: 0, drop: 0 };
  const proxy = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      stats.req++;
      const r = Math.random();
      setTimeout(() => {
        if (r < 0.15) { stats.e503++; res.writeHead(503); return res.end("busy"); }
        if (r < 0.2) { stats.e429++; res.writeHead(429, { "content-type": "application/json" }); return res.end("{}"); }
        if (r < 0.25) { stats.e429++; let id = null; try { id = JSON.parse(body).id; } catch {} res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32005, message: "rate limit exceeded" } })); }
        const fwd = http.request(C.rpc, { method: "POST", headers: { "content-type": "application/json" } }, (up) => {
          let out = ""; up.on("data", (d) => (out += d)); up.on("end", () => {
            if (r > 0.95) { stats.drop++; return req.socket.destroy(); } // forwarded (tx may be in!) but the answer is lost
            res.writeHead(up.statusCode, { "content-type": "application/json" }); res.end(out);
          });
        });
        fwd.on("error", () => res.destroy()); fwd.end(body);
      }, Math.random() * 300);
    });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  await startProv("rpcf", ["--llm-ms", "300"], { HARNESS_RPC: url });
  const chain = new FailoverJsonRpcProvider([url], 31337, { staticNetwork: true, pollingInterval: 500 });
  const b = await mkBuyer("rpcf", chain);
  await seen(b, ["rpcf"]);
  const rows = [];
  for (let i = 0; i < 8; i++) {
    const { st, p } = runOn(b, "rpcf");
    const r = await Promise.race([p, sleep(120000).then(() => ({ ...st, status: "still waiting after 120 s" }))]);
    rows.push({ status: r.status, jobId: st.jobId, err: (r.error || r.reason || "").slice(0, 120) });
  }
  const paid = rows.filter((x) => x.status === "Paid").length;
  const leftovers = [];
  for (const x of rows) if (x.status !== "Paid" && x.jobId) leftovers.push({ jobId: x.jobId, ...(await settleOrRefund({ ...b, buyer: b.buyer }, x.jobId)) });
  const provAlive = alive(provs.rpcf.pid);
  killProv("rpcf");
  await b.close();
  proxy.close();
  return { jobs: rows.length, paid, rows, leftovers, proxy: stats, providerAlive: provAlive, pass: paid >= 6 && leftovers.every((l) => ["Paid", "Refunded"].includes(l.onchain)) };
});

await scenario("C7", "clock skew: providers at +2 min, -2 min, +20 min", async () => {
  const out = {};
  for (const [name, ms] of [["skewp", 120000], ["skewm", -120000], ["skewbig", 1200000]]) {
    try {
      await startProv(name, ["--llm-ms", "300"], { COD_CLOCK_SKEW_MS: String(ms), NODE_OPTIONS: `--import ${path.join(H, "skew.mjs")}` });
      const vis = await seen(B, [name], 30000);
      const { st, p } = runOn(B, name, { collectMs: 4000 });
      const r = await Promise.race([p, sleep(90000).then(() => ({ status: "still waiting after 90 s" }))]);
      out[name] = { skewSec: ms / 1000, offerSeen: !!vis, buyerSaw: r.status, reason: (r.error || r.reason || r.note || "").slice(0, 160), ...(r.status === "Paid" ? {} : await settleOrRefund(B, st.jobId)) };
    } catch (e) { out[name] = { error: e.message }; }
    killProv(name);
  }
  return { ...out, pass: out.skewp?.buyerSaw === "Paid" && out.skewm?.buyerSaw === "Paid" && !["Funded", "Committed"].includes(out.skewbig?.onchain) };
});

await scenario("C8", "chain reorgs: (a) createJob reorged out mid-job, then the same buyer runs another job; (b) release reorged out", async () => {
  // (a)
  const nonceBefore = await rpc.getTransactionCount(B.address, "latest");
  const a = runOn(B, "slow", { onFunded: async () => { await rpc.send("anvil_reorg", [2, []]).catch((e) => log("reorg a:", e.message)); } });
  const ra = await Promise.race([a.p, sleep(120000).then(() => ({ status: "still waiting after 120 s" }))]);
  const ja = a.st.jobId ? await job(a.st.jobId) : null;
  const nonceAfter = await rpc.getTransactionCount(B.address, "latest");
  // the next job from the same wallet must not hang on a nonce gap left by the dropped tx
  const n = runOn(B, "fast");
  const rn = await Promise.race([n.p, sleep(150000).then(() => ({ status: "still waiting after 150 s" }))]);
  // (b)
  const provBefore = await bal(provs.fast.wallet);
  const b2 = runOn(B, "fast");
  const rb = await b2.p;
  let reorgB = null;
  if (rb.status === "Paid") reorgB = await rpc.send("anvil_reorg", [1, []]).then(() => "ok", (e) => e.message);
  const jbAfterReorg = b2.st.jobId ? await job(b2.st.jobId) : null;
  await warp(2 * 86400);
  const jb = b2.st.jobId ? await waitFor(async () => { const j = await job(b2.st.jobId); return ["Paid", "Refunded"].includes(j.status) && j; }, 90000, 2000) : null;
  const provGain = (await bal(provs.fast.wallet)) - provBefore;
  return {
    a: { buyerSaw: ra.status, reason: (ra.error || ra.note || "").slice(0, 160), jobAfterReorg: ja && ja.status, nonceBefore, nonceAfter },
    nextJobSameWallet: { status: rn.status, reason: (rn.error || rn.reason || "").slice(0, 200) },
    b: { buyerSaw: rb.status, reorg: reorgB, statusAfterReorg: jbAfterReorg && jbAfterReorg.status, finalStatus: jb && jb.status, providerGain: +provGain.toFixed(6), amount: jb && jb.amount },
    pass: rn.status === "Paid" && (!jb || (jb.status === "Paid" && provGain <= 2 * jb.amount + 1e-9)),
  };
});

await scenario("C9", "provider state dir full (ENOSPC) while it runs a job", async () => {
  await startProv("full", ["--llm-ms", "300"]);
  killProv("full");
  await sleep(500);
  const home = path.join(DIR, "full");
  const wrapCmd = `set -e; T=$(mktemp -d); cp -a '${home}/.' "$T/"; mount -t tmpfs -o size=2m tmpfs '${home}'; cp -a "$T/." '${home}/'; rm -rf "$T"; (sleep 2; dd if=/dev/zero of='${home}/filler' bs=4k 2>/dev/null || true; df -h '${home}' | tail -1) & eval exec "$0"`; // fill the disk once the provider runs
  await startProv("full", provs.full.args, {}, ["unshare", "-Urm", "sh", "-c", wrapCmd]).catch((e) => { throw new Error("start on a full disk failed: " + e.message + " | " + logLines("full").slice(-600)); });
  await seen(B, ["full"], 30000);
  await sleep(6000); // disk is full by now
  const { st, p } = runOn(B, "full");
  const r = await Promise.race([p, sleep(90000).then(() => ({ status: "still waiting after 90 s" }))]);
  const s = r.status === "Paid" ? { onchain: (await job(st.jobId)).status } : await settleOrRefund(B, st.jobId);
  const provAlive = alive(provs.full.pid) || alive(provs.full.child.pid);
  const tail = logLines("full").split("\n").filter((l) => /ENOSPC|save|full|error/i.test(l)).slice(-5);
  killProv("full");
  return { buyerSaw: r.status, reason: (r.error || r.reason || r.note || "").slice(0, 200), ...s, providerAlive: provAlive, providerLog: tail, pass: ["Paid", "Refunded"].includes(s.onchain) || (s.onchain === "no job created" && provAlive && tail.some((l) => /offers are paused/.test(l))) }; // L-13: nothing locked, provider alive, offers paused
});

await scenario("C10", "network partition: provider frozen (SIGSTOP) 40 s mid-compute, then resumed", async () => {
  const { st, p } = runOn(B, "slow", { onFunded: async () => { await sleep(1000); killProv("slow", "SIGSTOP"); await sleep(40000); killProv("slow", "SIGCONT"); } });
  const r = await Promise.race([p, sleep(180000).then(() => ({ status: "still waiting after 180 s" }))]);
  const s = r.status === "Paid" ? { onchain: (await job(st.jobId)).status } : await settleOrRefund(B, st.jobId);
  return { buyerSaw: r.status, reason: (r.error || r.note || "").slice(0, 200), ...s, pass: ["Paid", "Refunded"].includes(s.onchain) };
});

// ---------- escrow audit ----------
await scenario("AUDIT", "every job Paid or refundable; escrow balance == open obligations", async () => {
  await warp(3 * 86400);
  await sleep(20000); // providers' settle timers finalize what is committed
  const n = Number(await X.escrow.nextJobId());
  const counts = {};
  const fixed = [];
  const admin = new ethers.Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", rpc); // anvil public account #1
  for (let id = 1; id < n; id++) {
    let j = await job(id);
    if (j.status === "Funded") { await X.escrow.connect(admin).refund(id).then((t) => t.wait()).then(() => fixed.push(`refund #${id}`), (e) => fixed.push(`refund #${id} FAILED ${e.shortMessage || e.message}`)); j = await job(id); }
    if (j.status === "Committed") { await X.escrow.connect(admin).finalize(id).then((t) => t.wait()).then(() => fixed.push(`finalize #${id}`), (e) => fixed.push(`finalize #${id} FAILED ${e.shortMessage || e.message}`)); j = await job(id); }
    counts[j.status] = (counts[j.status] || 0) + 1;
  }
  let open = 0;
  for (let id = 1; id < n; id++) { const j = await job(id); if (["Funded", "Committed", "Challenged"].includes(j.status)) open += j.amount; }
  const escrowBal = await bal(await X.escrow.getAddress());
  return { jobs: n - 1, counts, cleanedUpByAnyone: fixed, escrowUsdc: escrowBal, openObligations: open, pass: !fixed.some((f) => /FAILED/.test(f)) && Math.abs(escrowBal - open) < 1e-9 };
});

log("RESULTS", JSON.stringify(results.map((r) => ({ id: r.id, pass: r.pass, error: r.error && r.error.slice(0, 80) }))));
await B.close();
cleanup();
process.exit(0);
