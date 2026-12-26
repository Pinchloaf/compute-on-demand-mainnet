// Cross-network test helper (Base Sepolia TESTNET). Runs, on ONE PC behind a home router:
//   1. a Cloudflare quick tunnel (no account) that exposes a local WebSocket port as wss://<random>.trycloudflare.com
//   2. a starter node = bootstrap + circuit-relay v2 server, announced at that wss address
//   3. a provider node (`start-earning`) that sits behind the NAT and reserves a slot on that relay
// A buyer on ANOTHER network (the build box) bootstraps off the wss address, finds the provider on the DHT and is
// routed to it through the relay (/p2p-circuit). Prints the exact buyer settings once the tunnel is up.
//
//   node node/scripts/xnet.mjs pc            real run (needs cloudflared; COD_CLOUDFLARED=<path> if not on PATH)
//   node node/scripts/xnet.mjs seed          this PC as the network's first seed: ONE node (the provider) that
//                                            listens on 0.0.0.0:4001 (TCP + QUIC), announces XNET_PUBLIC_IP (router port
//                                            forward / UPnP) so it turns relay mode on, plus the wss tunnel for
//                                            networks that only allow HTTPS (the build box)
//   node node/scripts/xnet.mjs pc --local    dry run with no tunnel (loopback only; for testing this script)
//
// Env: XNET_PROVIDER_HOME (default %USERPROFILE%\.cod-provider, the lmstudio-test.mjs provider), XNET_HOME (relay
// home, default %USERPROFILE%\.cod-xnet), XNET_STAKE (test USDC deposit for the provider, default 0 = jobs the buyer
// marks disputable:false; a deposit above 0 also needs COD_OWNER_PASSPHRASE, sec-2 #1), XNET_RELAY_PORT (default 4102),
// XNET_PROVIDER_PORT (default 4011).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { privateKeyFromProtobuf, generateKeyPair, privateKeyToProtobuf } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..", "..");
const CLI = path.join(REPO, "node", "src", "cli.js");
const CHAIN = process.env.COD_CHAIN_FILE || path.join(REPO, "networks", "base-sepolia", "chain.json");
const RELAY_HOME = process.env.XNET_HOME || path.join(os.homedir(), ".cod-xnet");
const PROV_HOME = process.env.XNET_PROVIDER_HOME || path.join(os.homedir(), ".cod-provider");
const RPORT = Number(process.env.XNET_RELAY_PORT || 4102);
const PPORT = Number(process.env.XNET_PROVIDER_PORT || 4011);
const STAKE = process.env.XNET_STAKE || "0";
const local = process.argv.includes("--local");

async function peerId(home) {
  fs.mkdirSync(home, { recursive: true });
  const f = path.join(home, "peer-key.pb");
  if (!fs.existsSync(f)) fs.writeFileSync(f, privateKeyToProtobuf(await generateKeyPair("Ed25519")), { mode: 0o600 });
  return peerIdFromPrivateKey(privateKeyFromProtobuf(fs.readFileSync(f))).toString();
}
const kids = [];
const stopAll = () => { for (const k of kids) try { k.kill(); } catch {} setTimeout(() => process.exit(0), 500); };
process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);

const mode = process.argv[2];
if (mode !== "pc" && mode !== "seed") {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(0, 16).join("\n"));
  process.exit(1);
}
if (!fs.existsSync(CHAIN)) throw new Error(`missing ${CHAIN}`);

