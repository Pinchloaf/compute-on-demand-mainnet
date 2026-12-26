// Live-network flow on Base Sepolia (real chain id 84532, real Circle test USDC) with real separate OS
// processes talking over libp2p:
//   starter node (bootstrap + circuit relay + dashboard + gas relayer)   cod-node starter --relayer
//   provider (CPU + mock-LLM compute)                                    cod-node mcp --worker
//   buyer agent driving the MCP tools over stdio                         cod-node mcp
//   fresh agent: start_earning -> earns -> spends                        cod-node mcp
// MODE=fork : RPC is an `anvil --fork-url https://sepolia.base.org` (USDC balances minted on the fork
//             through the real contract's masterMinter, impersonated; nothing touches the real chain)
// MODE=live : RPC is real Base Sepolia; the deployer needs test ETH, the buyer needs test USDC.
// TESTNET ONLY: the node refuses every chain except 31337 and 84532. No mainnet, no real funds.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { C, OPS, ROOT } from "../../src/shared.js";
import { TIP_ADDRESS, USDC } from "../../src/chain.js";
import { AgentWallet } from "../../src/wallet.js";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "..", "src", "cli.js");
const MODE = process.env.MODE || "fork";
const RPC = process.env.RPC || (MODE === "fork" ? "http://127.0.0.1:8546" : "https://sepolia.base.org");
const DIR = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
const RUN = path.join(DIR, MODE);
const LOGS = path.join(RUN, "logs");
const EXPLORER = "https://sepolia.basescan.org";
const REAL_USDC = USDC[84532];
const DUST = ethers.parseEther("0.00005");
// Testnet wallets hold ~1 USDC, so verifiers need a small deposit and no wait here (mainnet defaults: 5 USDC, 1 day).
const VERIFIER_STAKE = process.env.VERIFIER_STAKE || "0.5";
const VERIFIER_MIN_AGE = process.env.VERIFIER_MIN_AGE || "0";
const BUYER_USDC = Number(process.env.BUYER_USDC || 1); // fork: minted; live: must already hold it
// USE_CHAIN=FILE: run against an already deployed set (skip the deploy); EXTRA_BOOTSTRAP: also join a long-running network
// (scripts/testnet/longrun.mjs: starter + staked verifiers); DISPUTE=1: run the 2-of-3 appeal dispute section.
const USE_CHAIN = process.env.USE_CHAIN || "";
const EXTRA_BOOTSTRAP = process.env.EXTRA_BOOTSTRAP || "";
const DISPUTE = process.env.DISPUTE === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usd = (u) => Number(ethers.formatUnits(u, 6));
const report = { mode: MODE, rpc: RPC.replace(/\/\/[^/]*@/, "//***@"), startedAt: new Date().toISOString(), checks: [], txs: [], addresses: {} };
let n = 0;
const ok = (cond, msg) => {
  n += 1;
  report.checks.push({ n, ok: !!cond, msg });
  console.log(`  ${cond ? "ok" : "NOT OK"} ${n} - ${msg}`);
  if (!cond) throw new Error("FAILED: " + msg);
};
const section = (t) => console.log(`\n# ${t}`);
const link = (h) => `${EXPLORER}/tx/${h}`;
const tx = (label, hash) => hash && report.txs.push({ label, hash, url: MODE === "live" ? link(hash) : undefined });

fs.rmSync(LOGS, { recursive: true, force: true });
fs.mkdirSync(LOGS, { recursive: true });
const procs = [];
const cleanup = async () => {
  for (const p of procs.reverse()) try { p.kill("SIGTERM"); } catch {}
};
process.on("SIGINT", () => cleanup().then(() => process.exit(130)));

// ------------------------------------------------------------------ helpers
const chain = new ethers.JsonRpcProvider(RPC, 84532, { staticNetwork: true, pollingInterval: 1000 });
const rawRpc = (m, p = []) => chain.send(m, p);
const deployerKs = fs.readFileSync(path.join(DIR, "deployer", "keystore.json"), "utf8");
const deployerPw = fs.readFileSync(path.join(DIR, "deployer", "password"), "utf8").trim();
const deployerW = await ethers.Wallet.fromEncryptedJson(deployerKs, deployerPw); // never printed
const deployer = deployerW.connect(chain);
const A = JSON.parse(fs.readFileSync(path.join(DIR, "addresses.json"), "utf8"));
report.addresses = { deployerRelayer: deployer.address, provider: A.provider, buyer: A.buyer, tip: TIP_ADDRESS, usdc: REAL_USDC };

const usdcAbi = ["function balanceOf(address) view returns (uint256)", "function name() view returns (string)", "function version() view returns (string)", "function decimals() view returns (uint8)", "function masterMinter() view returns (address)", "function configureMinter(address,uint256) returns (bool)", "function mint(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function authorizationState(address,bytes32) view returns (bool)", "function DOMAIN_SEPARATOR() view returns (bytes32)", "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)", "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"];
const usdc = new ethers.Contract(REAL_USDC, usdcAbi, chain);
const bal = async (a) => usd(await usdc.balanceOf(a));

