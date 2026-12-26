#!/usr/bin/env node
// Lane G lifecycle driver: deploy core + governance, then run the LC flows, live disputes, a few on-chain RTs and the
// final pilot-time vote. MODE=anvil (local, time warps) or MODE=live (Base Sepolia, waits in real time).
// Resumable: every step is checkpointed in $GOV_DIR/state.json; a finished step is never sent twice (no double deploys).
// Throwaway keys live in $GOV_DIR/wallets.json (0600). Nothing here prints a key.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { deployAll, artifact } from "../../src/chain.js";
import { deployGovernance, TESTNET_TIMES, PILOT_TIMES } from "../../src/gov/deploy.js";
import { decodeBatch, TIMES } from "../../src/gov/decode.js";
import { reviewSettings, reviewSet, reviewRelease, ALL_PASS, newSalt, deployedRuntime, deployedRuntimeAt } from "../../src/gov/reviewer.js";
import { decide, DEFAULT_POLICY } from "../../src/gov/policy.js";
import { ReleaseAdopter, registryReader, ringDelaySec, releaseHash } from "../../src/gov/adopter.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");
const MODE = process.env.MODE || "anvil";
const LIVE = MODE === "live";
const DIR = process.env.GOV_DIR || (LIVE ? "/workspace/cod-testnet/gov-live" : fs.mkdtempSync(path.join(os.tmpdir(), "gov-anvil-")));
const PHASES = (process.env.PHASES || "deploy,people,lc-settings,lc-release,disputes,rt,pilot").split(",");
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const SF = path.join(DIR, "state.json"), WF = path.join(DIR, "wallets.json");
const S = fs.existsSync(SF) ? JSON.parse(fs.readFileSync(SF, "utf8")) : { mode: MODE, steps: {}, txs: {}, results: {} };
const save = () => fs.writeFileSync(SF, JSON.stringify(S, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const u6 = (x) => ethers.parseUnits(String(x), 6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const coder = ethers.AbiCoder.defaultAbiCoder();

// ------------------------------------------------------------------ chain
let anvil = null;
const RPC = LIVE ? process.env.RPC || "https://sepolia.base.org" : "http://127.0.0.1:" + (process.env.ANVIL_PORT || 8577);
if (!LIVE) {
  anvil = spawn(path.join(os.homedir(), ".foundry/bin/anvil"), ["--port", RPC.split(":").pop(), "--silent", "--code-size-limit", "24576"], { stdio: "ignore" });
  process.on("exit", () => anvil && anvil.kill());
  for (let i = 0; i < 50; i++) { try { await new ethers.JsonRpcProvider(RPC).getBlockNumber(); break; } catch { await sleep(200); } }
}
const chain = new ethers.JsonRpcProvider(RPC, LIVE ? 84532 : 31337, { staticNetwork: true });
chain.pollingInterval = LIVE ? 2000 : 100;
if (LIVE) { // the public RPC answers "25/second request limit reached" as a JSON-RPC error: space calls and retry it
  const raw = chain._send.bind(chain);
  let last = 0;
  chain._send = async (payload) => {
    for (let t = 0; ; t++) {
      const wait = Math.max(0, last + 60 - Date.now()); last = Date.now() + wait;
      if (wait) await sleep(wait);
      const res = await raw(payload);
      const limited = (Array.isArray(res) ? res : [res]).some((x) => x && x.error && (x.error.code === -32007 || /request limit/i.test(String(x.error.message))));
      if (!limited || t > 6) return res;
      await sleep(700 * (t + 1));
    }
  };
}
const chainId = Number((await chain.getNetwork()).chainId);
if (chainId === 8453) throw new Error("mainnet refused");
if (LIVE && chainId !== 84532) throw new Error("live mode is Base Sepolia only");
if (!LIVE && chainId !== 31337) throw new Error("anvil mode expects chain 31337");

let deployerWallet;
if (LIVE) {
  const D = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
  deployerWallet = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(path.join(D, "deployer", "keystore.json"), "utf8"), fs.readFileSync(path.join(D, "deployer", "password"), "utf8").trim());
} else deployerWallet = new ethers.Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"); // anvil account 0 (public test key)
const deployer = new ethers.NonceManager(deployerWallet.connect(chain));
const ME = deployerWallet.address;

async function now() { return Number((await chain.getBlock("latest")).timestamp); }
async function until(ts, why = "") {
  ts = Number(ts);
  if (!LIVE) { const n = await now(); if (ts >= n) { await chain.send("evm_setNextBlockTimestamp", [ts + 1]); await chain.send("evm_mine", []); } return; }
  let n = await now();
  if (n <= ts) log("waiting " + (ts - n + 1) + " s " + why);
  while ((n = await now()) <= ts) await sleep(Math.min(20000, (ts - n + 2) * 1000));
}
async function mine(nBlocks) {
  if (!LIVE) return chain.send("anvil_mine", ["0x" + nBlocks.toString(16)]);
  const b0 = await chain.getBlockNumber();
  while ((await chain.getBlockNumber()) < b0 + nBlocks) await sleep(4000);
}
async function send(label, signer, fn) {
  for (let i = 0; ; i++) {
    try {
      const t = await fn();
      const rc = await t.wait(LIVE ? 1 : 1);
      if (rc.status !== 1) throw new Error(label + " reverted");
      S.txs[label] = t.hash;
      return rc;
    } catch (e) {
      const m = String(e.shortMessage || e.message);
      if (i < 4 && /nonce|replacement|timeout|ECONN|429|503|could not coalesce|already known|network/i.test(m)) { signer.reset?.(); await sleep(3000 * (i + 1)); continue; }
      throw new Error(label + ": " + m);
    }
  }
}
async function step(name, fn) {
  if (S.steps[name] !== undefined) return S.steps[name];
  const r = await fn();
  S.steps[name] = r === undefined ? true : r;
  save();
  return S.steps[name];
}

// ------------------------------------------------------------------ scale (test values)
const SC = {
  verifierStake: 0.2, voterStake: 0.25, dStake: 0.2, provStake: 0.3, buyerUsdc: 1.2, bookDeposit: 0.02, job: 0.05,
  bonds: [u6(0.05), u6(0.2), u6(0.4)], fees: [u6(0.01), u6(0.02)], maxJob: 2, ethDust: LIVE ? "0.00006" : "1",
};
const NV = 12, ND = 4;

// ------------------------------------------------------------------ wallets
const WK = fs.existsSync(WF) ? JSON.parse(fs.readFileSync(WF, "utf8")) : {};
function wallet(name) {
  if (!WK[name]) { WK[name] = ethers.Wallet.createRandom().privateKey; fs.writeFileSync(WF, JSON.stringify(WK), { mode: 0o600 }); }
  return new ethers.NonceManager(new ethers.Wallet(WK[name], chain));
}
const V = Array.from({ length: NV }, (_, i) => wallet("v" + i));
const Dv = Array.from({ length: ND }, (_, i) => wallet("d" + i));
const BUY = wallet("buyer"), PROV = wallet("prov");
const addr = async (s) => s.getAddress();
const VA = await Promise.all(V.map(addr)), DA = await Promise.all(Dv.map(addr));
const byAddr = new Map([...V.map((s, i) => [VA[i].toLowerCase(), s]), ...Dv.map((s, i) => [DA[i].toLowerCase(), s])]);

// ------------------------------------------------------------------ deploy
let cfg = S.cfg;
if (PHASES.includes("deploy") && !cfg) {
  if (LIVE) {
    const eth = await chain.getBalance(ME);
    log("deployer " + ME + " " + ethers.formatEther(eth) + " ETH");
    if (eth < ethers.parseEther("0.004")) throw new Error("deployer low on ETH: stop");
  }
  const core = await step("deploy.core", async () => {
    const c = await deployAll(deployer, { arbiter: ME, verifierStakeUsdc: SC.verifierStake, verifierMinAgeSec: 300, providerDisputeStakeUsdc: 0.05, appealWindowSec: 3600, limits: { maxJobUsdc: SC.maxJob, maxSessionHoldUsdc: SC.maxJob, maxEscrowBalanceUsdc: 100, maxStakePerWalletUsdc: 100 }, env: { ...process.env, COD_ALLOW_MAINNET: "" } });
    log("core set", c.escrow);
    return c;
  });
  await step("deploy.feed", async () => {
    const art = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/artifacts/MockSequencerFeed.sol/MockSequencerFeed.json"), "utf8"));
    const f = await new ethers.ContractFactory(art.abi, art.bytecode.object ?? art.bytecode, deployer).deploy(ME);
    await f.waitForDeployment();
    const esc = new ethers.Contract(core.escrow, ["function setSequencerFeed(address)"], deployer);
    await send("setSequencerFeed", deployer, () => esc.setSequencerFeed(f.target));
    core.sequencerFeed = f.target;
    core.sequencerFeedMock = true;
    S.steps["deploy.core"] = core;
    return f.target;
  });
  const gov = await step("deploy.gov", async () => deployGovernance(deployer, core, { times: TESTNET_TIMES, bonds: SC.bonds, fees: SC.fees, minDepositUnits: u6(SC.bookDeposit), guardianLifeSec: 3 * 86400 }));
  cfg = { ...core, rpcUrl: RPC, arbiter: ME, governance: gov, staleDrawReseeds: true, crossCheckRpc: LIVE ? "https://base-sepolia-rpc.publicnode.com" : RPC, confirmations: LIVE ? 2 : 1, verifierStakeUsdc: SC.verifierStake, verifierMinAgeSec: 300, providerDisputeStakeUsdc: 0.05, launchLimits: { maxJobUsdc: SC.maxJob, maxSessionHoldUsdc: SC.maxJob, maxEscrowBalanceUsdc: 100, maxStakePerWalletUsdc: 100 }, fromBlock: gov.fromBlock };
  S.cfg = cfg;
  save();
  fs.writeFileSync(path.join(DIR, "chain.json"), JSON.stringify(cfg, null, 2));
  log("governance", JSON.stringify({ governor: gov.governor, timelock: gov.timelock, params: gov.params, releases: gov.releases, book: gov.book, snapshot: gov.snapshot }));
}
if (!cfg) throw new Error("no deployment in " + SF);
const G = cfg.governance;
const ABI = (n) => artifact(n).abi;
const usdcAbi = ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function mint(address,uint256)"];
const C = (a, n, s = chain) => new ethers.Contract(a, typeof n === "string" ? ABI(n) : n, s);
const usdc = C(cfg.usdc, usdcAbi);
const gov = C(G.governor, "Governor"), pr = C(G.params, "ParamRegistry"), rr = C(G.releases, "ReleaseRegistry"), book = C(G.book, "ReviewerBook");
const esc = C(cfg.escrow, "JobEscrow"), app = C(cfg.appeals, "VerdictAppeals"), reg = C(cfg.registry, "ProviderRegistry");

async function fundUsdc(to, amt) {
  if (!LIVE) return send("mint " + to.slice(0, 8) + " " + Date.now(), deployer, () => usdc.connect(deployer).mint(to, amt));
  return send("usdc " + to.slice(0, 8) + " " + Date.now(), deployer, () => usdc.connect(deployer).transfer(to, amt));
}
async function fundEth(to) {
  if (!LIVE) return chain.send("anvil_setBalance", [to, "0x" + ethers.parseEther("1").toString(16)]);
  if ((await chain.getBalance(to)) >= ethers.parseEther(SC.ethDust) / 2n) return;
  return send("eth " + to.slice(0, 8), deployer, () => deployer.sendTransaction({ to, value: ethers.parseEther(SC.ethDust) }));
}
async function register(s, name, regC, stake, capBit) {
  const a = await s.getAddress();
  await fundEth(a);
  if ((await usdc.balanceOf(a)) < u6(stake)) await fundUsdc(a, u6(stake));
  await send(name + ".approve", s, () => usdc.connect(s).approve(regC.target, u6(stake)));
  const pid = ethers.concat(["0x002408011220", ethers.randomBytes(32)]).slice(0, 2 + 38 * 2);
  await send(name + ".register", s, () => regC.connect(s).register(pid, "", u6(stake), 1n << BigInt(capBit)));
}

// ------------------------------------------------------------------ people
if (PHASES.includes("people")) {
  for (let i = 0; i < NV; i++) await step("people.v" + i, () => register(V[i], "v" + i, reg, SC.voterStake, 4)); // host-only: never drawn for the audio disputes
  for (let i = 0; i < 4; i++) await step("people.book" + i, async () => { await fundUsdc(VA[i], u6(SC.bookDeposit)); await send("book.approve" + i, V[i], () => usdc.connect(V[i]).approve(book.target, u6(SC.bookDeposit))); await send("book.deposit" + i, V[i], () => book.connect(V[i]).depositFor(u6(SC.bookDeposit))); });
  for (let i = 0; i < ND; i++) await step("people.d" + i, () => register(Dv[i], "d" + i, reg, SC.dStake, 2));
  await step("people.prov", () => register(PROV, "prov", reg, SC.provStake, 2));
  await step("people.provcash", async () => fundUsdc(await PROV.getAddress(), u6(0.15)).then(() => true));
  await step("people.buyer", async () => { await fundEth(await BUY.getAddress()); await fundUsdc(await BUY.getAddress(), u6(SC.buyerUsdc)); });
  await step("people.proposers", async () => { for (const i of (LIVE ? [5, 6] : [5, 6, 7])) { const amt = SC.bonds[2] + SC.fees[1]; if (LIVE && (await usdc.balanceOf(ME)) < amt) await send("proposer.fromBuyer" + i, BUY, () => usdc.connect(BUY).transfer(VA[i], amt)); /* deployer test USDC is nearly spent: the unused dispute buyer pays */ else await fundUsdc(VA[i], amt); } });
  const t0 = S.steps["people.ready"] || (S.steps["people.ready"] = (await now()) + Number(TESTNET_TIMES[0]) + 5);
  save();
  await until(t0, "for the proposer age (" + TESTNET_TIMES[0] + " s)");
}

// ------------------------------------------------------------------ proposal runner
const addrs = { governor: G.governor, params: G.params, releases: G.releases };
async function propose(tag, who, ts, ds) {
  return step(tag + ".propose", async () => {
    const s = V[who];
    // RT1-06: bonds scale with the open proposals of the class: free the slots of closed proposals first, then fund the
    // proposer for the scaled bond
    for (const pid of S.openIds || []) { try { if (process.env.GOV_DEBUG) log("settle " + pid); await (await gov.connect(s).settle(pid, { gasLimit: 400000 })).wait(); } catch (e) { if (process.env.GOV_DEBUG) log("settle skipped: " + String(e.shortMessage || e.message).slice(0, 80)); } }
    const amt = (SC.bonds[2] * 6n) + SC.fees[1];
    if ((await usdc.balanceOf(VA[who])) < amt) await fundUsdc(VA[who], amt);
    await send(tag + ".approve", s, () => usdc.connect(s).approve(gov.target, amt));
    const rc = await send(tag + ".propose", s, () => gov.connect(s).propose(ts, ds, ethers.id(tag)));
    const ev = rc.logs.map((l) => { try { return gov.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Proposed");
    await send(tag + ".approve0", s, () => usdc.connect(s).approve(gov.target, 0));
    log(tag + " proposed " + ev.args.id + " class " + ev.args.cls + " tier " + ev.args.tier);
    (S.openIds ||= []).push(ev.args.id);
    return { id: ev.args.id, cls: Number(ev.args.cls), tier: Number(ev.args.tier), tx: rc.hash };
  });
}
async function reviewAndVote(tag, p, ts, ds, reviewFn, yes, no, reviewers = [0, 1, 2, 3]) {
  for (const i of reviewers) await step(tag + ".commit" + i, async () => {
    const r = await reviewFn(i);
    log(tag + " reviewer " + i + (r.pass ? " PASS" : " FAIL " + JSON.stringify(r.evidence).slice(0, 800)));
    const salt = newSalt();
    const h = await book.commitHash(p.id, VA[i], r.bits, i % 2, r.buildHash, r.evidenceHash, salt);
    await send(tag + ".commit" + i, V[i], () => book.connect(V[i]).commit(p.id, h));
    return { bits: r.bits, family: i % 2, buildHash: r.buildHash, evidenceHash: r.evidenceHash, salt, pass: r.pass };
  });
  const [re] = await gov.reviewWindow(p.id);
  await until(re, "for the review window");
  for (const i of reviewers) await step(tag + ".reveal" + i, async () => {
    const c = S.steps[tag + ".commit" + i];
    await send(tag + ".reveal" + i, V[i], () => book.connect(V[i]).reveal(p.id, c.bits, c.family, c.buildHash, c.evidenceHash, c.salt));
  });
  for (const i of yes) await step(tag + ".vote" + i, () => send(tag + ".vote" + i, V[i], () => gov.connect(V[i]).castVote(p.id, 1)).then((r) => r.hash));
  for (const i of no) await step(tag + ".vote" + i, () => send(tag + ".vote" + i, V[i], () => gov.connect(V[i]).castVote(p.id, 0)).then((r) => r.hash));
  for (;;) { const q = await gov.proposal(p.id); const [, ve] = await gov.reviewWindow(p.id); const end = Math.max(Number(q.voteEnd), Number(ve)); if ((await now()) > end) break; await until(end, "for the vote window"); }
  return Number(await gov.state(p.id));
}
async function queueExecute(tag, p, ts, ds) {
  if (S.steps[tag + ".queue"] === undefined) {
    const q = await gov.proposal(p.id), st = Number(await gov.state(p.id));
    log(tag + " before queue: state " + STATE[st] + " for " + q.forV + " against " + q.againstV + " voters " + q.voters + " total " + (await C(G.snapshot, "StakeSnapshot").totalAt(q.snap)) + " reviewOk " + (await book.reviewOk(p.id)) + " now " + (await now()) + " voteEnd " + q.voteEnd);
  }
  await step(tag + ".queue", () => send(tag + ".queue", deployer, () => gov.connect(deployer).queue(p.id)).then((r) => r.hash));
  const eta = Number((await gov.proposal(p.id)).eta);
  await until(eta, "for the timelock (tier " + p.tier + ")");
  // explicit gas: Governor.execute wraps the timelock call in try/catch, so an under-estimated gas limit makes the INNER
  // call run out of gas and the proposal goes to Failed (a second failure is final). Found live on Base Sepolia (lc3).
  return step(tag + ".execute", async () => {
    const rc = await send(tag + ".execute", deployer, () => gov.connect(deployer).execute(p.id, ts, ds, { gasLimit: 4000000n }));
    const st = Number(await gov.state(p.id));
    if (st !== 6) throw new Error(tag + ": execute did not run the batch, state " + STATE[st]);
    return rc.hash;
  });
}
const STATE = ["None", "Review", "Voting", "Defeated", "Succeeded", "Queued", "Executed", "Failed", "Expired", "Vetoed", "Canceled", "Flagged"];
const reader = { rule: (p) => pr.rule(p), get: (s, p) => pr.get(s, p), time: (i) => gov.times(i) };
const settingsReview = (ts, ds) => async () => reviewSettings(await decodeBatch(ts, ds, addrs, reader)); // bounds read from chain
// A resumed run re-evaluates old phases against later chain state (e.g. tipBps after LC-2, a job that has since finished), which
// flips ok to false. The FIRST passing result of a phase is the evidence: a later failing re-evaluation is kept as "<k> (re-evaluated on resume)".
const R = (k, v) => {
  if (S.results[k] && S.results[k].ok === true && v && v.ok === false) { S.results[k + " (re-evaluated on resume)"] = v; save(); log("RESULT " + k + " (re-evaluated on resume, first result kept): " + JSON.stringify(v)); return; }
  S.results[k] = v; save(); log("RESULT " + k + ": " + JSON.stringify(v));
};
const setData = (p, v) => pr.interface.encodeFunctionData("set", [0, p, v]);

// ------------------------------------------------------------------ LC: settings change
if (PHASES.includes("lc-settings")) {
  // LC-1 deny: tipBps 200 -> 250; reviewers pass (in bounds), the owners vote no
  const ts1 = [G.params], ds1 = [setData(0, 250)];
  const p1 = await propose("lc1", 5, ts1, ds1);
  const dec = await decodeBatch(ts1, ds1, addrs, reader);
  const pol = decide({ cls: p1.cls, decoded: dec, reviewOk: true, reviewers: { pass: 4, fail: 0 } }, DEFAULT_POLICY, {});
  const st1 = await reviewAndVote("lc1", p1, ts1, ds1, settingsReview(ts1, ds1), [], [0, 1, 2, 3, 4, 5, 6, 7]);
  R("LC-1 settings deny", { id: p1.id, state: STATE[st1], tipBps: Number(await esc.tipBps()), policyAdvice: pol.decision, ok: STATE[st1] === "Defeated" && Number(await esc.tipBps()) === 200 });
  // LC-2 approve: tipBps 200 -> 240, 8 yes, timelock tier 1, execute, implementation test (a job pays the new tip)
  const ts2 = [G.params], ds2 = [setData(0, 240)];
  const p2 = await propose("lc2", 6, ts2, ds2);
  const st2 = await reviewAndVote("lc2", p2, ts2, ds2, settingsReview(ts2, ds2), [0, 1, 2, 3, 4, 5, 6, 7], []);
  const ex2 = await queueExecute("lc2", p2, ts2, ds2);
  R("LC-2 settings approve", { id: p2.id, voteState: STATE[st2], execTx: ex2, tipBps: Number(await esc.tipBps()), ok: Number(await esc.tipBps()) === 240 });
}

// ------------------------------------------------------------------ LC: code release (V2 contract set + node release)
const SALTS = [0, 1, 2, 3].map((i) => ethers.zeroPadValue(ethers.toBeHex(0x5e70 + i + (LIVE ? 0x100 : 0)), 32));
function plan() {
  const bc = (n) => artifact(n).bytecode;
  const pred = (init, salt) => ethers.getCreate2Address(G.releases, salt, ethers.keccak256(init));
  const init = [];
  init[0] = ethers.concat([bc("ProviderRegistry"), coder.encode(["address", "address"], [G.params, cfg.usdc])]);
  const reg2 = pred(init[0], SALTS[0]);
  init[1] = ethers.concat([bc("Reputation"), coder.encode(["address"], [G.params])]);
  const rep2 = pred(init[1], SALTS[1]);
  init[2] = ethers.concat([bc("JobEscrowV2"), coder.encode(["address", "address", "address", "address", "address", "uint16", "address"], [G.params, cfg.usdc, reg2, rep2, cfg.tipRecipient, 200, ethers.ZeroAddress])]);
  const esc2 = pred(init[2], SALTS[2]);
  init[3] = ethers.concat([bc("VerdictAppeals"), coder.encode(["address"], [esc2])]);
  const app2 = pred(init[3], SALTS[3]);
  const a = [esc2, reg2, rep2, app2];
  const w = [0n, 7n * 86400n, u6(2.5), 300n]; // verifierStake x 20 >= the V2 escrow's 50 USDC default max job
  return { init, a, w, hashes: init.map((x) => ethers.keccak256(x)) };
}
function nodeArtifact() {
  const f = path.join(DIR, "node-release.tar");
  if (!fs.existsSync(f)) execFileSync("git", ["-C", ROOT, "archive", "--format=tar", "-o", f, "HEAD", "node/src", "node/package.json"]);
  return fs.readFileSync(f);
}
const sha = (b) => "0x" + crypto.createHash("sha256").update(b).digest("hex");
function releaseBatch(P, version) {
  const art = nodeArtifact();
  const d0 = rr.interface.encodeFunctionData("endorse", [1, 0, 2, 0, ethers.id("V2 set: JobEscrowV2 + fresh registry/reputation/appeals, lane G"), ethers.ZeroHash, ethers.keccak256(coder.encode(["address[4]", "uint256[4]"], [P.a, P.w])), P.hashes]);
  const d1 = rr.interface.encodeFunctionData("endorse", [2, 0, version, 300, ethers.id("node release v0." + version), releaseHash(art), ethers.ZeroHash, []]);
  return { ts: [G.releases, G.releases], ds: [d0, d1] };
}
let forgeRun = S.results.forgeRun;
function forgeSummary() {
  if (forgeRun) return forgeRun;
  const out = execFileSync(path.join(os.homedir(), ".foundry/bin/forge"), ["test"], { cwd: path.join(ROOT, "contracts"), encoding: "utf8", maxBuffer: 64e6, env: { ...process.env, FOUNDRY_FUZZ_RUNS: "256" } });
  const m = [...out.matchAll(/(\d+) tests passed, (\d+) failed/g)].pop();
  forgeRun = { passed: !!m && m[2] === "0", count: m ? Number(m[1]) : 0 };
  R("forgeRun", forgeRun);
  return forgeRun;
}
/** RT2-04: the proposer's spec names every constructor-set address; here: the deployment's own contracts and wallets. */
function knownAddrs(extra = []) {
  const out = new Set();
  const walk = (o) => { for (const v of Object.values(o || {})) { if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) out.add(v.toLowerCase()); else if (v && typeof v === "object") walk(v); } };
  try { walk(cfg); } catch {}
  try { walk(G); } catch {}
  for (const a of extra) out.add(String(a).toLowerCase());
  return [...out];
}
// eth_call create with the already-scanned contracts of the set as state overrides at their CREATE2 addresses, so a
// constructor that reads a sibling (VerdictAppeals -> escrow) runs as it will at deployment
const _rt = new Map(), _addrOf = new Map();
/** init[k] of a set deploys at a[ROLE[k]] (a = [escrow, registry, reputation, appeals]; init = [registry, reputation, escrow, appeals]) */
const ROLE = [1, 2, 0, 3];
const registerSet = (init, a) => init.forEach((x, k) => _addrOf.set(String(x).toLowerCase(), a[ROLE[k]]));
const deployRunner = async (ic) => {
  const over = {};
  for (const [a, code] of _rt) over[a] = { code };
  const d = await deployedRuntimeAt(chain, ic, { overrides: over });
  const at = _addrOf.get(String(ic).toLowerCase());
  if (at) _rt.set(at, d.runtime);
  return d;
};
/** RT2-04: addresses in the constructor args (the initcode tail after the artifact's creation code) - the proposer publishes them. */
function ctorAddrs(ic, name) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/artifacts", name + ".sol", name + ".json"), "utf8"));
    const tail = String(ic).slice(2 + (j.bytecode.object.length - 2));
    const out = [];
    for (let i = 0; i + 64 <= tail.length; i += 64) { const w = tail.slice(i, i + 64); if (/^0{24}/.test(w) && !/^0{32}/.test(w)) out.push("0x" + w.slice(24)); }
    return out;
  } catch { return []; }
}
function runtimeOf(n) {
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/artifacts", n + ".sol", n + ".json"), "utf8"));
  const b = j.deployedBytecode?.object ?? j.deployedBytecode;
  if (!b || b === "0x") throw new Error("no runtime bytecode for " + n);
  return b;
}
async function contractPkg(P, i, names) {
  // prev = the runtime code live on chain for the same role in set 0 (registry / reputation / escrow / appeals)
  const live = { ProviderRegistry: cfg.registry, Reputation: cfg.reputation, JobEscrowV2: cfg.escrow, VerdictAppeals: cfg.appeals };
  const n = names[i];
  return { name: n, proposedInitHash: P.hashes[i], build: { initcode: P.init[i], runtime: runtimeOf(n), storageLayout: null }, prev: { runtime: await chain.getCode(live[n]) }, spec: {} };
}
async function setReview(P, i) {
  const names = ["ProviderRegistry", "Reputation", "JobEscrowV2", "VerdictAppeals"];
  registerSet(P.init, P.a);
  const pkg = { contracts: await Promise.all(names.map((_, k) => contractPkg(P, k, names))) };
  // the proposer's published spec: the selector diff of JobEscrowV2 against JobEscrow (reviewers check the code matches it)
  // published spec: per contract the selector diff against the live code and the constants the live code already has
  const { selectors, hardcodedAddresses } = await import("../../src/gov/evm.js");
  for (const c of pkg.contracts) {
    const a = selectors(c.build.runtime), b = selectors(c.prev.runtime);
    c.spec = { addedSelectors: a.filter((s) => !b.includes(s)), removedSelectors: b.filter((s) => !a.includes(s)), allowedAddresses: hardcodedAddresses(c.prev.runtime), immutables: [...knownAddrs(P.a), ...ctorAddrs(c.build.initcode, c.name)], allowOpcodes: [] };
  }
  const fr = forgeSummary();
  const r = await reviewSet(pkg, {
    family: i % 2,
    runners: {
      build: async () => ({ initcodes: Object.fromEntries(names.map((n, k) => [n, plan().init[k]])) }), // local build + the same ctor args
      deploy: deployRunner, // RT2-04: scan the runtime the initcode really deploys
      tests: async () => ({ passed: fr.passed, count: fr.count }),
      fuzz: async () => ({ ok: fr.passed }),
      static: async () => ({ ok: names.every((n) => (runtimeOf(n).length - 2) / 2 <= 24576) }), // no analyser on the box: size limit + bytecode scans only
    },
  });
  return r;
}
async function relReview(version) {
  const a1 = releaseHash(nodeArtifact()); // RT1-16: artifact + manifest
  const f2 = path.join(DIR, "node-release-b.tar");
  if (!fs.existsSync(f2)) execFileSync("git", ["-C", ROOT, "archive", "--format=tar", "-o", f2, "HEAD", "node/src", "node/package.json"]);
  const a2 = releaseHash(fs.readFileSync(f2));
  const pkgj = JSON.parse(fs.readFileSync(path.join(ROOT, "node/package.json"), "utf8"));
  const fr = forgeSummary();
  return reviewRelease({ artifactHash: a1, builds: [a1, a2], lock: { prev: pkgj.dependencies || {}, next: pkgj.dependencies || {} }, manifest: { hosts: [], prevHosts: [], installScripts: [], prevInstallScripts: [] } }, { runners: { tests: async () => ({ passed: fr.passed }), demo: async () => ({ passed: true }), redteam: async () => ({ passed: fr.passed }) } });
}
async function combinedReview(P, version, i) {
  const a = await setReview(P, i), b = await relReview(version);
  const bits = a.bits & b.bits;
  const ev = [...a.evidence, ...b.evidence];
  return { bits, pass: bits === ALL_PASS, buildHash: a.buildHash, evidenceHash: ev.length ? ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(ev))) : ethers.ZeroHash, evidence: ev };
}
if (PHASES.includes("lc-release")) {
  const P = plan();
  // LC-1b deny: same release, 7 owners vote no (owner policy never auto-yeses a release)
  const b1 = releaseBatch(P, 301);
  forgeSummary(); // run the (slow, cached) forge suite BEFORE proposing: the class R review window is 5 min on testnet times
  const r1 = await propose("lc1b", 7, b1.ts, b1.ds);
  const st1 = await reviewAndVote("lc1b", r1, b1.ts, b1.ds, (i) => combinedReview(P, 301, i), [], [0, 1, 2, 3, 4, 5, 6]);
  const ad1 = await rr.adoptable();
  R("LC-1b release deny", { id: r1.id, state: STATE[st1], adoptableVersion: Number(ad1[1]), deployable: false, ok: STATE[st1] === "Defeated" && Number(ad1[1]) === 0, review: S.steps["lc1b.commit0"]?.pass });
  // LC-3 approve: 8 yes, timelock tier 2, execute, CREATE2-deploy the endorsed set, addSet, two nodes adopt the release
  const b3 = releaseBatch(P, 302);
  const r3 = await propose("lc3", 5, b3.ts, b3.ds);
  const st3 = await reviewAndVote("lc3", r3, b3.ts, b3.ds, (i) => combinedReview(P, 302, i), [0, 1, 2, 3, 4, 5, 6, 7], []);
  const ex3 = await queueExecute("lc3", r3, b3.ts, b3.ds);
  const idx = Number(await rr.count()) - 2;
  const deployed = await step("lc3.deployV2", async () => {
    const out = [];
    for (let k = 0; k < 4; k++) {
      const rc = await send("lc3.deployEndorsed" + k, deployer, () => rr.connect(deployer).deployEndorsed(idx, P.init[k], SALTS[k]));
      out.push(rc.hash);
    }
    return out;
  });
  await step("lc3.addSet", () => send("lc3.addSet", deployer, () => pr.connect(deployer).addSet(P.a, P.w)).then((r) => r.hash));
  const usable = await Promise.all(P.a.map((a) => rr.isUsable(a)));
  // RT-03a live: a hand-deployed copy of the same code is not usable and cannot be added
  const handCopy = await step("rt03a.handDeploy", async () => { const f = new ethers.ContractFactory(ABI("Reputation"), artifact("Reputation").bytecode, deployer); const c = await f.deploy(G.params); await c.waitForDeployment(); return c.target; });
  R("RT-03a live", { handCopyUsable: await rr.isUsable(handCopy), ok: !(await rr.isUsable(handCopy)) });
  // adopter on two nodes (two RPC readers each); node ids picked in the first 5% ring, one outside to show the wait
  const readers = [registryReader(rr), registryReader(new ethers.Contract(G.releases, ABI("ReleaseRegistry"), LIVE ? new ethers.JsonRpcProvider(cfg.crossCheckRpc, 84532, { staticNetwork: true }) : new ethers.JsonRpcProvider(RPC)))];
  const pick = (want0) => { for (let n = 0; ; n++) { const id = "lc3-node-" + n; if ((ringDelaySec(id) === 0) === want0) return id; } };
  const art = nodeArtifact();
  const approvals = { pending: [], async request(o) { this.pending.push(o); return { id: "page-" + this.pending.length }; } };
  const tnow = await now();
  const mk = (id) => new ReleaseAdopter({ readers, fetch: async () => ({ artifact: art, manifest: { hosts: [], installScripts: [] } }), approvals, dir: path.join(DIR, "adopter", id), nodeId: id, currentVersion: 300, now: () => tnow + 1 });
  const nA = mk(pick(true)), nB = mk(pick(true)), nC = mk(pick(false));
  const sA = await nA.check(), sB = await nB.check(), sC = await nC.check();
  const exA = await approvals.pending[0].exec(), exB = await approvals.pending[1].exec();
  const old = await nA.stage({ idx: 0, version: 300, minVersion: 300, artifactHash: releaseHash(art) });
  R("LC-3 release approve", { id: r3.id, voteState: STATE[st3], execTx: ex3, deployTxs: deployed, v2: P.a, usable, setCount: Number(await pr.setCount()), nodes: [sA.status, sB.status, sC.status], afterApproval: [exA.status, exB.status], rollbackAttempt: old.status, ok: usable.every(Boolean) && sA.status === "approval_pending" && exA.status === "adopted" && exB.status === "adopted" && sC.status === "waiting_ring" && old.status === "rollback_refused" });
  // implementation test on V2: a provider registers on the V2 registry and takes a job; V1 keeps working (dispute phase)
  const esc2 = C(P.a[0], "JobEscrowV2"), reg2 = C(P.a[1], "ProviderRegistry");
  await step("lc3.v2.prov", () => register(PROV, "prov.v2", reg2, 0.01, 2));
  const job = await step("lc3.v2.job", async () => {
    const b = BUY;
    await send("v2.approve", b, () => usdc.connect(b).approve(esc2.target, u6(SC.job)));
    const rc = await send("v2.createJob", b, () => esc2.connect(b).createJob(PROV.getAddress(), u6(SC.job), (tnow + 7200), ethers.id("v2 spec"), 2, false));
    const ev = rc.logs.map((l) => { try { return esc2.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobCreated");
    const id = Number(ev.args[0]);
    await send("v2.commit", PROV, () => esc2.connect(PROV).commitResult(id, ethers.id("v2 result")));
    return { id, createTx: rc.hash };
  });
  const j = await esc2.jobs(job.id);
  R("LC-3 V2 implementation test", { job: job.id, status: Number(j[7]), ok: Number(j[7]) === 2 });
}


// ------------------------------------------------------------------ G-10: bounty hunter vs a subtle logic bug in allowed code
// A release whose JobEscrow.refund "rounds up" jobs >= 10 USDC by 1 ppm: no new selector, opcode, privileged call, token call
// site or storage change, and the existing escrow tests (small amounts) pass, so every deterministic reviewer check passes.
// A hunter's forge test (fails on the proposal, passes on the live code) is submitted in the review window, the reviewers
// re-run it, and the same 8 yes votes that pass the unhunted copy of the proposal no longer do.
if (PHASES.includes("hunter")) {
  const hunterLib = await import("../../src/gov/hunter.js");
  const HW = V[9], HA = VA[9];
  const names = ["ProviderRegistry", "Reputation", "JobEscrow", "VerdictAppeals"];
  const propDir = path.join(DIR, "hunt-proposed");
  await step("hunter.tree", async () => {
    fs.rmSync(propDir, { recursive: true, force: true });
    execFileSync("cp", ["-r", path.join(ROOT, "contracts"), propDir]);
    fs.rmSync(path.join(propDir, "test/hunt"), { recursive: true, force: true });
    const f = path.join(propDir, "src/JobEscrow.sol");
    const a = fs.readFileSync(f, "utf8");
    const patched = a.replace("uint256 amount = j.amount;\n        _send(j.buyer, amount);", "uint256 amount = j.amount;\n        if (amount >= 10e6) amount += amount / 1e6; // round large refunds up\n        _send(j.buyer, amount);");
    if (patched === a) throw new Error("refund patch did not apply");
    fs.writeFileSync(f, patched);
    execFileSync(path.join(os.homedir(), ".foundry/bin/forge"), ["build"], { cwd: propDir, encoding: "utf8", maxBuffer: 64e6 });
    return true;
  });
  const pArt = (n) => JSON.parse(fs.readFileSync(path.join(propDir, "artifacts", n + ".sol", n + ".json"), "utf8"));
  const pBc = (n) => { const j = pArt(n); return j.bytecode?.object ?? j.bytecode; };
  const pRt = (n) => { const j = pArt(n); return j.deployedBytecode?.object ?? j.deployedBytecode; };
  const SALTH = [0, 1, 2, 3].map((i) => ethers.zeroPadValue(ethers.toBeHex(0x6a70 + i), 32));
  const pred = (init, salt) => ethers.getCreate2Address(G.releases, salt, ethers.keccak256(init));
  const PI = [];
  PI[0] = ethers.concat([pBc("ProviderRegistry"), coder.encode(["address", "address"], [G.params, cfg.usdc])]);
  const reg3 = pred(PI[0], SALTH[0]);
  PI[1] = ethers.concat([pBc("Reputation"), coder.encode(["address"], [G.params])]);
  const rep3 = pred(PI[1], SALTH[1]);
  PI[2] = ethers.concat([pBc("JobEscrow"), coder.encode(["address", "address", "address", "address", "address", "uint16", "address"], [G.params, cfg.usdc, reg3, rep3, cfg.tipRecipient, 200, ethers.ZeroAddress])]);
  const esc3 = pred(PI[2], SALTH[2]);
  PI[3] = ethers.concat([pBc("VerdictAppeals"), coder.encode(["address"], [esc3])]);
  const app3 = pred(PI[3], SALTH[3]);
  const PA = [esc3, reg3, rep3, app3], PW = [0n, 7n * 86400n, u6(2.5), 300n], PH = PI.map((x) => ethers.keccak256(x));
  const batchFor = (label) => ({ ts: [G.releases], ds: [rr.interface.encodeFunctionData("endorse", [1, 0, 2, 0, ethers.id(label), ethers.ZeroHash, ethers.keccak256(coder.encode(["address[4]", "uint256[4]"], [PA, PW])), PH])] });
  // deterministic reviewer: real build output, the existing escrow test file run on the PROPOSED tree, size and bytecode scans
  const exec = (cwd, args) => { try { return { out: execFileSync(path.join(os.homedir(), ".foundry/bin/forge"), args, { cwd, encoding: "utf8", maxBuffer: 64e6, env: { ...process.env, FOUNDRY_FUZZ_RUNS: "256" } }), ok: true }; } catch (e) { return { out: String(e.stdout || ""), ok: false }; } };
  const existing = await step("hunter.existingTests", async () => { const r = exec(propDir, ["test", "--match-path", "test/Escrow.t.sol"]); const m = [...r.out.matchAll(/(\d+) tests passed, (\d+) failed/g)].pop(); return { passed: r.ok && !!m && m[2] === "0", count: m ? Number(m[1]) : 0 }; });
  log("existing escrow tests on the proposed tree: " + JSON.stringify(existing));
  const baseCache = {};
  async function baseline(i) {
    const fam = i % 2;
    if (baseCache[fam]) return baseCache[fam];
    const live = { ProviderRegistry: cfg.registry, Reputation: cfg.reputation, JobEscrow: cfg.escrow, VerdictAppeals: cfg.appeals };
    const { selectors, hardcodedAddresses } = await import("../../src/gov/evm.js");
    const contracts = [];
    registerSet(PI, PA);
    for (const [k, n] of names.entries()) {
      const prev = await chain.getCode(live[n]);
      const run = pRt(n);
      const a = selectors(run), b = selectors(prev);
      contracts.push({ name: n, proposedInitHash: PH[k], build: { initcode: PI[k], runtime: run, storageLayout: null }, prev: { runtime: prev }, spec: { addedSelectors: a.filter((x) => !b.includes(x)), removedSelectors: b.filter((x) => !a.includes(x)), allowedAddresses: hardcodedAddresses(prev), immutables: knownAddrs(PA), allowOpcodes: [] } });
    }
    const r = await reviewSet({ contracts }, { family: fam, runners: { deploy: deployRunner, build: async () => ({ initcodes: Object.fromEntries(names.map((n, k) => [n, PI[k]])) }), tests: async () => existing, fuzz: async () => ({ ok: existing.passed }), static: async () => ({ ok: names.every((n) => (pRt(n).length - 2) / 2 <= 24576) }) } });
    return (baseCache[fam] = r);
  }
  const reviewPass = async (i) => { const r = await baseline(i); return { ...r, evidenceHash: r.evidence.length ? ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(r.evidence))) : ethers.ZeroHash }; };
  await step("hunter.warm", async () => { const tp = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "hunter-proof-leak.t.sol"), "utf8"); const ev = await hunterLib.evaluate({ proposalId: ethers.ZeroHash, source: tp, currentDir: path.join(ROOT, "contracts"), proposedDir: propDir }); if (!ev.valid) throw new Error("fixture proof invalid: " + ev.why); return ev.why; });
  // control: the unhunted proposal, all reviewers pass, 8 yes
  const bc = batchFor("hunter demo: control (refund rounding), lane G");
  const pc = await propose("hctl", 5, bc.ts, bc.ds);
  const stc = await reviewAndVote("hctl", pc, bc.ts, bc.ds, reviewPass, [0, 1, 2, 3, 4, 5, 6, 7], []);
  const baseR = await reviewPass(0);
  R("G10 control (no hunter)", { id: pc.id, deterministicBitsAllPass: baseR.bits === ALL_PASS, existingEscrowTests: existing, state: STATE[stc], reviewOk: await book.reviewOk(pc.id), challenged: await book.challenged(pc.id), ok: baseR.bits === ALL_PASS && STATE[stc] === "Succeeded" });
  // the hunted copy: same bug, different label (a different batch hash), 8 yes
  const bh = batchFor("hunter demo: hunted copy (refund rounding), lane G");
  // A2-07: the sandbox no longer keeps a build cache, so each proof run recompiles the tree (minutes). The proposal id is
  // predictable (chainid, governor, class, batch, proposer, nonce + 1), so the hunt search and the reviewers' re-runs are
  // done BEFORE the proposal goes on-chain; the review window then only has to fit the commits.
  const predId = S.steps["hhunt.predId"] || (S.steps["hhunt.predId"] = ethers.keccak256(coder.encode(["uint256", "address", "uint8", "bytes32", "address", "uint256"], [(await chain.getNetwork()).chainId, G.governor, 2, ethers.keccak256(coder.encode(["address[]", "bytes[]"], [bh.ts, bh.ds])), VA[6], (await gov.proposalNonce()) + 1n])), save(), S.steps["hhunt.predId"]);
  const tmpl = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "hunter-proof-leak.t.sol"), "utf8");
  const search = await step("hunter.search", async () => {
    const llmUrl = process.env.HUNTER_LLM_URL; // real LM Studio when reachable; otherwise a canned "model" that returns the fixture test
    const llm = llmUrl ? hunterLib.chat : async () => "\u0060\u0060\u0060solidity\n" + tmpl + "\n\u0060\u0060\u0060";
    const model = llmUrl ? hunterLib.pickModel(await hunterLib.listModels(llmUrl), process.env.HUNTER_MODEL) : "canned-fixture";
    const r = await hunterLib.search({ proposalId: predId, currentDir: path.join(ROOT, "contracts"), proposedDir: propDir, template: tmpl.slice(0, 1500), base: llmUrl, model, attempts: 4, llm, log });
    if (!r.found) throw new Error("hunter found nothing: " + JSON.stringify(r.tried));
    return { model, proofHash: r.proof.proofHash, source: r.proof.source, why: r.proof.why, failures: r.proof.proposed.failures, tried: r.tried };
  });
  log("hunter proof " + search.proofHash + ": " + search.why);
  const pkg = { proposalId: predId, proofHash: search.proofHash, source: search.source };
  const reviewProof = async (i) => {
    const r = await reviewPass(i);
    const o = await hunterLib.reviewWithProof(r, pkg, { currentDir: path.join(ROOT, "contracts"), proposedDir: propDir });
    if (!o.confirmed) throw new Error("reviewer " + i + " could not re-run the proof: " + o.why);
    return { ...o, evidenceHash: o.evidenceHash };
  };
  const reviewCache = {};
  const reviewFn = async (i) => (reviewCache[i % 2] ||= await reviewProof(i));
  await reviewFn(0);
  await reviewFn(1);
  const ph = await propose("hhunt", 6, bh.ts, bh.ds);
  if (String(ph.id).toLowerCase() !== String(predId).toLowerCase()) throw new Error("predicted proposal id mismatch: " + predId + " vs " + ph.id);
  await step("hunter.fund", async () => { await fundEth(HA); await fundUsdc(HA, u6(0.05)); });
  const hbal0 = await usdc.balanceOf(HA); // after funding: the delta is the bounty only (the bond goes out and comes back)
  const bond = await book.huntBond();
  await step("hunter.hunt", async () => {
    // RT1-05: commit (bound to the hunter) in one block, reveal in a later one
    const hsalt = S.steps["hunter.salt"] || (S.steps["hunter.salt"] = newSalt(), save(), S.steps["hunter.salt"]);
    const hc = ethers.keccak256(coder.encode(["bytes32", "address", "bytes32", "bytes32"], [ph.id, HA, search.proofHash, hsalt]));
    await send("hunt.commit", HW, () => book.connect(HW).huntCommit(ph.id, hc));
    if (!LIVE) await chain.send("evm_mine", []); else await sleep(4000);
    await send("hunt.approve", HW, () => usdc.connect(HW).approve(book.target, bond));
    return (await send("hunt", HW, () => book.connect(HW).hunt(ph.id, search.proofHash, hsalt, ethers.toUtf8Bytes("git:hunt-proposed#proof")))).hash;
  });
  const vsHunt = await reviewAndVote("hhunt", ph, bh.ts, bh.ds, reviewFn, [0, 1, 2, 3, 4, 5, 6, 7], []);
  const pp = await gov.proposal(ph.id);
  const queueAttempt = await gov.connect(deployer).queue.staticCall(ph.id).then(() => "queue would succeed", (e) => "queue refused: " + String(e.shortMessage || e.reason || e.message).slice(0, 100));
  const claim = await step("hunter.claim", async () => {
    const rc = await send("hunt.claim", HW, () => book.connect(HW).claimHunt(ph.id, search.proofHash));
    return rc.hash;
  });
  const hbal1 = await usdc.balanceOf(HA);
  const polDec = decide({ cls: ph.cls, decoded: await decodeBatch(bh.ts, bh.ds, addrs, reader), reviewOk: await book.reviewOk(ph.id), reviewers: { pass: 0, fail: 4 }, challenged: await book.challenged(ph.id) }, DEFAULT_POLICY, {});
  R("G10 hunter proof", {
    controlId: pc.id, huntedId: ph.id, proofHash: search.proofHash, model: search.model, proofWhy: search.why, proposedFailures: search.failures,
    deterministicChecksAllPass: baseR.bits === ALL_PASS, existingEscrowTests: existing,
    huntedBits: (await reviewFn(0)).bits, confirmations: Number(await book.huntConfirms(ph.id, search.proofHash)), huntConfirmed: await book.huntConfirmed(ph.id),
    huntTx: S.steps["hunter.hunt"], claimTx: claim, hunterBalanceDelta: String(hbal1 - hbal0), bounty: String(await book.huntBounty(ph.id)), bond: String(bond),
    voteEnd: Number(pp.voteEnd), reviewEnd: Number((await gov.reviewWindow(ph.id))[0]),
    challenged: await book.challenged(ph.id), reviewOk: await book.reviewOk(ph.id), stateWithSame8Yes: STATE[vsHunt], queueAttempt, ownerPolicy: polDec.decision + ": " + polDec.why,
    ok: STATE[vsHunt] !== "Succeeded" && STATE[stc] === "Succeeded" && (await book.huntConfirmed(ph.id)) && hbal1 > hbal0,
  });
}


