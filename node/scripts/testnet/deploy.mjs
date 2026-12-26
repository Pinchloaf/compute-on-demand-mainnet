#!/usr/bin/env node
// Deploy a fresh Base Sepolia TESTNET set with the real deploy command (cod-node deploy --testnet), using the throwaway
// deployer keystore in $COD_TESTNET_DIR/deployer (key only goes to the child's env; never printed). Writes OUT (default
// $COD_TESTNET_DIR/deploy-<date>/chain.json). The deploy command itself refuses every chain except 31337 and 84532.
//   node scripts/testnet/deploy.mjs [--out FILE] [--verifier-stake 0.5] [--verifier-min-age 3600] [--arbiter ADDR|deployer|none] [--max-job 10]
// Lane C (C-02, Darren t252u D1/D4): verifierMinAge is non-zero on testnet too (default 1 h; 0 needs --allow-zero-min-age),
// the arbiter (launch guard backstop; on testnet the deployer) is set right after the deploy, and jobs are capped per job
// (soft launch: --max-job USDC, also the session-hold cap).
// C-16: --sequencer-feed mock (default: deploy MockSequencerFeed, owned by the deployer, because Base Sepolia has no official
// L2 Sequencer Uptime Feed) | none | <address>. Base mainnet's feed is 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433 (docs.chain.link).
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "..", "src", "cli.js");
const DIR = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
const RPC = process.env.RPC || "https://sepolia.base.org";
const a = process.argv.slice(2);
const flag = (k, d) => { const i = a.indexOf("--" + k); return i < 0 ? d : a[i + 1]; };
const minAge = Number(flag("verifier-min-age", "3600"));
if (!(minAge > 0) && !a.includes("--allow-zero-min-age")) throw new Error("C-02: --verifier-min-age must be > 0 (a Sybil could register verifier wallets right before a challenge); pass --allow-zero-min-age to override");
const maxJob = String(flag("max-job", "10"));
const out = path.resolve(flag("out", path.join(DIR, "deploy-" + new Date().toISOString().slice(0, 10), "chain.json")));
const chain = new ethers.JsonRpcProvider(RPC, 84532, { staticNetwork: true });
if (Number((await chain.getNetwork()).chainId) !== 84532) throw new Error("not Base Sepolia");
const w = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(path.join(DIR, "deployer", "keystore.json"), "utf8"), fs.readFileSync(path.join(DIR, "deployer", "password"), "utf8").trim());
const eth0 = await chain.getBalance(w.address);
console.error("deployer " + w.address + ": " + ethers.formatEther(eth0) + " ETH");
if (eth0 < ethers.parseEther("0.003")) throw new Error("deployer needs >= 0.003 test ETH");
const home = path.dirname(out);
fs.mkdirSync(home, { recursive: true });
const cfg = await new Promise((res, rej) => {
  const p = spawn(process.execPath, [CLI, "deploy", "--rpc", RPC, "--testnet", "--tip-bps", "200", "--verifier-stake", flag("verifier-stake", "0.5"), "--verifier-min-age", String(minAge), "--max-job", maxJob], { env: { ...process.env, COD_NODE_HOME: home, COD_DEPLOYER_KEY: w.privateKey } });
  let o = "", e = "";
  p.stdout.on("data", (d) => (o += d));
  p.stderr.on("data", (d) => (e += d));
  p.on("exit", (c) => (c === 0 ? res(JSON.parse(o)) : rej(new Error("deploy failed: " + e.slice(-2000)))));
});
// one local nonce counter for the post-deploy txs (back-to-back txs could reuse a cached nonce: seen on anvil)
const signer = new ethers.NonceManager(w.connect(chain));
cfg.verifierStakeUsdc = Number(flag("verifier-stake", "0.5"));
cfg.verifierMinAgeSec = minAge;
cfg.maxJobUsdc = Number(maxJob);
// D1 launch guard: the arbiter may overturn a verdict inside its appeal window (VerdictAppeals.arbitrate) while
// launchGuard is on. Testnet: the deployer; mainnet: the Safe.
const arbFlag = flag("arbiter", "deployer");
if (arbFlag !== "none") {
  const arbiter = arbFlag === "deployer" ? w.address : ethers.getAddress(arbFlag);
  const esc = new ethers.Contract(cfg.escrow, ["function setArbiter(address)", "function arbiter() view returns (address)"], signer);
  await (await esc.setArbiter(arbiter)).wait();
  cfg.arbiter = await esc.arbiter();
}
const seqFlag = flag("sequencer-feed", "mock");
if (seqFlag !== "none") {
  let feed = seqFlag;
  if (seqFlag === "mock") {
    const art = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "..", "contracts", "artifacts", "MockSequencerFeed.sol", "MockSequencerFeed.json"), "utf8"));
    const f = await new ethers.ContractFactory(art.abi, art.bytecode.object ?? art.bytecode, signer).deploy(w.address);
    await f.waitForDeployment();
    feed = await f.getAddress();
    cfg.sequencerFeedMock = true;
  }
  const esc2 = new ethers.Contract(cfg.escrow, ["function setSequencerFeed(address)", "function sequencerFeed() view returns (address)"], signer);
  await (await esc2.setSequencerFeed(ethers.getAddress(feed))).wait();
  cfg.sequencerFeed = await esc2.sequencerFeed();
}
fs.writeFileSync(out, JSON.stringify(cfg, null, 2));
const eth1 = await chain.getBalance(w.address);
console.log(JSON.stringify({ out, chainId: cfg.chainId, registry: cfg.registry, reputation: cfg.reputation, escrow: cfg.escrow, appeals: cfg.appeals, ratings: cfg.ratings, arbiter: cfg.arbiter, sequencerFeed: cfg.sequencerFeed, deployBlock: cfg.deployBlock, deployTxs: cfg.deployTxs, ethUsed: ethers.formatEther(eth0 - eth1), ethLeft: ethers.formatEther(eth1) }, null, 2));