class Mcp {
  constructor(name, env) {
    this.name = name;
    this.id = 0;
    this.waiting = new Map();
    const args = [CLI, "mcp", ...(env.__WORKER ? ["--worker"] : [])];
    delete env.__WORKER;
    this.p = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(this.p);
    this.logf = fs.createWriteStream(path.join(LOGS, `${name}.log`));
    this.p.stderr.pipe(this.logf);
    readline.createInterface({ input: this.p.stdout }).on("line", (l) => {
      try {
        const m = JSON.parse(l);
        this.waiting.get(m.id)?.(m);
      } catch {}
    });
  }
  rpc(method, params, ms = 180000) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      const t = setTimeout(() => rej(new Error(`${this.name} ${method} timed out`)), ms);
      this.waiting.set(id, (m) => (clearTimeout(t), res(m)));
      this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async call(name, args = {}, ms) {
    const r = (await this.rpc("tools/call", { name, arguments: args }, ms)).result;
    if (r.isError) throw new Error(`${this.name}.${name}: ${r.content[0].text}`);
    return r.structuredContent;
  }
  async init() {
    await this.rpc("initialize", {});
    return this;
  }
}
// EIP-3009: the deployer signs a transferWithAuthorization (gasless for the signer) and submits it itself as the relayer.
async function fund3009(to, amountUsd) {
  const value = ethers.parseUnits(String(amountUsd), 6);
  const now = Math.floor(Date.now() / 1000);
  const nonce = ethers.hexlify(ethers.randomBytes(32));
  const domain = { name: await usdc.name(), version: await usdc.version(), chainId: 84532, verifyingContract: REAL_USDC };
  const types = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
  const sig = ethers.Signature.from(await deployerW.signTypedData(domain, types, { from: deployer.address, to, value, validAfter: 0, validBefore: now + 3600, nonce }));
  const r = await (await usdc.connect(deployer).transferWithAuthorization(deployer.address, to, value, 0, now + 3600, nonce, sig.v, sig.r, sig.s, { nonce: await chain.getTransactionCount(deployer.address, "latest") })).wait(); // explicit: anvil --fork answered a stale "pending" nonce right after the mint
  return { hash: r.hash, used: await usdc.authorizationState(deployer.address, nonce) };
}

const baseEnv = { ...process.env, COD_LAN: "1", COD_KEYSTORE_SCRYPT_N: "1024", COD_CHAIN_FILE: path.join(RUN, "chain.json") };
const nodeEnv = (role, extra = {}) => ({ ...baseEnv, COD_NODE_HOME: path.join(DIR, role), COD_WORKER_HOME: path.join(DIR, role, "worker"), COD_LISTEN: "/ip4/127.0.0.1/tcp/0", ...extra });

