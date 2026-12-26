#!/usr/bin/env node
// Long-running Base Sepolia TESTNET helpers on the box: one starter (bootstrap + circuit relay, no relayer) and N staked
// verifier nodes (CPU only, owner ask floor 5x so they verify rather than sell). Throwaway testnet wallets; keys live
// only in each node's encrypted keystore (never printed). Mainnet is refused by cod-node itself.
//
//   node scripts/testnet/longrun.mjs up      [--chain FILE] [--n 3]   create/fund/register (first run), start (detached)
//   node scripts/testnet/longrun.mjs status
//   node scripts/testnet/longrun.mjs down
// Env: COD_TESTNET_DIR (default /workspace/cod-testnet), LONGRUN_DIR (default $COD_TESTNET_DIR/longrun)
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { C, OPS } from "../../src/shared.js";
import { USDC } from "../../src/chain.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "..", "src", "cli.js");
const DIR = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
const LR = process.env.LONGRUN_DIR || path.join(DIR, "longrun");
const args = process.argv.slice(2);
const cmd = args[0];
const flag = (k, d) => { const i = args.indexOf("--" + k); return i < 0 ? d : args[i + 1]; };
const N = Number(flag("n", 3));
const STARTER_PORT = Number(process.env.LONGRUN_STARTER_PORT || 4101);
const STAKE = process.env.LONGRUN_STAKE || "1";
const FUND_ETH = process.env.LONGRUN_FUND_ETH || "0.0004";
const FUND_USDC = process.env.LONGRUN_FUND_USDC || "1.2";
fs.mkdirSync(LR, { recursive: true });
const chainFile = path.resolve(flag("chain", path.join(LR, "chain.json")));
const pidFile = (name) => path.join(LR, name + ".pid");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const running = (name) => { try { const p = Number(fs.readFileSync(pidFile(name), "utf8")); return alive(p) ? p : 0; } catch { return 0; } };
const base = { ...process.env, COD_LAN: "1", COD_CHAIN_FILE: chainFile };