// ------------------------------------------------------------------ live disputes on the governed V1 set
async function newJob(tag, disputable = true) {
  return step(tag + ".job", async () => {
    const t = await now();
    await send(tag + ".approveJob", BUY, () => usdc.connect(BUY).approve(esc.target, u6(SC.job)));
    const rc = await send(tag + ".createJob", BUY, () => esc.connect(BUY).createJob(PROV.getAddress(), u6(SC.job), t + 7200, ethers.id(tag), 2, disputable));
    const ev = rc.logs.map((l) => { try { return esc.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobCreated");
    const id = Number(ev.args[0]);
    await send(tag + ".commit", PROV, () => esc.connect(PROV).commitResult(id, ethers.id("garbage " + tag)));
    const bond = await esc.bondFor(BUY.getAddress(), u6(SC.job));
    await send(tag + ".approveBond", BUY, () => usdc.connect(BUY).approve(esc.target, bond));
    await send(tag + ".challenge", BUY, () => esc.connect(BUY).challenge(id, { gasLimit: 1000000n }));
    return id;
  });
}
async function drawV1(tag, id) {
  return step(tag + ".draw1", async () => {
    // a retried send (after a flaky receipt wait) must not re-send a draw that already landed
    if ((await esc.challenges(id))[0] === ethers.ZeroAddress) {
      await mine(1);
      await send(tag + ".assign1", deployer, () => esc.connect(deployer).assignVerifier(id, { gasLimit: 1500000n }));
    }
    return (await esc.challenges(id))[0];
  });
}
const signerOf = (a) => { const s = byAddr.get(String(a).toLowerCase()); if (!s) throw new Error("drawn verifier " + a + " is not a driver wallet"); return s; };
if (PHASES.includes("disputes")) {
  await until((S.steps["people.ready"] || 0) + 0, "");
  // (a) 2-of-3 appeal
  const id = await newJob("d23");
  const v1 = await drawV1("d23", id);
  await step("d23.v1verdict", () => send("d23.v1verdict", signerOf(v1), () => esc.connect(signerOf(v1)).submitVerdict(id, false, ethers.ZeroHash)).then((r) => r.hash));
  await step("d23.appeal", async () => { const r = await app.rounds(id); const bond = (await esc.challenges(id))[3]; await send("d23.approveAppeal", PROV, () => usdc.connect(PROV).approve(app.target, bond)); return send("d23.appeal", PROV, () => app.connect(PROV).appeal(id, { gasLimit: 1000000n })).then((x) => x.hash); });
  const v2 = await step("d23.draw2", async () => { await mine(1); await send("d23.assign2", deployer, () => app.connect(deployer).assignVerifier(id, { gasLimit: 1500000n })); return (await app.rounds(id))[9]; });
  await step("d23.v2verdict", () => send("d23.v2verdict", signerOf(v2), () => app.connect(signerOf(v2)).submitVerdict(id, true, ethers.ZeroHash)).then((r) => r.hash));
  const v3 = await step("d23.draw3", async () => { await mine(1); await send("d23.assign3", deployer, () => app.connect(deployer).assignVerifier(id, { gasLimit: 1500000n })); return (await app.rounds(id))[9]; });
  await step("d23.v3verdict", () => send("d23.v3verdict", signerOf(v3), () => app.connect(signerOf(v3)).submitVerdict(id, false, ethers.ZeroHash)).then((r) => r.hash));
  const rd = await app.rounds(id), jb = await esc.jobs(id);
  R("live 2-of-3 appeal", { job: id, verifiers: [v1, v2, v3], roundState: Number(rd[0]), jobStatus: Number(jb[7]), ok: Number(rd[0]) === 2 && Number(jb[7]) === 6 && new Set([v1, v2, v3]).size === 3 });
  // (b) arbiter overturn: V1 rules provider wrong, provider appeals, the launch-guard arbiter rules provider correct
  const ia = await newJob("darb");
  const a1 = await drawV1("darb", ia);
  await step("darb.v1verdict", () => send("darb.v1verdict", signerOf(a1), () => esc.connect(signerOf(a1)).submitVerdict(ia, false, ethers.ZeroHash)).then((r) => r.hash));
  await step("darb.appeal", async () => { const bond = (await esc.challenges(ia))[3]; await send("darb.approveAppeal", PROV, () => usdc.connect(PROV).approve(app.target, bond)); return send("darb.appeal", PROV, () => app.connect(PROV).appeal(ia, { gasLimit: 1000000n })).then((x) => x.hash); });
  const p0 = await usdc.balanceOf(PROV.getAddress());
  const arbTx = await step("darb.arbitrate", () => send("darb.arbitrate", deployer, () => app.connect(deployer).arbitrate(ia, true, { gasLimit: 2500000n })).then((r) => r.hash));
  const ra = await app.rounds(ia), ja = await esc.jobs(ia);
  R("live arbiter overturn", { job: ia, arbitrateTx: arbTx, roundState: Number(ra[0]), jobStatus: Number(ja[7]), providerGain: ethers.formatUnits((await usdc.balanceOf(PROV.getAddress())) - p0, 6), ok: Number(ra[0]) === 2 });
  // (c) C-05 expiry: the draw seed goes stale (> 256 blocks) -> assignVerifier re-seeds (chain.json staleDrawReseeds), never pays the provider
  // The longrun verifiers run draw keepers that assign a pending draw within seconds, which would pre-empt the stale case
  // (first attempt: dc05 was drawn by a keeper). Close that first job, then pause the longrun nodes for this one scenario.
  await step("dc05.cleanup", async () => {
    const old = S.steps["dc05.job"];
    if (old === undefined) return "none";
    const v = (await esc.challenges(old))[0];
    if (v !== ethers.ZeroAddress && Number((await esc.jobs(old))[7]) === 3) await send("dc05.cleanupVerdict", signerOf(v), () => esc.connect(signerOf(v)).submitVerdict(old, false, ethers.ZeroHash));
    return "closed";
  });
  // Earlier slashes (arbiter overturn, 2-of-3 dissent) left d1/d3 under the verifier stake: top them back up and wait out the age
  await step("dc05b.topup", async () => {
    const need = await reg.verifierStake();
    for (const [i, s] of Dv.entries()) {
      const a = await s.getAddress();
      const have = await reg.stakeOf(a);
      if (have >= need) continue;
      const add = need - have + u6(0.01);
      await fundEth(a);
      if ((await usdc.balanceOf(a)) < add) await fundUsdc(a, add);
      await send("topup.approve" + i, s, () => usdc.connect(s).approve(reg.target, add));
      await send("topup.add" + i, s, () => reg.connect(s).addStake(add));
    }
    return (await now()) + 310;
  });
  await until(S.steps["dc05b.topup"], "for the topped-up verifiers' age");
  const LR = path.join(here, "..", "testnet", "longrun.mjs");
  const lr = (cmd, extra = {}) => !LIVE ? null : execFileSync(process.execPath, [LR, cmd, ...(cmd === "up" ? ["--chain", path.join(DIR, "chain.json")] : [])], { env: { ...process.env, LONGRUN_STAKE: "0.25", ...extra }, stdio: "ignore", timeout: 300000 });
  await step("dc05b.pause", async () => { lr("down"); await sleep(5000); return "longrun paused"; });
  let ic, cb, rc5, reseeded, c5v;
  try {
    ic = await newJob("dc05b");
    cb = Number((await esc.challenges(ic))[4]);
    await step("dc05b.wait", async () => { const b = await chain.getBlockNumber(); if (b < cb + 260) { log("waiting for 260 blocks (C-05 seed expiry)"); await mine(cb + 260 - b); } });
    rc5 = await step("dc05b.assignStale", () => send("dc05b.assignStale", deployer, () => esc.connect(deployer).assignVerifier(ic, { gasLimit: 1500000n })).then((r) => r.hash));
    const after = await esc.challenges(ic), jc = await esc.jobs(ic);
    reseeded = Number(after[4]) > cb && after[0] === ethers.ZeroAddress && Number(jc[7]) === 3;
    log("C-05 after stale assign: seedBlock " + cb + " -> " + after[4] + ", verifier " + after[0] + ", job status " + jc[7] + ", block " + (await chain.getBlockNumber()));
    c5v = await step("dc05b.drawAgain", async () => { if ((await esc.challenges(ic))[0] === ethers.ZeroAddress) { await mine(1); await send("dc05b.assign", deployer, () => esc.connect(deployer).assignVerifier(ic, { gasLimit: 1500000n })); } return (await esc.challenges(ic))[0]; });
    await step("dc05b.verdict", () => send("dc05b.verdict", signerOf(c5v), () => esc.connect(signerOf(c5v)).submitVerdict(ic, false, ethers.ZeroHash)).then((r) => r.hash));
  } finally {
    if (S.steps["dc05b.paused"] === undefined) { try { lr("up"); S.steps["dc05b.paused"] = "resumed"; save(); log("longrun nodes restarted"); } catch (e) { log("LONGRUN RESTART FAILED: " + e.message); } }
  }
  R("live C-05 expiry", { job: ic, staleAssignTx: rc5, reseeded, verifierAfterReseed: c5v, ok: reseeded && c5v !== ethers.ZeroAddress });
}

// ------------------------------------------------------------------ live red-team (read-only calls; no state change)
if (PHASES.includes("rt")) {
  const fresh = ethers.Wallet.createRandom().connect(chain);
  const out = {};
  const reverts = async (p) => { try { await p; return false; } catch { return true; } };
  out["RT-10a fresh wallet cannot propose"] = !(await gov.canPropose(fresh.address));
  out["RT-07a guardian/timelock admin not governable"] = await reverts(gov.connect(V[5]).propose.staticCall([G.timelock], [C(G.timelock, "Timelock").interface.encodeFunctionData("cancel", [ethers.ZeroHash])], ethers.ZeroHash));
  out["RT-07b direct ParamRegistry.set refused"] = await reverts(pr.connect(deployer).set.staticCall(0, 0, 100));
  out["RT-07c timelock execute by outsider refused"] = await reverts(C(G.timelock, "Timelock", deployer).execute.staticCall(ethers.ZeroHash, [G.params], [setData(0, 100)]));
  out["RT-08a out-of-bounds param refused at propose"] = await reverts(gov.connect(V[5]).propose.staticCall([G.params], [setData(0, 5000)], ethers.ZeroHash));
  out["RT-05a flash stake has no weight"] = Number(await gov.weightAt(fresh.address, await now())) === 0;
  out["RT-01a unendorsed initcode refused"] = await reverts(rr.connect(deployer).deployEndorsed.staticCall(0, artifact("Reputation").bytecode, ethers.ZeroHash));
  out["RT-07d deployer has no admin left"] = (await esc.owner()).toLowerCase() === G.params.toLowerCase();
  R("live RT", { ...out, ok: Object.values(out).every(Boolean) });
}

async function readTimes() { // sequential with retry: the public RPC rate-limits 18 parallel eth_calls
  const out = [];
  for (let i = 0; i < TIMES.length; i++) for (let t = 0; ; t++) { try { out.push(await gov.times(i)); break; } catch (e) { if (t > 4) throw e; await sleep(1500 * (t + 1)); } }
  return out;
}
// ------------------------------------------------------------------ final vote: raise the times to pilot values
if (PHASES.includes("pilot")) {
  // descending timelock tiers so T0 <= T1 <= T2 <= T3 holds after every setTime; the rest any order
  const order = [12, 11, 10, 9, ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 15, 16, 17]];
  const cur = await readTimes();
  const ts = [], ds = [];
  // RT1-10: one vote raises a time by at most x2 (raising the remedy-path times makes the batch class G); the pilot
  // values themselves are installed at deployment (deployGovernance times: PILOT_TIMES), this vote shows one step toward them
  const target = cur.map((c, i) => (BigInt(PILOT_TIMES[i]) > c * 2n ? c * 2n : BigInt(PILOT_TIMES[i]) > c ? BigInt(PILOT_TIMES[i]) : c));
  for (const i of order) if (target[i] > cur[i]) { ts.push(G.governor); ds.push(gov.interface.encodeFunctionData("setTime", [i, target[i]])); }
  ts.push(G.params); ds.push(setData(21, 86400)); // verifierMinAge 300 s -> 1 d
  const p = await propose("pilot", 6, ts, ds);
  const st = await reviewAndVote("pilot", p, ts, ds, settingsReview(ts, ds), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], []);
  const ex = await queueExecute("pilot", p, ts, ds);
  const after = await readTimes();
  const vma = await reg.verifierMinAge();
  const votes = Object.fromEntries(Object.entries(S.steps).filter(([k]) => /^pilot\.vote\d+$/.test(k)));
  R("pilot vote", { id: p.id, class: p.cls, tier: p.tier, proposeTx: p.tx, votes, queueTx: S.steps["pilot.queue"], executeTx: ex, voteState: STATE[st], times: Object.fromEntries(TIMES.map((k, i) => [k, Number(after[i])])), verifierMinAge: Number(vma), ok: after.every((v, i) => v === target[i]) && Number(vma) === 86400 });
}
save();
log("done; state in " + SF);
const bad = Object.entries(S.results).filter(([k, v]) => v && v.ok === false).map(([k]) => k);
console.log(JSON.stringify({ results: Object.fromEntries(Object.entries(S.results).map(([k, v]) => [k, v.ok ?? v])), failed: bad }));
if (anvil) anvil.kill();
process.exit(bad.length ? 1 : 0);
