#!/usr/bin/env node
// Rehearsal of the REAL broadcast path (mainnet-deploy.mjs --broadcast, Core + Governance) against a LOCAL anvil fork of
// Base. Nothing is sent to mainnet: the fork only reads mainnet state. Creates a real Safe v1.4.1 (2-of-3, anvil test
// keys) with the canonical factory, checks every refusal (no confirm, no COD_ALLOW_MAINNET, EOA as Safe, bad sentinel,
// unfunded deployer, existing chain.json), broadcasts, runs the post-deploy verification (mainnet-deploy.mjs --verify and
// safe.mjs verify), checks that the Safe is the veto-only guardian / arbiter and owns nothing, that the sentinel can
// pause, that the deployer has no powers, and that a dispute with 3 verifiers works under the current rules.
// Removes networks/base after.
//   node scripts/mainnet-broadcast-rehearsal.mjs
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", ".."), PORT = 18977, RPC = `http://127.0.0.1:${PORT}`;
if (fs.existsSync(REPO + "/networks/base")) { console.error("networks/base exists (real mainnet set?); refusing to run the rehearsal"); process.exit(1); }
const tip = Number(await new ethers.JsonRpcProvider("https://mainnet.base.org", 8453, { staticNetwork: true }).send("eth_blockNumber", []));
const anvil = spawn(path.join(process.env.FOUNDRY_BIN || path.join(process.env.HOME || "", ".foundry", "bin"), "anvil"), ["--fork-url", "https://mainnet.base.org", "--fork-block-number", String(tip - 5), "--chain-id", "8453", "--port", String(PORT), "--silent"], { stdio: "ignore" });
let pass = 0, fail = 0;
const out = (m) => console.log(m);
const check = (c, m) => { if (c) { pass++; out("  ok - " + m); } else { fail++; out("  FAIL - " + m); } };
const reason = (e) => e.reason || e.shortMessage || e.message;
const rev = async (call) => call.then(() => "ok").catch(reason);
try {
  let p; for (let i = 0; i < 120; i++) { try { p = new ethers.JsonRpcProvider(RPC, 8453, { staticNetwork: true }); await p.getBlockNumber(); break; } catch { p = null; await new Promise((r) => setTimeout(r, 500)); } }
  if (!p) throw new Error("no fork");
  check(Number((await p.getNetwork()).chainId) === 8453 && RPC.startsWith("http://127.0.0.1"), `local anvil fork of Base mainnet at block ${await p.getBlockNumber()} (nothing sent to mainnet)`);
  // anvil default mnemonic accounts (public test keys)
  const mn = "test test test test test test test test test test test junk";
  const W = [0, 1, 2, 3, 4].map((i) => ethers.HDNodeWallet.fromPhrase(mn, undefined, `m/44'/60'/0'/0/${i}`).connect(p));
  // Real Safe v1.4.1 on the fork: proxy factory + L2 singleton (canonical Base addresses).
  const FACT = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", SING = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762", FALLBACK = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
  check((await p.getCode(FACT)).length > 2 && (await p.getCode(SING)).length > 2, "canonical Safe v1.4.1 factory + L2 singleton present on the fork");
  const safeI = new ethers.Interface(["function setup(address[],uint256,address,bytes,address,address,uint256,address)"]);
  const init = safeI.encodeFunctionData("setup", [[W[1].address, W[2].address, W[3].address], 2, ethers.ZeroAddress, "0x", FALLBACK, ethers.ZeroAddress, 0, ethers.ZeroAddress]);
  const fact = new ethers.Contract(FACT, ["function createProxyWithNonce(address,bytes,uint256) returns (address)", "event ProxyCreation(address indexed proxy, address singleton)"], W[0]);
  const rc = await (await fact.createProxyWithNonce(SING, init, Date.now())).wait();
  const safe = rc.logs.map((l) => { try { return fact.interface.parseLog(l); } catch { return null; } }).find(Boolean).args.proxy;
  out(`Safe on fork: ${safe}`);
  const dep = ethers.Wallet.createRandom(); await p.send("anvil_setBalance", [dep.address, ethers.toBeHex(ethers.parseEther("0.005"))]);
  out(`fresh deployer ${dep.address} funded with 0.005 ETH (fork only)`);
  const sentinel = W[4].address;
  const base = { ...process.env, COD_DEPLOYER_KEY: dep.privateKey, BASE_RPC_URL: RPC };
  delete base.COD_MAINNET_CONFIRM; delete base.COD_ALLOW_MAINNET;
  const run = (extra, e = base) => { try { return { ok: true, o: execFileSync("node", ["scripts/mainnet-deploy.mjs", "--broadcast", "--rpc", RPC, ...extra], { cwd: REPO + "/node", env: e, encoding: "utf8", stdio: "pipe" }) }; } catch (x) { return { ok: false, o: String(x.stderr || x.message).trim().split("\n")[0].slice(0, 300) }; } };
  const TESTNET_TIP = "0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3";
  const args = ["--safe", safe, "--sentinel", sentinel, "--tip", safe]; // the fork's Safe stands in for the mainnet 2-of-3 Safe (tip wallet)
  let r = run(args);
  check(!r.ok && /COD_MAINNET_CONFIRM/.test(r.o), "refuses without COD_MAINNET_CONFIRM: " + r.o);
  r = run(args, { ...base, COD_MAINNET_CONFIRM: "deploy-base-mainnet" });
  check(!r.ok && /COD_ALLOW_MAINNET/.test(r.o), "refuses without COD_ALLOW_MAINNET=8453: " + r.o);
  const envC = { ...base, COD_MAINNET_CONFIRM: "deploy-base-mainnet", COD_ALLOW_MAINNET: "8453" };
  r = run(["--safe", W[1].address, "--sentinel", sentinel, "--tip", safe], envC);
  check(!r.ok && /not a deployed Safe/.test(r.o), "refuses an EOA as --safe: " + r.o);
  r = run(["--safe", safe, "--sentinel", "nope", "--tip", safe], envC);
  check(!r.ok && /--sentinel must be an address/.test(r.o), "refuses a bad --sentinel: " + r.o);
  r = run(["--safe", safe, "--sentinel", sentinel, "--sequencer-feed", W[1].address, "--tip", safe], envC);
  check(!r.ok && /sequencer-feed must be the Base mainnet feed/.test(r.o), "refuses a sequencer feed other than the real Base feed: " + r.o);
  // --tip is required and must be a valid, non-zero, non-testnet address
  r = run(["--safe", safe, "--sentinel", sentinel], envC);
  check(!r.ok && /--tip <address> is required/.test(r.o), "refuses a missing --tip: " + r.o);
  r = run(["--safe", safe, "--sentinel", sentinel, "--tip"], envC);
  check(!r.ok && /--tip needs an address/.test(r.o), "refuses --tip without a value: " + r.o);
  r = run(["--safe", safe, "--sentinel", sentinel, "--tip", "nope"], envC);
  check(!r.ok && /not a valid Ethereum address/.test(r.o), "refuses a bad --tip: " + r.o);
  r = run(["--safe", safe, "--sentinel", sentinel, "--tip", ethers.ZeroAddress], envC);
  check(!r.ok && /zero address/.test(r.o), "refuses the zero address as --tip: " + r.o);
  r = run(["--safe", safe, "--sentinel", sentinel, "--tip", TESTNET_TIP], envC);
  check(!r.ok && /testnet tip wallet/.test(r.o), "refuses the Base Sepolia testnet tip wallet as --tip: " + r.o);
  r = run(["--safe", safe, "--sentinel", sentinel, "--tip", TESTNET_TIP.toLowerCase()], envC);
  check(!r.ok && /testnet tip wallet/.test(r.o), "refuses the testnet tip wallet (lowercase) as --tip: " + r.o);
  const poor = ethers.Wallet.createRandom();
  r = run(args, { ...envC, COD_DEPLOYER_KEY: poor.privateKey });
  check(!r.ok && /fund at least/.test(r.o), "refuses an unfunded deployer: " + r.o);
  check(!fs.existsSync(REPO + "/networks/base"), "no networks/base written by the refused runs");
  r = run(args, envC);
  check(r.ok, "BROADCAST (fork) of Core + Governance" + (r.ok ? "" : ": " + r.o));
  if (!r.ok) throw new Error("broadcast failed");
  const cj = JSON.parse(fs.readFileSync(REPO + "/networks/base/chain.json", "utf8"));
  const g = cj.governance || {};
  out(`chain.json: chainId ${cj.chainId} registry ${cj.registry} escrow ${cj.escrow} governor ${g.governor} params ${g.params} safe ${cj.safe} sentinel ${cj.sentinel}`);
  check(String(cj.tipRecipient).toLowerCase() === safe.toLowerCase(), `chain.json records tipRecipient = --tip (${cj.tipRecipient})`);
  check(!!g.governor && !!g.timelock && !!g.params && !!g.releases && !!g.book && !!g.snapshot, "chain.json records the governance stack");
  check(!fs.existsSync(REPO + "/networks/base/safe-accept-ownership.json"), "no Safe accept-ownership batch (ParamRegistry adopted the set during the deploy)");
  const vf = JSON.parse(fs.readFileSync(REPO + "/networks/base/mainnet-verify.json", "utf8"));
  check(vf.ok && vf.checks.every((c) => c.ok), `broadcast wrote mainnet-verify.json: ok=${vf.ok} (${vf.checks.filter((c) => c.ok).length}/${vf.checks.length})`);
  check(/Post-deploy verification PASSED/.test(r.o), "broadcast printed post-deploy verification PASSED");
  const spent = ethers.parseEther("0.005") - (await p.getBalance(dep.address));
  out(`deployer ETH spent: ${ethers.formatEther(spent)} of 0.005`);
  r = run(args, envC);
  check(!r.ok && /already exists/.test(r.o), "refuses a second run while networks/base/chain.json exists: " + r.o);
  const vrun = (...a) => { try { return { code: 0, o: execFileSync(...a) }; } catch (e) { return { code: e.status, o: String(e.stdout || "") }; } };
  const v1 = vrun("node", ["scripts/mainnet-deploy.mjs", "--verify", "--rpc", RPC], { cwd: REPO + "/node", encoding: "utf8" });
  check(v1.code === 0 && /VERIFY PASSED/.test(v1.o), `mainnet-deploy.mjs --verify: ${(v1.o.match(/ok - /g) || []).length} ok, ${(v1.o.match(/FAIL/g) || []).length} fail`);
  const v2 = vrun("node", ["scripts/safe.mjs", "verify", "--network", "base", "--rpc", RPC], { cwd: REPO + "/node", encoding: "utf8" });
  let vj = {}; try { vj = JSON.parse(v2.o); } catch {}
  check(v2.code === 0 && vj.ok === true && vj.governance === true, `safe.mjs verify: ok=${vj.ok} governance=${vj.governance} owner=${vj.owner}`);

  // Roles
  const esc = new ethers.Contract(cj.escrow, ["function owner() view returns (address)", "function setLimits(uint256,uint256,uint256)", "function setPaused(bool)", "function arbiter() view returns (address)", "function paused() view returns (bool)", "function createJob(address,uint256,uint256,bytes32,uint8,bool) returns (uint256)", "function maxJobAmount() view returns (uint256)"], p);
  const gov = new ethers.Contract(g.governor, ["function guardian() view returns (address)", "function veto(bytes32)", "function renounce()"], p);
  const pr = new ethers.Contract(g.params, ["function pause()", "function sentinel() view returns (address)", "function unpause()"], p);
  check((await esc.owner()).toLowerCase() === g.params.toLowerCase(), "JobEscrow owned by ParamRegistry, not the Safe");
  check((await gov.guardian()).toLowerCase() === safe.toLowerCase(), "Safe is the guardian");
  check((await esc.arbiter()).toLowerCase() === safe.toLowerCase(), "Safe is the launch-guard arbiter");
  {
    const e2 = new ethers.Contract(cj.escrow, ["function tipRecipient() view returns (address)", "function slashSink() view returns (address)"], p);
    const gv = new ethers.Contract(g.governor, ["function tip() view returns (address)"], p);
    const bk = new ethers.Contract(g.book, ["function tip() view returns (address)"], p);
    const slots = { "JobEscrow.tipRecipient()": await e2.tipRecipient(), "JobEscrow.slashSink()": await e2.slashSink(), "Governor.tip()": await gv.tip(), "ReviewerBook.tip()": await bk.tip() };
    for (const [k, v] of Object.entries(slots)) check(v.toLowerCase() === safe.toLowerCase(), `${k} = --tip ${safe} (on-chain ${v})`);
    check(!Object.values(slots).some((v) => v.toLowerCase() === TESTNET_TIP.toLowerCase()), "no tip/slash slot points at the Base Sepolia testnet tip wallet");
  }
  let x = await rev(esc.connect(W[1]).setLimits.staticCall(100_000000n, 100_000000n, 20_000_000000n));
  check(x !== "ok", `a Safe signer cannot setLimits directly ("${x}")`);
  x = await rev(gov.connect(W[1]).veto.staticCall(ethers.ZeroHash));
  check(/not guardian/.test(x), `a single Safe signer is not the guardian ("${x}")`);
  await p.send("anvil_impersonateAccount", [safe]);
  x = await rev(gov.connect(await p.getSigner(safe)).veto.staticCall(ethers.ZeroHash));
  await p.send("anvil_stopImpersonatingAccount", [safe]);
  check(/not queued/.test(x), `the Safe itself passes the guardian gate ("${x}")`);
  x = await rev(esc.connect(new ethers.Wallet(dep.privateKey, p)).setPaused.staticCall(true));
  check(x !== "ok", `deployer cannot pause/own anything ("${x}")`);

  // Dispute smoke test under the current rules (3 verifiers, cover 2 x job + 2 x bond), on the broadcast set.
  const USDC = cj.usdc;
  const usdc = new ethers.Contract(USDC, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"], p);
  const fund = async (a, amt) => { const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [a, 9])); await p.send("anvil_setStorageAt", [USDC, slot, ethers.toBeHex(amt, 32)]); };
  const T = {};
  for (const k of ["buyer", "prov", "v1", "v2", "v3"]) { const w = ethers.Wallet.createRandom(); await p.send("anvil_setBalance", [w.address, ethers.toBeHex(ethers.parseEther("1"))]); await fund(w.address, 200_000000n); T[k] = new ethers.NonceManager(w.connect(p)); T[k].address = w.address; }
  const reg = new ethers.Contract(cj.registry, ["function register(bytes,string,uint256,uint256)", "function locked(address) view returns (uint256)", "function stakeOf(address) view returns (uint256)"], p);
  const E = new ethers.Contract(cj.escrow, ["function createJob(address,uint256,uint256,bytes32,uint8,bool) returns (uint256)", "function disputable(uint256) view returns (bool)", "function commitResult(uint256,bytes32)", "function challenge(uint256)", "function assignVerifier(uint256)", "function submitVerdict(uint256,bool,bytes32)", "function challenges(uint256) view returns (address verifier, uint64 verifyDeadline, uint8 attempts, uint128 bond, uint64 seedBlock, uint64 challengedAt, uint32 poolN, address prevVerifier)", "event JobCreated(uint256 indexed id, address indexed buyer, address indexed provider, uint256 amount, uint256 deadline, bytes32 specHash, uint16 tipBps, uint8 capBit)"], p);
  for (const [k, amt] of [["prov", 10_000000n], ["v1", 30_000000n], ["v2", 30_000000n], ["v3", 30_000000n]]) {
    await (await usdc.connect(T[k]).approve(cj.registry, amt)).wait();
    await (await reg.connect(T[k]).register(ethers.hexlify(ethers.randomBytes(38)), "cpu", amt, 8n)).wait();
  }
  await p.send("evm_increaseTime", [86401]); await p.send("evm_mine", []);
  await (await usdc.connect(T.buyer).approve(cj.escrow, ethers.MaxUint256)).wait();
  const now = async () => parseInt((await p.send("eth_getBlockByNumber", ["latest", false])).timestamp, 16); // raw: ethers caches blocks
  const jr = await (await E.connect(T.buyer).createJob(T.prov.address, 10_000000n, (await now()) + 3600, ethers.id("bad"), 3, false)).wait();
  const jid = jr.logs.map((l) => { try { return E.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobCreated").args.id;
  check(await E.disputable(jid), "10 USDC job is disputable with 3 aged verifiers holding >= 22 USDC");
  await (await E.connect(T.prov).commitResult(jid, ethers.id("bad"))).wait();
  await (await E.connect(T.buyer).challenge(jid)).wait();
  await p.send("evm_mine", []);
  await (await E.connect(T.buyer).assignVerifier(jid)).wait();
  const ch = await E.challenges(jid);
  const vk = ["v1", "v2", "v3"].find((k) => T[k].address.toLowerCase() === ch.verifier.toLowerCase());
  check(!!vk && (await reg.locked(ch.verifier)) === 22_000000n, "verifier drawn; 22 USDC cover locked");
  const bb = await usdc.balanceOf(T.buyer.address);
  await (await E.connect(T[vk]).submitVerdict(jid, false, ethers.ZeroHash)).wait();
  check((await usdc.balanceOf(T.buyer.address)) - bb === 11_000000n && (await reg.stakeOf(T.prov.address)) === 9_500000n, "verdict provider wrong: buyer +11 USDC, provider deposit 10 -> 9.5");
  x = await rev(E.connect(T.buyer).createJob.staticCall(T.prov.address, 50_000001n, (await now()) + 3600, ethers.id("x"), 3, false));
  check(x === "above launch limit", `50.000001 USDC job refused ("${x}")`);

  // Sentinel pause through ParamRegistry
  await (await pr.connect(W[4]).pause()).wait();
  x = await rev(E.connect(T.buyer).createJob.staticCall(T.prov.address, 1_000000n, (await now()) + 3600, ethers.id("x"), 3, false));
  check(x === "paused", `sentinel paused new jobs ("${x}")`);
  x = await rev(pr.connect(W[4]).pause.staticCall());
  check(x !== "ok", `sentinel cannot refresh its pause ("${x}")`);
  out(`\nBROADCAST REHEARSAL ${fail ? "FAILED" : "PASSED"}: ${pass} passed, ${fail} failed (local fork; nothing sent to mainnet)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  console.error("REHEARSAL ERROR: " + (e.stack || e.message || e));
  process.exitCode = 1;
} finally {
  anvil.kill("SIGTERM");
  fs.rmSync(REPO + "/networks/base", { recursive: true, force: true });
}