function startDetached(name, argv, env) {
  if (running(name)) return console.log(name + " already running (pid " + running(name) + ")");
  const out = fs.openSync(path.join(LR, name + ".log"), "a");
  const p = spawn(process.execPath, [CLI, ...argv], { env, detached: true, stdio: ["ignore", out, out] });
  p.unref();
  fs.writeFileSync(pidFile(name), String(p.pid));
  console.log("started " + name + " pid " + p.pid);
}
async function starterAddr() {
  const f = path.join(LR, "starter.log");
  for (let i = 0; i < 120; i++) {
    const s = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
    const m = s.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/ip4/127.0.0.1/tcp/" + STARTER_PORT + "/p2p/"));
    if (m.length) return m[m.length - 1];
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("starter address not found in starter.log");
}
const vEnv = (i, boot) => {
  const home = path.join(LR, "verifier" + i);
  return { ...base, COD_NODE_HOME: home, COD_WORKER_HOME: path.join(home, "worker"), COD_LISTEN: "/ip4/127.0.0.1/tcp/" + (STARTER_PORT + i), COD_BOOTSTRAP: boot, COD_RELAYS: boot };
};

if (cmd === "up") {
  if (!fs.existsSync(chainFile)) throw new Error("no chain file " + chainFile + " (pass --chain)");
  const cfg = JSON.parse(fs.readFileSync(chainFile, "utf8"));
  if (Number(cfg.chainId) !== 84532) throw new Error("longrun is for Base Sepolia (84532) only");
  if (path.dirname(chainFile) !== LR) fs.copyFileSync(chainFile, path.join(LR, "chain.json"));
  startDetached("starter", ["starter", "--port", String(STARTER_PORT + 100)], { ...base, COD_CHAIN_FILE: path.join(LR, "chain.json"), COD_NODE_HOME: path.join(LR, "starter"), COD_LISTEN: "/ip4/127.0.0.1/tcp/" + STARTER_PORT });
  const boot = await starterAddr();
  fs.writeFileSync(path.join(LR, "bootstrap.txt"), boot + "\n");
  console.log("bootstrap " + boot);
  const rpc = new ethers.JsonRpcProvider(cfg.rpcUrl || "https://sepolia.base.org", 84532, { staticNetwork: true });
  const ks = fs.readFileSync(path.join(DIR, "deployer", "keystore.json"), "utf8");
  const pw = fs.readFileSync(path.join(DIR, "deployer", "password"), "utf8").trim();
  const dep = (await ethers.Wallet.fromEncryptedJson(ks, pw)).connect(rpc); // never printed
  const usdc = new ethers.Contract(USDC[84532], ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"], dep);
  const reg = new ethers.Contract(cfg.registry, ["function stakeOf(address) view returns (uint256)"], rpc);
  for (let i = 1; i <= N; i++) {
    const name = "verifier" + i;
    const env = { ...vEnv(i, boot), COD_CHAIN_FILE: path.join(LR, "chain.json") };
    fs.mkdirSync(env.COD_WORKER_HOME, { recursive: true });
    const pf = path.join(env.COD_NODE_HOME, "owner-passphrase");
    if (!fs.existsSync(pf)) fs.writeFileSync(pf, ethers.hexlify(ethers.randomBytes(12)), { mode: 0o600 });
    const pass = fs.readFileSync(pf, "utf8");
    C.write("config.json", { ...C.defaultConfig(), name, nvidiaSmi: "/nonexistent", backends: { comfyui: { enabled: false }, whisper: { enabled: false }, lmstudio: { enabled: false } } }, env);
    if (!C.read("consent.json", null, env)) OPS.approve(env, { ownerName: "Darren", passphrase: pass, limits: { allowedJobTypes: ["run_cpu_task"], minAskRatio: 5 } });
    try { execFileSync(process.execPath, [CLI, "wallet", "create"], { env: { ...env, COD_OWNER_PASSPHRASE: pass }, stdio: "ignore" }); } catch {} // exists already
    const addr = (execFileSync(process.execPath, [CLI, "wallet", "address"], { env }).toString().match(/0x[0-9a-fA-F]{40}/) || [])[0];
    if (!addr) throw new Error(name + ": no wallet address");
    fs.writeFileSync(path.join(LR, name + ".address"), addr + "\n");
    const staked = await reg.stakeOf(addr);
    if (staked === 0n) {
      if ((await rpc.getBalance(addr)) < ethers.parseEther(FUND_ETH) / 2n) await (await dep.sendTransaction({ to: addr, value: ethers.parseEther(FUND_ETH) })).wait();
      if ((await usdc.balanceOf(addr)) < ethers.parseUnits(STAKE, 6)) await (await usdc.transfer(addr, ethers.parseUnits(FUND_USDC, 6))).wait();
      console.log(name + " " + addr + " funded (" + FUND_ETH + " ETH, " + FUND_USDC + " USDC)");
    }
    startDetached(name, ["start-earning", "--stake", STAKE], { ...env, COD_OWNER_PASSPHRASE: pass }); // the stake deposit is an owner action
  }
} else if (cmd === "status") {
  for (const n of ["starter", ...Array.from({ length: N }, (_, i) => "verifier" + (i + 1))]) {
    const a = fs.existsSync(path.join(LR, n + ".address")) ? fs.readFileSync(path.join(LR, n + ".address"), "utf8").trim() : "";
    console.log(n.padEnd(10) + (running(n) ? "running pid " + running(n) : "STOPPED") + (a ? "  " + a : ""));
  }
} else if (cmd === "down") {
  for (const n of ["starter", ...Array.from({ length: N }, (_, i) => "verifier" + (i + 1))]) {
    const p = running(n);
    if (p) { process.kill(p, "SIGINT"); console.log("stopped " + n); }
  }
} else {
  console.log("usage: longrun.mjs up [--chain FILE] [--n 3] | status | down");
}
process.exit(0);