// 1. tunnel
let host;
if (local) host = "localhost";
else {
  const exe = process.env.COD_CLOUDFLARED || [path.join(os.homedir(), "cloudflared", "cloudflared.exe"), "cloudflared"].find((p) => p === "cloudflared" || fs.existsSync(p));
  const t = spawn(exe, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${RPORT}`], { stdio: ["ignore", "pipe", "pipe"] });
  kids.push(t);
  t.on("error", (e) => { console.error(`cannot start cloudflared (${exe}): ${e.message}. Set COD_CLOUDFLARED=<full path>.`); stopAll(); });
  host = await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error("no trycloudflare URL after 60 s; is the internet up / is cloudflared blocked?")), 60000);
    const on = (d) => { const m = String(d).match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/); if (m) { clearTimeout(timer); res(m[1]); } };
    t.stdout.on("data", on); t.stderr.on("data", on);
  });
  console.log(`tunnel up: https://${host} -> 127.0.0.1:${RPORT}`);
  await new Promise((r) => setTimeout(r, 4000)); // let the edge register the route
}

if (mode === "seed") {
  const pid = await peerId(PROV_HOME);
  const ip = process.env.XNET_PUBLIC_IP || "";
  const announce = [...(ip ? [`/ip4/${ip}/tcp/4001`, `/ip4/${ip}/udp/4001/quic-v1`] : []), local ? `/dns4/localhost/tcp/${RPORT}/ws` : `/dns4/${host}/tcp/443/wss`];
  const env = { ...process.env, COD_CHAIN_FILE: CHAIN, COD_NODE_HOME: PROV_HOME, COD_WORKER_HOME: path.join(PROV_HOME, "worker"), COD_LISTEN: `/ip4/0.0.0.0/tcp/4001,/ip4/127.0.0.1/tcp/${RPORT}/ws`, COD_ANNOUNCE: announce.join(",") };
  const p = spawn(process.execPath, [CLI, "start-earning", "--stake", STAKE], { env, stdio: ["ignore", "pipe", "pipe"] });
  kids.push(p);
  p.stdout.on("data", (d) => process.stdout.write(`[seed] ${d}`));
  p.stderr.on("data", (d) => process.stderr.write(`[seed] ${d}`));
  p.on("exit", (c) => { console.log(`[seed] exited ${c}`); stopAll(); });
  console.log(`\n=== SEED ADDRESSES (peer id ${pid}) ===`);
  if (ip) console.log(`for chain.json "bootstrap":\n  /ip4/${ip}/tcp/4001/p2p/${pid}\n  /ip4/${ip}/udp/4001/quic-v1/p2p/${pid}`);
  else console.log("XNET_PUBLIC_IP not set: the seed only announces the tunnel (set it after forwarding port 4001 TCP+UDP)");
  console.log(`for the build box (HTTPS-only network): COD_BOOTSTRAP=${announce[announce.length - 1]}/p2p/${pid}`);
  console.log("Expect a line '[relay] RELAY MODE ON' from the seed. Ctrl+C stops it.\n");
} else {
// 2. relay (starter)
const relayId = await peerId(RELAY_HOME);
const scheme = local ? "ws" : "wss";
const port = local ? RPORT : 443;
const relayAddr = `/dns4/${host}/tcp/${port}/${scheme}/p2p/${relayId}`;
const baseEnv = { ...process.env, COD_CHAIN_FILE: CHAIN, ...(local ? { COD_LAN: "1" } : {}) };
const run = (name, args, env) => {
  const p = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  kids.push(p);
  p.stdout.on("data", (d) => process.stdout.write(`[${name}] ${d}`));
  p.stderr.on("data", (d) => process.stderr.write(`[${name}] ${d}`));
  p.on("exit", (c) => console.log(`[${name}] exited ${c}`));
  return p;
};
run("relay", ["starter", "--port", process.env.XNET_DASH_PORT || "8787"], { ...baseEnv, COD_NODE_HOME: RELAY_HOME, COD_LISTEN: `/ip4/127.0.0.1/tcp/${RPORT}/ws`, COD_ANNOUNCE: `/dns4/${host}/tcp/${port}/${scheme}`, COD_RELAY_MINUTES: "180", COD_RELAY_DATA_MB: "2048" });
await new Promise((r) => setTimeout(r, 3000));

// 3. provider behind the NAT: loopback listen only, reserves a slot on the relay
run("provider", ["start-earning", "--stake", STAKE], { ...baseEnv, COD_NODE_HOME: PROV_HOME, COD_WORKER_HOME: path.join(PROV_HOME, "worker"), COD_LISTEN: `/ip4/127.0.0.1/tcp/${PPORT}`, COD_BOOTSTRAP: relayAddr });

console.log(`\n=== BUYER SETTINGS (send these to the buyer side) ===\nCOD_BOOTSTRAP=${relayAddr}\nrelay peer id: ${relayId}\n=== leave this window open; Ctrl+C stops the tunnel, relay and provider ===\n`);
}