try {
  // ---------------------------------------------------------------- chain
  section(`Chain: ${MODE === "fork" ? "anvil fork of Base Sepolia" : "REAL Base Sepolia"}`);
  const net = await chain.getNetwork();
  ok(Number(net.chainId) === 84532, `chain id ${net.chainId} (Base Sepolia); mainnet guard on (cod-node refuses every chain except 31337 and 84532)`);
  const code = await chain.getCode(REAL_USDC);
  ok(code.length > 1000, `real Circle test USDC ${REAL_USDC} has code on this chain (name "${await usdc.name()}", version "${await usdc.version()}", ${await usdc.decimals()} decimals)`);
  if (MODE === "fork") {
    for (const a of [deployer.address]) await rawRpc("anvil_setBalance", [a, "0x" + ethers.parseEther("1").toString(16)]);
    const mm = await usdc.masterMinter();
    await rawRpc("anvil_setBalance", [mm, "0x" + ethers.parseEther("1").toString(16)]);
    await rawRpc("anvil_impersonateAccount", [mm]);
    const mmS = await chain.getSigner(mm);
    await (await usdc.connect(mmS).configureMinter(deployer.address, ethers.parseUnits("1000", 6))).wait();
    await rawRpc("anvil_stopImpersonatingAccount", [mm]);
    await (await usdc.connect(deployer).mint(deployer.address, ethers.parseUnits(String(BUYER_USDC), 6))).wait();
    const f = await fund3009(A.buyer, BUYER_USDC);
    tx("EIP-3009 transferWithAuthorization deployer -> buyer", f.hash);
    ok((await bal(A.buyer)) >= BUYER_USDC, `fork only: masterMinter (impersonated) made the deployer a minter on the REAL USDC contract, minted ${BUYER_USDC} test USDC to the deployer, then moved it to the buyer with a signed EIP-3009 transferWithAuthorization (accepted by the real USDC)`);
  }
  let ethStart = await chain.getBalance(deployer.address);
  console.log(`  deployer/relayer ${deployer.address}: ${ethers.formatEther(ethStart)} ETH`);
  if (MODE === "live") ok(ethStart > 0n, "deployer has test ETH");
  if (MODE === "live") {
    // The faucets sometimes drip ETH to the agent wallets; sweep it back to the deployer so those wallets stay at 0 ETH (gasless path under test).
    for (const role of ["provider", "buyer"]) {
      const w = new AgentWallet({ home: path.join(DIR, role, "wallet"), env: process.env });
      const bal0 = await chain.getBalance(A[role]);
      if (bal0 > 0n) {
        const s = await w.signer(chain);
        const fee = ethers.parseEther("0.00001"); // covers L2 gas + the L1 data fee; stays below the 0.00005 ETH direct-send threshold
        if (bal0 > fee) {
          const r = await (await s.sendTransaction({ to: deployer.address, value: bal0 - fee })).wait();
          tx(`sweep ${role} ETH -> deployer`, r.hash);
        }
      }
    }
    ethStart = await chain.getBalance(deployer.address);
    console.log(`  after sweeping faucet dust from agent wallets: deployer ${ethers.formatEther(ethStart)} ETH`);
  }
  if (MODE === "live" && (await bal(A.buyer)) < BUYER_USDC) {
    const need = ethers.parseUnits(String(BUYER_USDC), 6) - ethers.parseUnits(String(await bal(A.buyer)), 6);
    const f = await fund3009(A.buyer, ethers.formatUnits(need, 6));
    tx(`EIP-3009 transferWithAuthorization: ${ethers.formatUnits(need, 6)} test USDC deployer -> buyer`, f.hash);
    ok(f.used && (await bal(A.buyer)) >= BUYER_USDC - 1e-6, `buyer funded with ${ethers.formatUnits(need, 6)} real test USDC via a signed EIP-3009 transferWithAuthorization (authorization consumed on the real USDC)`);
  }
  if (MODE === "live") ok((await bal(A.buyer)) >= 0.02, `buyer holds ${await bal(A.buyer)} real test USDC`);

  // ---------------------------------------------------------------- deploy (real script)
  section(USE_CHAIN ? `Use the deployed set in ${USE_CHAIN}` : `Deploy with the real script: cod-node deploy --testnet --tip-bps 200 --verifier-stake ${VERIFIER_STAKE} --verifier-min-age ${VERIFIER_MIN_AGE}`);
  const dep = USE_CHAIN ? JSON.parse(fs.readFileSync(USE_CHAIN, "utf8")) : await new Promise((res, rej) => {
    const p = spawn(process.execPath, [CLI, "deploy", "--rpc", RPC, "--testnet", "--tip-bps", "200", "--verifier-stake", VERIFIER_STAKE, "--verifier-min-age", VERIFIER_MIN_AGE], { env: { ...nodeEnv("starter"), COD_DEPLOYER_KEY: deployerW.privateKey } });
    let o = "", e = "";
    p.stdout.on("data", (d) => (o += d));
    p.stderr.on("data", (d) => (e += d));
    p.on("exit", (c) => (c === 0 ? res(JSON.parse(o)) : rej(new Error("deploy failed: " + e))));
  });
  fs.mkdirSync(RUN, { recursive: true });
  fs.writeFileSync(path.join(RUN, "chain.json"), JSON.stringify(dep, null, 2));
  Object.assign(report.addresses, { registry: dep.registry, reputation: dep.reputation, escrow: dep.escrow });
  if (!USE_CHAIN) for (const [k, h] of Object.entries(dep.deployTxs || {})) tx(`deploy ${k}`, h);
  const cfg = dep;
  const escrow = new ethers.Contract(cfg.escrow, ["function tipRecipient() view returns (address)", "function tipBps() view returns (uint256)", "function MIN_TIP_BPS() view returns (uint256)", "function MAX_TIP_BPS() view returns (uint256)", "function tipsPaid() view returns (uint256)", "function arbiter() view returns (address)"], chain);
  const registry = new ethers.Contract(cfg.registry, ["function isActive(address) view returns (bool)", "function providerCount() view returns (uint256)", "function getProvider(address) view returns (tuple(bytes peerId,string meta,uint128 stake,uint64 registeredAt,bool active,uint64 unbondAt,uint128 unbonding,uint256 capsMask))"], chain);
  ok(dep.usdc === REAL_USDC && (await escrow.tipRecipient()) === TIP_ADDRESS && (await escrow.tipBps()) === 200n && (await escrow.MIN_TIP_BPS()) === 50n && (await escrow.MAX_TIP_BPS()) === 1000n, `registry ${dep.registry}, reputation ${dep.reputation}, escrow ${dep.escrow} deployed against the real USDC; tip 2% (floor 0.5%, cap 10%) -> ${TIP_ADDRESS}`);
  const wiring = new ethers.Contract(cfg.registry, ["function slasher() view returns (address)", "function verifierStake() view returns (uint256)", "function verifierMinAge() view returns (uint256)"], chain);
  const repW = new ethers.Contract(cfg.reputation, ["function writer() view returns (address)"], chain);
  const [sl, wr, vs, va] = [await wiring.slasher(), await repW.writer(), await wiring.verifierStake(), await wiring.verifierMinAge()];
  ok(sl === cfg.escrow && wr === cfg.escrow && vs === ethers.parseUnits(VERIFIER_STAKE, 6) && va === BigInt(VERIFIER_MIN_AGE), `registry.slasher and reputation.writer = escrow (set once); verifier deposit $${VERIFIER_STAKE}, min age ${VERIFIER_MIN_AGE}s`);
  const ethAfterDeploy = await chain.getBalance(deployer.address);
  report.deployGasEth = Number(ethers.formatEther(ethStart - ethAfterDeploy));
  console.log(`  deploy cost: ${report.deployGasEth} ETH`);

  // ---------------------------------------------------------------- nodes
  section("Nodes: starter + relay + relayer, provider (CPU + mock LLM), buyer agent (MCP)");
  const mocks = require(path.join(ROOT, "mock", "backends.cjs"));
  const m = await mocks.startMocks({ comfyPort: 0, lmPort: 0, whisperPort: 0 }); // mock AI backend (no GPU on the box)
  const mkRole = async (role, { allowed, backends, fresh = false }) => {
    const home = path.join(DIR, role);
    if (fresh) fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(path.join(home, "market.json"), { force: true });
    const env = nodeEnv(role);
    fs.mkdirSync(env.COD_WORKER_HOME, { recursive: true });
    C.write("config.json", { ...C.defaultConfig(), name: role, nvidiaSmi: "/nonexistent", backends }, env);
    const pf = path.join(home, "owner-passphrase");
    if (!fs.existsSync(pf)) fs.writeFileSync(pf, ethers.hexlify(ethers.randomBytes(12)), { mode: 0o600 });
    if (!C.read("consent.json", null, env)) OPS.approve(env, { ownerName: "Darren", passphrase: fs.readFileSync(pf, "utf8"), limits: { allowedJobTypes: allowed, minAskRatio: 0.5 } });
    return env;
  };
  const off = { comfyui: { enabled: false }, whisper: { enabled: false } };
  const provEnv = await mkRole("provider", { allowed: ["run_cpu_task", "llm_chat"], backends: { ...off, lmstudio: { enabled: true, url: m.urls.lmstudio, offerModels: ["qwen2.5-7b-instruct"] } } });
  const freshEnv = await mkRole("fresh", { allowed: ["run_cpu_task", "llm_chat"], backends: { ...off, lmstudio: { enabled: false } }, fresh: true });

  // starter (bootstrap + relay + dashboard + relayer = the deployer wallet; its key only goes to this child's env)
  const sEnv = { ...nodeEnv("starter"), COD_LISTEN: "/ip4/127.0.0.1/tcp/0", COD_RELAYER_KEY: deployerW.privateKey, ...(EXTRA_BOOTSTRAP ? { COD_BOOTSTRAP: EXTRA_BOOTSTRAP } : {}) };
  const starter = spawn(process.execPath, [CLI, "starter", "--port", "0", "--relayer"], { env: sEnv });
  procs.push(starter);
  const slog = fs.createWriteStream(path.join(LOGS, "starter.log"));
  starter.stderr.pipe(slog);
  starter.stdout.pipe(slog);
  let sout = "";
  starter.stdout.on("data", (d) => (sout += d));
  const startedAt = Date.now();
  while (!/Dashboard \(read-only\): http/.test(sout) || !/\/p2p\/\w+/.test(sout)) {
    if (Date.now() - startedAt > 60000) throw new Error("starter did not start: " + sout);
    await sleep(300);
  }
  const dash = sout.match(/Dashboard \(read-only\): (http:\/\/[^\s]+)/)[1];
  const bootAddr = sout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("/ip4/127.0.0.1/tcp/") && l.includes("/p2p/"));
  ok(dash && bootAddr && /Gas relayer on/.test(sout), `starter node up: bootstrap + circuit-relay v2 at ${bootAddr.replace(/\/p2p\/(\w{6})\w+/, "/p2p/$1…")}, dashboard ${dash} (read-only, localhost), gas relayer = deployer wallet`);
  const net2 = { COD_BOOTSTRAP: [bootAddr, EXTRA_BOOTSTRAP].filter(Boolean).join(","), COD_RELAYS: bootAddr, COD_RELAYER: bootAddr };

  const provider = await new Mcp("provider", { ...provEnv, ...net2, __WORKER: true }).init();
  const buyerEnv = nodeEnv("buyer", net2);
  const buyer = await new Mcp("buyer", buyerEnv).init();
  const fresh = await new Mcp("fresh", { ...freshEnv, ...net2 }).init();
  const sawProvider = async () => (await registry.isActive(A.provider).catch(() => false)) && (await registry.providerCount()) >= 1n;
  for (let i = 0; i < 90 && !(await sawProvider()); i++) await sleep(1000);
  ok(await sawProvider(), `provider ${A.provider} registered on-chain with 0 ETH in its wallet (signed registerWithSig, submitted by the relayer)`);
  if (DISPUTE && ((await chain.getBalance(A.provider)) >= DUST || (await chain.getBalance(A.buyer)) >= DUST)) console.log("  note: provider/buyer hold ETH from an earlier dispute run (disputes are paid in ETH); gasless check skipped");
  else ok((await chain.getBalance(A.provider)) < DUST && (await chain.getBalance(A.buyer)) < DUST, "provider and buyer wallets hold no usable ETH (< 0.00005, the direct-send threshold): every on-chain action of theirs is gasless (EIP-712 + USDC permit via the relayer)");

  // ---------------------------------------------------------------- buyer via MCP
  section("Buyer agent via MCP tools");
  const tools = (await buyer.rpc("tools/list", {})).result.tools.map((t) => t.name);
  ok(["market_quote", "run_job", "earnings_summary", "start_earning", "discover_providers"].every((t) => tools.includes(t)), `MCP server exposes ${tools.length} tools`);
  const ns = await buyer.call("network_status");
  const cpuArgs = { task: "sha256", input: "hello base sepolia" };
  let disc = [];
  for (let i = 0; i < 40 && !disc.length; i++) {
    disc = await buyer.call("discover_providers", { capability: "/cod/cpu" }).then((r) => r.providers || r).catch(() => []);
    if (!disc.length) await sleep(1500);
  }
  ok(Array.isArray(disc) && disc.some((p) => p.wallet === A.provider), `discover_providers /cod/cpu -> provider found over libp2p DHT, verified against the on-chain registry (stake $${disc[0]?.stakeUsd}, trusted ${disc[0]?.trusted})`);
  await sleep(6000); // let the gossip mesh form so bids/asks flow
  const q = await buyer.call("market_quote", { tool: "run_cpu_task", args: cpuArgs });
  console.log(`  market_quote: $${q.suggestedUsd} (${q.basis})`);
  ok(q.suggestedUsd > 0, `market_quote run_cpu_task: suggested $${q.suggestedUsd} (${q.basis}; list $${q.referenceUsd})`);
  const buyerUsdc0 = await bal(A.buyer), tip0 = await bal(TIP_ADDRESS), provUsdc0 = await bal(A.provider);
  const job = await buyer.call("run_job", { tool: "run_cpu_task", args: cpuArgs });
  if (job.status !== "Paid") console.log("  job result: " + JSON.stringify(job).slice(0, 900));
  tx("CPU job: createJobWithSig (relayed)", job.receipt?.txs?.create);
  tx("CPU job: commitResultWithSig (provider, relayed)", job.receipt?.txs?.commit);
  tx("CPU job: releaseWithSig (relayed)", job.receipt?.txs?.release);
  const expectSha = ethers.sha256(ethers.toUtf8Bytes(cpuArgs.input)).slice(2);
  ok(job.status === "Paid" && job.verified && job.result?.value?.sha256 === expectSha && job.provider.wallet === A.provider, `run_job run_cpu_task: bid -> provider accepted -> escrow locked $${job.receipt.priceUsd} (USDC permit signature accepted by the real USDC contract) -> result hash matches the on-chain commit and the buyer recomputed it -> released`);
  const tipDelta = (await bal(TIP_ADDRESS)) - tip0;
  const provDelta = (await bal(A.provider)) - provUsdc0;
  const spent = buyerUsdc0 - (await bal(A.buyer));
  ok(Math.abs(spent - job.receipt.priceUsd) < 1e-6 && Math.abs(tipDelta - job.receipt.lines[1].usd) < 1e-6 && Math.abs(provDelta - job.receipt.lines[0].usd) < 1e-6, `real USDC moved: buyer -$${spent}, provider +$${provDelta}, tip wallet ${TIP_ADDRESS} +$${tipDelta}`);
  const llmArgs = { messages: [{ role: "user", content: "Say hi from Base Sepolia" }], max_tokens: 32 };
  const lq = await buyer.call("market_quote", { tool: "llm_chat", args: llmArgs, model: "qwen2.5-7b-instruct" });
  // the long-running verifiers are CPU-only, so an llm_chat job has no capable verifier set (not disputable): hire it non-disputable
  const llm = await buyer.call("run_job", { tool: "llm_chat", args: llmArgs, model: "qwen2.5-7b-instruct", max_price_usd: lq.referenceUsd, disputable: false });
  tx("LLM job: createJobWithSig (relayed)", llm.receipt?.txs?.create);
  tx("LLM job: commitResultWithSig (provider, relayed)", llm.receipt?.txs?.commit);
  tx("LLM job: releaseWithSig (relayed)", llm.receipt?.txs?.release);
  ok(llm.status === "Paid" && llm.receipt.model === "qwen2.5-7b-instruct" && llm.receipt.receiptVerified, `run_job llm_chat (mock LM Studio, exact model pinned): Paid $${llm.receipt.priceUsd}, provider-signed receipt names ${llm.receipt.model}`);
  const es = await provider.call("earnings_summary");
  ok(es.earnedUsd > 0 && es.breakdown.jobsPaid >= 2, `provider earnings_summary: earned $${es.earnedUsd} from ${es.breakdown.jobsPaid} jobs, tips withheld $${es.tipsWithheldUsd}, balance $${es.balanceUsd}`);
  const bs = await buyer.call("earnings_summary");
  ok(bs.spentUsd > 0, `buyer earnings_summary: spent $${bs.spentUsd}, balance $${bs.balanceUsd}`);

  // ---------------------------------------------------------------- fresh agent
  if (process.env.SKIP_FRESH !== "1") { // SKIP_FRESH=1: reruns on a market the earlier fresh agents already priced (its ask is no longer the cheapest)
  section("Fresh agent: start_earning (zero -> earn -> spend), no ETH");
  const sE = await fresh.call("start_earning", {}, 240000);
  report.addresses.fresh = sE.wallet;
  ok(sE.status === "earning" && sE.walletCreated && sE.gas.ethBalance === 0 && /gasless/.test(sE.gas.mode) && (await registry.isActive(sE.wallet)), `start_earning (one call): wallet ${sE.wallet} created, 0 ETH -> registered on-chain through the relayer; asks ${Object.entries(sE.offers).map(([t, o]) => `${t} ${o.askRatio}x`).join(", ")}`);
  for (let i = 0; i < 30; i++) {
    const d = await buyer.call("discover_providers", { capability: "/cod/cpu" }).then((r) => r.providers || r).catch(() => []);
    if (d.some((p) => p.wallet === sE.wallet)) break;
    await sleep(1500);
  }
  await sleep(5000);
  // a fresh agent has no dispute deposit yet, so these jobs are non-disputable
  const f1 = await buyer.call("run_job", { tool: "run_cpu_task", args: { task: "sha256", input: "job for the fresh agent 1" }, disputable: false });
  const f2 = await buyer.call("run_job", { tool: "run_cpu_task", args: { task: "text_stats", input: "job for the fresh agent 2" }, disputable: false });
  for (const [i, j] of [f1, f2].entries()) for (const k of ["create", "commit", "release"]) tx(`fresh-agent job ${i + 1}: ${k}`, j.receipt?.txs?.[k]);
  ok(f1.status === "Paid" && f2.status === "Paid" && f1.provider.wallet === sE.wallet && f2.provider.wallet === sE.wallet, `buyer's 2 CPU bids were won by the fresh agent (cheaper ask), committed through the relayer and released`);
  const fe = await fresh.call("earnings_summary");
  ok(fe.earnedUsd > 0 && fe.ethBalance === 0, `fresh agent earnings_summary: earned $${fe.earnedUsd} from ${fe.breakdown.jobsPaid} jobs, balance $${fe.balanceUsd}, still 0 ETH`);
  const fq = await fresh.call("market_quote", { tool: "llm_chat", args: llmArgs, model: "qwen2.5-7b-instruct" });
  const fspend = await fresh.call("run_job", { tool: "llm_chat", args: llmArgs, model: "qwen2.5-7b-instruct", max_price_usd: fq.referenceUsd, disputable: false }, 240000);
  tx("fresh agent spends: createJobWithSig + permit (relayed)", fspend.receipt?.txs?.create);
  tx("fresh agent spends: release (relayed)", fspend.receipt?.txs?.release);
  const fe2 = await fresh.call("earnings_summary");
  ok(fspend.status === "Paid" && fspend.provider.wallet === A.provider && fe2.spentUsd > 0 && fe2.ethBalance === 0, `fresh agent spent its earnings on llm_chat from the provider ($${fspend.receipt.priceUsd}); net $${fe2.netUsd}; it never held ETH`);
  } // SKIP_FRESH

  // ---------------------------------------------------------------- dispute: 2-of-3 appeal (contract batch, H1)
  if (DISPUTE) {
    section("Dispute: false first verdict -> provider auto-appeal -> 2-of-3 (staked verifiers on the long-running network)");
    const E = new ethers.Contract(cfg.escrow, [
      "function challenges(uint256) view returns (address verifier,uint64 verifyDeadline,uint8 attempts,uint128 bond,uint64 seedBlock,uint64 challengedAt,uint32 poolN,address prevVerifier)",
      "function jobs(uint256) view returns (address buyer,address provider,uint128 amount,uint64 deadline,uint64 committedAt,uint16 tipBps,uint8 capBit,uint8 status,bytes32 specHash,bytes32 resultHash)",
      "function submitVerdict(uint256,bool,bytes32)", "function owner() view returns (address)", "function disputeWindow() view returns (uint64)", "function verifyWindow() view returns (uint64)", "function claimWindow() view returns (uint64)", "function challengeCooldown() view returns (uint64)", "function setWindows(uint64,uint64,uint64,uint64)", "function setDisputeParams(uint64,uint8)", "function appealWindow() view returns (uint64)",
    ], chain);
    const AP = new ethers.Contract(cfg.appeals, [
      "function rounds(uint256) view returns (uint8 state,uint8 stage,uint8 attempts,uint32 poolN,uint64 seedBlock,uint64 appealedAt,uint64 verifyDeadline,uint128 bond,address appellant,address verifier,address prevVerifier,address second)",
      "event Appealed(uint256 indexed id, address indexed appellant, uint256 bond)", "event VerifierDrawPending(uint256 indexed id, uint256 seedBlock, uint8 attempt)", "event VerifierAssigned(uint256 indexed id, address indexed verifier, uint256 verifyDeadline, uint8 attempt)",
      "event AppealVerdict(uint256 indexed id, uint8 stage, address indexed verifier, bool providerCorrect, bytes32 verifierResultHash)", "event AppealTiebreak(uint256 indexed id, address indexed first, address indexed second)",
      "event AppealResolved(uint256 indexed id, address indexed verifier, bool providerCorrect, bool overturned, uint256 slashed)", "event CoverReleased(uint256 indexed id, address indexed verifier)",
    ], chain);
    const R = new ethers.Contract(cfg.registry, ["function stakeOf(address) view returns (uint256)", "function freeStake(address) view returns (uint256)", "function register(bytes,string,uint256,uint256)"], chain);
    const U = new ethers.Contract(REAL_USDC, ["function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], chain);
    // the starter's relayer shares the deployer wallet, so a direct send can race it for a nonce: retry
    { const raw = deployer.sendTransaction.bind(deployer); deployer.sendTransaction = async (t) => { for (let i = 0; ; i++) { try { return await raw(t); } catch (e) { if (i >= 6 || !/nonce|replacement|underpriced/i.test(String(e.message))) throw e; await sleep(2500); } } }; }
    const REP = new ethers.Contract(cfg.reputation, ["function buyers(address) view returns (uint64,uint64,uint64)"], chain);
    // D: a script-controlled DISHONEST verifier (throwaway testnet key in a 0600 file, never printed)
    const dkf = path.join(DIR, "longrun", "dishonest.key");
    if (!fs.existsSync(dkf)) { fs.mkdirSync(path.dirname(dkf), { recursive: true }); fs.writeFileSync(dkf, ethers.Wallet.createRandom().privateKey, { mode: 0o600 }); }
    const D = new ethers.Wallet(fs.readFileSync(dkf, "utf8").trim(), chain);
    report.addresses.dishonestVerifier = D.address;
    if ((await R.stakeOf(D.address)) === 0n) {
      if ((await chain.getBalance(D.address)) < ethers.parseEther("0.0002")) tx("fund dishonest verifier ETH", (await (await deployer.sendTransaction({ to: D.address, value: ethers.parseEther("0.0004") })).wait()).hash);
      tx("fund dishonest verifier USDC", (await (await U.connect(deployer).transfer(D.address, ethers.parseUnits("1.2", 6))).wait()).hash);
      await (await U.connect(D).approve(cfg.registry, ethers.parseUnits("1", 6))).wait();
      tx("dishonest verifier registers (stake 1 USDC, CPU)", (await (await R.connect(D).register(ethers.hexlify(ethers.randomBytes(34)), "dishonest-test-verifier", ethers.parseUnits("1", 6), 1n << 3n)).wait()).hash);
    }
    // testnet only: short challenge cooldown so repeated test disputes are not rate-limited (owner = deployer)
    if ((await E.owner()).toLowerCase() === deployer.address.toLowerCase() && (await E.challengeCooldown()) > 60n) tx("owner: challenge cooldown 60 s (testnet)", (await (await E.connect(deployer).setWindows(await E.disputeWindow(), await E.verifyWindow(), await E.claimWindow(), 60)).wait()).hash);
    // testnet only: 5 min appeal window (the minimum) so verifier covers are released quickly between test disputes
    if ((await E.owner()).toLowerCase() === deployer.address.toLowerCase() && (await E.appealWindow()) > 300n) tx("owner: appeal window 5 min (testnet)", (await (await E.connect(deployer).setDisputeParams(300, 3)).wait()).hash);
    // the buyer (challenge) and the provider (appeal) pay dispute gas in ETH (audit #4 won't-fix)
    for (const a of [A.buyer, A.provider]) if ((await chain.getBalance(a)) < ethers.parseEther("0.0002")) tx("dispute gas ETH -> " + a.slice(0, 8), (await (await deployer.sendTransaction({ to: a, value: ethers.parseEther("0.0003") })).wait()).hash);
    // disputable jobs need the provider's free deposit >= providerDisputeStake (1 USDC): the provider wallet adds stake itself
    const pFreeNeed = ethers.parseUnits(process.env.DISPUTE_PROVIDER_FREE || "2.5", 6);
    const pFree0 = await R.freeStake(A.provider);
    if (pFree0 < pFreeNeed) {
      const add = pFreeNeed - pFree0;
      tx("provider deposit USDC (testnet funding)", (await (await U.connect(deployer).transfer(A.provider, add)).wait()).hash);
      const ps = await new AgentWallet({ home: path.join(DIR, "provider", "wallet"), env: process.env }).signer(chain);
      await (await U.connect(ps).approve(cfg.registry, add)).wait();
      const RS = new ethers.Contract(cfg.registry, ["function addStake(uint256)"], ps);
      tx("provider adds a $" + usd(add) + " dispute deposit (registry.addStake)", (await (await RS.addStake(add)).wait()).hash);
    }
    // the provider posts the appeal bond (>= the challenge bond) from its own USDC balance
    if ((await U.balanceOf(A.provider)) < ethers.parseUnits("0.1", 6)) tx("provider USDC for appeal bonds (testnet funding)", (await (await U.connect(deployer).transfer(A.provider, ethers.parseUnits("0.2", 6))).wait()).hash);
    const waitFor = async (fn, ms, step = 3000) => { for (const end = Date.now() + ms; Date.now() < end; ) { const v = await fn().catch(() => null); if (v) return v; await sleep(step); } return null; };
    let done = null;
    for (let attempt = 1; attempt <= Number(process.env.DISPUTE_TRIES || 8) && !done; attempt++) {
      // a fresh buyer wallet per attempt: providers refuse "serial frivolous challengers" (> 3 lost challenges) and the bond doubles per loss
      fs.rmSync(path.join(DIR, "dbuyer"), { recursive: true, force: true });
      const dbuy = await new Mcp("dbuyer" + attempt, nodeEnv("dbuyer", net2)).init();
      await dbuy.call("wallet_create", { owner_passphrase: ethers.hexlify(ethers.randomBytes(12)) });
      const dAddr = (await dbuy.call("wallet_address")).address;
      tx("dispute buyer " + attempt + ": ETH (gas) " + dAddr.slice(0, 8), (await (await deployer.sendTransaction({ to: dAddr, value: ethers.parseEther("0.0003") })).wait()).hash);
      tx("dispute buyer " + attempt + ": USDC " + dAddr.slice(0, 8), (await (await U.connect(deployer).transfer(dAddr, ethers.parseUnits("0.3", 6))).wait()).hash);
      const j = await dbuy.call("run_job", { tool: "run_cpu_task", args: { task: "sha256", input: "dispute test " + attempt + " " + Date.now() }, release: false, disputable: true });
      if (!j.jobId || Number((await E.jobs(BigInt(j.jobId))).status) !== 2) { console.log("  attempt " + attempt + ": job " + (j.jobId || "-") + " status " + j.status + " " + (j.code || j.error || "")); await sleep(5000); continue; }
      const id = BigInt(j.jobId);
      const ch = await dbuy.call("challenge_job", { job_id: String(id) });
      tx("dispute " + attempt + ": challenge job #" + id, ch.tx);
      const v1 = await waitFor(async () => { const c = await E.challenges(id); return c.verifier !== ethers.ZeroAddress ? c.verifier : null; }, 180000);
      if (!v1) { console.log("  attempt " + attempt + ": no verifier drawn (" + JSON.stringify(ch).slice(0, 200) + ")"); continue; }
      if (v1.toLowerCase() !== D.address.toLowerCase()) {
        const res = await waitFor(async () => (Number((await E.jobs(id)).status) === 6 ? true : null), 420000, 5000);
        console.log("  attempt " + attempt + ": first verifier " + v1 + " is an honest node" + (res ? " and ruled" : " (no ruling in time)") + "; next job");
        if (res) report.honestFirstVerdicts = (report.honestFirstVerdicts || 0) + 1;
        continue;
      }
      const dS0 = await R.stakeOf(D.address);
      const vt = await (await E.connect(D).submitVerdict(id, false, ethers.ZeroHash)).wait();
      tx("dispute " + attempt + ": dishonest V1 rules the honest job #" + id + " WRONG", vt.hash);
      const ap = await waitFor(async () => (Number((await AP.rounds(id)).state) >= 1 ? true : null), 240000);
      ok(ap, "provider node auto-appealed the false verdict on job #" + id + " (it posts the appeal bond and pays the gas in ETH)");
      const closed = ap && (await waitFor(async () => (Number((await AP.rounds(id)).state) === 2 ? true : null), 1200000, 5000));
      const evs = [];
      for (let from = Number(vt.blockNumber), head = await chain.getBlockNumber(); from <= head; from += 150) evs.push(...(await AP.queryFilter("*", from, Math.min(head, from + 149))).filter((e) => e.args && BigInt(e.args[0]) === id)); // public RPC: eth_getLogs limited to 200 blocks
      for (const e of evs) tx("dispute " + attempt + ": appeals." + e.eventName + (e.eventName === "AppealVerdict" ? " stage " + e.args[1] + " by " + e.args[2] + " providerCorrect=" + e.args[3] : e.eventName === "VerifierAssigned" ? " " + e.args[1] : ""), e.transactionHash);
      const votes = evs.filter((e) => e.eventName === "AppealVerdict");
      const resolved = evs.find((e) => e.eventName === "AppealResolved");
      ok(closed && votes.length === 2 && votes.every((v) => v.args[3] === true) && !!evs.find((e) => e.eventName === "AppealTiebreak") && resolved && resolved.args.overturned, "2-of-3: V2 " + (votes[0] && votes[0].args[2]) + " and V3 " + (votes[1] && votes[1].args[2]) + " re-ran the job and both ruled the provider correct; V1's false verdict was overturned");
      const dS1 = await R.stakeOf(D.address);
      ok(dS1 < dS0, "dishonest first verifier slashed $" + usd(dS0 - dS1) + " (its cover): appellant gets its bond + up to cover/2, the rest goes to the tip recipient");
      done = { jobId: String(id), attempts: attempt, slashedUsd: usd(dS0 - dS1), v2: votes[0] && votes[0].args[2], v3: votes[1] && votes[1].args[2] };
    }
    ok(done, "a dispute went through the 2-of-3 appeal path");
    report.dispute = done;
  }

  // ---------------------------------------------------------------- dashboard + totals
  section("Starter dashboard + totals");
  const st = await (await fetch(dash + "/api/state")).json();
  ok(st.chain.ok && st.peers.connected >= 3 && st.relayer.relayed >= (process.env.SKIP_FRESH === "1" ? 3 : 8), `dashboard /api/state: chain ${st.chain.network}, ${st.peers.connected} peers, relayer relayed ${st.relayer.relayed} signed txs (${JSON.stringify(st.relayer.byOp)})`);
  report.relayer = st.relayer;
  const ethEnd = await chain.getBalance(deployer.address);
  report.totalGasEth = Number(ethers.formatEther(ethStart - ethEnd));
  report.tipsPaidUsd = usd(await escrow.tipsPaid());
  console.log(`\n  total ETH spent by deployer/relayer: ${report.totalGasEth} (deploy ${report.deployGasEth}); tips paid to ${TIP_ADDRESS}: $${report.tipsPaidUsd}`);
  report.finishedAt = new Date().toISOString();
  report.passed = true;
  console.log(`\nTESTNET FLOW PASSED (${MODE}, ${n} checks)`);
} catch (e) {
  report.passed = false;
  report.error = e.message;
  console.error("\n" + e.stack);
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(RUN, "report.json"), JSON.stringify(report, null, 2));
  await cleanup();
  await sleep(500);
  process.exit(process.exitCode || 0);
}
