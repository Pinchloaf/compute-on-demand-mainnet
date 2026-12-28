// Easy installer layout: where the app, the user's data (wallets, consent, settings) and the network settings live.
//   app root   = the folder holding node/, worker/, networks/ and network.json (the repo, or %LOCALAPPDATA%\ComputeOnDemand\app)
//   data root  = COD_EASY_HOME or ~/.compute-on-demand  (seller\ = seller node home, seller\worker = its worker home,
//                buyer\ = the buyer node home LM Studio's chat uses, settings.json). Kept on uninstall unless the user opts in.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const TESTNET_CHAIN_ID = 84532;
export const MAINNET_CHAIN_IDS = new Set([8453, 1]);
export const BASE_MAINNET_CHAIN_ID = 8453;
export const MAINNET_CHANNEL = "mainnet";

/** D4 soft-launch caps (LAUNCH in node/scripts/mainnet-deploy.mjs), shown to mainnet users. */
export const SOFT_LAUNCH_CAPS = { maxJobUsdc: 50, maxSessionHoldUsdc: 50, maxEscrowBalanceUsdc: 10000, maxStakePerWalletUsdc: 100 };

/**
 * Which release channel network.json belongs to. Only an explicit "releaseChannel": "mainnet" makes a mainnet build;
 * anything else (missing, "testnet") is a testnet build, which never runs on mainnet.
 */
export function releaseChannel(n) {
  return n && n.releaseChannel === MAINNET_CHANNEL ? MAINNET_CHANNEL : "testnet";
}

export function readJson(f, d = null) {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return d;
  }
}
/** Atomic JSON write (temp + rename), owner-only mode where the OS honours it. */
export function writeJson(f, v, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n", { mode });
  fs.renameSync(tmp, f);
  return f;
}

export function layout(env = process.env, appRoot = env.COD_EASY_APP_ROOT || APP_ROOT) {
  const data = env.COD_EASY_HOME || path.join(os.homedir(), ".compute-on-demand");
  const seller = path.join(data, "seller");
  return {
    appRoot,
    data,
    seller,
    sellerWorker: path.join(seller, "worker"),
    buyer: path.join(data, "buyer"),
    settings: path.join(data, "settings.json"),
    networkFile: env.COD_EASY_NETWORK || path.join(appRoot, "network.json"),
    nodeCli: path.join(appRoot, "node", "src", "cli.js"),
    easyCli: path.join(appRoot, "node", "src", "easy", "cli.js"),
    workerCli: path.join(appRoot, "worker", "cli.cjs"),
    sellerStatus: path.join(seller, "seller-status.json"),
    sellerPid: path.join(seller, "seller.pid"),
    sellerLog: path.join(seller, "seller.log"),
    control: path.join(seller, "worker", "control.json"),
    askFile: path.join(seller, "market.json"),
    allowLocalChain: env.COD_EASY_ALLOW_LOCAL_CHAIN === "1",
  };
}

export function tcpPort(v, fallback = 4001) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

export function settings(L) {
  return readJson(L.settings, {}) || {};
}
export function saveSettings(L, patch) {
  const next = { ...settings(L), ...patch, updatedAt: new Date().toISOString() };
  writeJson(L.settings, next);
  return next;
}

/**
 * network.json, validated.
 *  - testnet build (default): Base Sepolia (84532) only. A mainnet chain id is refused whatever COD_ALLOW_MAINNET says
 *    in the environment: mainnet needs its own reviewed release.
 *  - mainnet build (network.json "releaseChannel": "mainnet", written only by scripts/build-release.mjs --mainnet):
 *    Base mainnet (8453) only, and network.json and the chain file must both say 8453.
 */
export function network(L) {
  const n = readJson(L.networkFile, null);
  if (!n) throw Object.assign(new Error(`Missing network settings ${L.networkFile}`), { code: "no_network" });
  const chainFile = path.isAbsolute(n.chainFile || "") ? n.chainFile : path.join(L.appRoot, n.chainFile || "networks/base-sepolia/chain.json");
  const chain = readJson(chainFile, null);
  if (!chain) throw Object.assign(new Error(`Missing chain file ${chainFile}`), { code: "no_chain" });
  const id = Number(chain.chainId);
  const channel = releaseChannel(n);
  // COD_EASY_ALLOW_LOCAL_CHAIN=1 additionally allows a local anvil chain (31337) for tests; nothing else.
  const localOk = L.allowLocalChain && id === 31337;
  if (channel === MAINNET_CHANNEL) {
    if (id !== BASE_MAINNET_CHAIN_ID || Number(n.chainId) !== BASE_MAINNET_CHAIN_ID) throw Object.assign(new Error(`This mainnet release runs on Base mainnet (chain ${BASE_MAINNET_CHAIN_ID}) only; ${chainFile} is chain ${id}`), { code: "not_mainnet" });
    // The reviewed mainnet build opts this process in (balance reads, earnings, withdrawals go through assertSafeChain).
    // A testnet build never gets here, so COD_ALLOW_MAINNET in the environment cannot enable mainnet there.
    if (process.env.COD_ALLOW_MAINNET !== String(BASE_MAINNET_CHAIN_ID)) process.env.COD_ALLOW_MAINNET = String(BASE_MAINNET_CHAIN_ID);
  } else if (MAINNET_CHAIN_IDS.has(id) || MAINNET_CHAIN_IDS.has(Number(n.chainId)) || (id !== TESTNET_CHAIN_ID && !localOk)) throw Object.assign(new Error(`The easy installer only runs on the Base Sepolia testnet (chain ${TESTNET_CHAIN_ID}); ${chainFile} is chain ${id}`), { code: "not_testnet" });
  const addrs = (v) => (Array.isArray(v) ? v.map(String).filter((a) => /^\/(ip4|ip6|dns|dns4|dns6|dnsaddr)\/.+\/p2p\/[^/]+$/.test(a)) : []);
  // seed discovery: signed seed-list mirrors (https only) and the public keys allowed to sign the list
  const mirrors = Array.isArray(n.seedMirrors) ? n.seedMirrors.map(String).filter((u) => /^https:\/\/[^\s,]+$/.test(u)).slice(0, 8) : [];
  const keys = Array.isArray(n.seedKeys) ? n.seedKeys.map(String).filter((k) => /^ed25519:[A-Za-z0-9_-]{43}$/.test(k)).slice(0, 8) : [];
  const releaseMirrors = Array.isArray(n.releaseMirrors) ? n.releaseMirrors.map(String).filter((u) => /^https:\/\/[^\s,]+$/.test(u)).slice(0, 8) : [];
  const releaseHosts = Array.isArray(n.releaseHosts) ? n.releaseHosts.map(String).slice(0, 32) : [];
  return { name: n.name || (channel === MAINNET_CHANNEL ? "base" : "base-sepolia"), chainId: id, releaseChannel: channel, mainnet: channel === MAINNET_CHANNEL, releaseMirrors, releaseHosts, releaseVersion: Number(n.releaseVersion) || 0, chainFile, chain, bootstrap: addrs(n.bootstrap), relays: addrs(n.relays), seedMirrors: mirrors, seedKeys: keys, lan: n.lan !== false, sellerPort: tcpPort(n.sellerPort, 4001) };
}

/** Peer id of the local seller (from its saved key), or null before the seller ever ran. */
export async function sellerPeerId(L) {
  const f = path.join(L.seller, "peer-key.pb");
  if (!fs.existsSync(f)) return null;
  const { privateKeyFromProtobuf } = await import("@libp2p/crypto/keys");
  const { peerIdFromPrivateKey } = await import("@libp2p/peer-id");
  return peerIdFromPrivateKey(privateKeyFromProtobuf(fs.readFileSync(f))).toString();
}
export async function ensureSellerPeerKey(L) {
  const f = path.join(L.seller, "peer-key.pb");
  if (!fs.existsSync(f)) {
    const { generateKeyPair, privateKeyToProtobuf } = await import("@libp2p/crypto/keys");
    fs.mkdirSync(L.seller, { recursive: true });
    fs.writeFileSync(f, privateKeyToProtobuf(await generateKeyPair("Ed25519")), { mode: 0o600 });
  }
  return sellerPeerId(L);
}

// COD_* variables the installer path sets itself; anything inherited from the shell is dropped so a stray
// COD_ALLOW_MAINNET / COD_CHAIN_FILE / COD_BOOTSTRAP in the user's environment cannot redirect it.
const OWN = /^COD_(NODE_HOME|WORKER_HOME|CHAIN_FILE|LAN|LISTEN|BOOTSTRAP|RELAYS|ANNOUNCE|ALLOW_MAINNET|RELAY_SERVER|SEED_MIRRORS|SEED_KEYS|SEED_ALLOW_HTTP)$/;
function baseEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!OWN.test(k)) out[k] = v;
  return out;
}

/** Environment of the background seller: listens on all interfaces, LAN discovery, bootstrap/relays from network.json. */
export function sellerEnv(L, net, env = process.env) {
  const s = settings(L);
  const port = tcpPort(s.sellerPort, net.sellerPort);
  return {
    ...baseEnv(env),
    COD_NODE_HOME: L.seller,
    COD_WORKER_HOME: L.sellerWorker,
    COD_CHAIN_FILE: net.chainFile,
    ...(net.mainnet ? { COD_ALLOW_MAINNET: String(BASE_MAINNET_CHAIN_ID) } : {}),
    COD_LISTEN: `/ip4/0.0.0.0/tcp/${port}`,
    ...(net.lan ? { COD_LAN: "1" } : {}),
    ...(net.bootstrap.length ? { COD_BOOTSTRAP: net.bootstrap.join(",") } : {}),
    ...(net.relays.length ? { COD_RELAYS: net.relays.join(",") } : {}),
    ...((net.seedMirrors || []).length && (net.seedKeys || []).length ? { COD_SEED_MIRRORS: net.seedMirrors.join(","), COD_SEED_KEYS: net.seedKeys.join(",") } : {}),
  };
}

/**
 * Environment of the buyer (LM Studio's MCP server). It only dials out (loopback listener: no firewall prompt, nothing
 * exposed). Bootstrap = network.json's list PLUS this PC's own seller (when it has one), never instead of it, so the
 * buyer also reaches sellers on the LAN (mDNS) and on the internet once a relay is listed.
 */
export async function buyerEnv(L, net, env = process.env) {
  const s = settings(L);
  const port = tcpPort(s.sellerPort, net.sellerPort);
  const boot = [...net.bootstrap];
  const pid = s.mode && s.mode.sell ? await sellerPeerId(L) : null;
  if (pid) boot.push(`/ip4/127.0.0.1/tcp/${port}/p2p/${pid}`);
  return {
    ...baseEnv(env),
    COD_NODE_HOME: L.buyer,
    COD_CHAIN_FILE: net.chainFile,
    ...(net.mainnet ? { COD_ALLOW_MAINNET: String(BASE_MAINNET_CHAIN_ID) } : {}),
    COD_LISTEN: "/ip4/127.0.0.1/tcp/0",
    ...(net.lan ? { COD_LAN: "1" } : {}),
    ...(boot.length ? { COD_BOOTSTRAP: boot.join(",") } : {}),
    ...(net.relays.length ? { COD_RELAYS: net.relays.join(",") } : {}),
    ...((net.seedMirrors || []).length && (net.seedKeys || []).length ? { COD_SEED_MIRRORS: net.seedMirrors.join(","), COD_SEED_KEYS: net.seedKeys.join(",") } : {}),
  };
}
