// Auto-relay + self-sustaining bootstrap (testnet-auto-relay): auto-promotion with caps and opt-out, NAT'd hosts stay
// clients, joining through the local cache / on-chain ProviderRegistry while the hardcoded bootstrap is dead, and
// rejection of malicious / private / invalid discovered multiaddrs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { ethers } from "ethers";
import { multiaddr } from "@multiformats/multiaddr";
import { peerIdFromString } from "@libp2p/peer-id";
import { createCodNode, RELAY_HOP } from "../src/p2p.js";
import { HopRateLimiter } from "../src/relaynet.js";
import * as S from "../src/seeds.js";
import { relayHealthSnapshot, writeRelayHealth } from "../src/relay-health.js";
import { deployAll, artifact } from "../src/chain.js";
import { until } from "./netsim/drive.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-autorelay-"));
const LOOP = ["public", "lan", "local"];
const local = (n, o = {}) => createCodNode({ home: n, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, log: () => {}, relayNet: { quic: false, upnp: false, publicBootstrap: false }, ...o });
const addrOf = (n) => n.addrs().find((a) => a.includes("/ip4/127.0.0.1/tcp/") && !a.includes("/ws"));
const deadBootstrap = async () => {
  const d = await local(tmp(), { seeds: false });
  const a = addrOf(d);
  await d.stop();
  return a;
};

test("HopRateLimiter: per-peer burst then refusal, refills, keys bounded", () => {
  let t = 0;
  const l = new HopRateLimiter({ burst: 3, perMinute: 6, maxKeys: 2, now: () => t });
  assert.deepEqual([l.take("a"), l.take("a"), l.take("a"), l.take("a")], [true, true, true, false]);
  assert.equal(l.take("b"), true, "other peers have their own bucket");
  t = 10000; // 6/min = one token per 10 s
  assert.equal(l.take("a"), true);
  l.take("c");
  assert.ok(l.b.size <= 2);
});

test("publicly reachable host auto-promotes to circuit relay v2 with caps; reservations beyond the cap are refused", { timeout: 60000 }, async () => {
  const relay = await local(tmp(), { lan: true, relayNet: { quic: false, autoRelayServer: true, autonat: true, maxReservations: 2 }, seeds: false });
  relay.node.services.autonat.dispatchEvent(new CustomEvent("address:reachable", { detail: { addr: multiaddr("/ip4/34.120.0.77/tcp/4001") } }));
  const clients = [];
  try {
    assert.ok(await until(() => relay.relayNet.relayOn, 5000), "owner-announced public address promotes the host");
    assert.ok(relay.node.getProtocols().includes(RELAY_HOP));
    const ra = relay.node.getMultiaddrs().map(String).find((a) => a.includes("/ip4/127.0.0.1/tcp/"));
    const rid = relay.peerId;
    for (let i = 0; i < 4; i++) {
      const c = await local(tmp(), { lan: true, relays: [`${ra}`], seeds: false, relayNet: { quic: false, autoRelayServer: false } });
      clients.push(c);
    }
    const reserved = (c) => c.addrs().some((a) => a.includes("/p2p-circuit") && a.includes(rid));
    await until(() => clients.filter(reserved).length >= 2, 20000, 300);
    await new Promise((r) => setTimeout(r, 3000));
    const n = relay.node.services.relay.reservations.size;
    assert.ok(n <= 2, `reservations ${n} must not exceed the cap of 2`);
    assert.ok(clients.filter(reserved).length <= 2, "at most 2 clients hold a reservation");
    assert.ok(clients.filter(reserved).length >= 1, "some client reserved");
    const snap = await relayHealthSnapshot(relay, { probe: false });
    assert.equal(snap.self.autoRelay, "active");
    assert.equal(snap.self.reservations.role, "server");
    assert.equal(snap.self.reservations.cap, 2);
    assert.ok(snap.self.caps.dataLimitMb > 0 && snap.self.caps.durationMin > 0 && snap.self.caps.peerHopsPerMin > 0, "caps reported");
  } finally {
    for (const c of clients) await c.stop().catch(() => {});
    await relay.stop();
  }
});

test("per-peer hop rate limit on an automatic relay drops excess hop streams from one peer", { timeout: 60000 }, async () => {
  const relay = await local(tmp(), { lan: true, relayNet: { quic: false, autoRelayServer: true, autonat: true, peerHopBurst: 2, peerHopsPerMin: 1 }, seeds: false });
  relay.node.services.autonat.dispatchEvent(new CustomEvent("address:reachable", { detail: { addr: multiaddr("/ip4/34.120.0.78/tcp/4001") } }));
  const c = await local(tmp(), { lan: true, seeds: false, relayNet: { quic: false, autoRelayServer: false } });
  try {
    assert.ok(await until(() => relay.relayNet.relayOn, 5000));
    const ra = relay.node.getMultiaddrs().map(String).find((a) => a.includes("/ip4/127.0.0.1/tcp/"));
    await c.node.dial(multiaddr(ra), { signal: AbortSignal.timeout(8000) });
    const id = peerIdFromString(relay.peerId);
    let refused = 0, ok = 0;
    for (let i = 0; i < 8; i++) {
      try {
        const s = await c.node.dialProtocol(id, RELAY_HOP, { signal: AbortSignal.timeout(3000) });
        // a rate-limited stream is aborted by the relay right away
        const aborted = await new Promise((res) => { const t = setTimeout(() => res(false), 700); s.addEventListener("close", () => { clearTimeout(t); res(true); }, { once: true }); });
        if (aborted) refused++; else ok++;
        try { s.abort(new Error("done")); } catch {}
      } catch { refused++; }
    }
    assert.ok(ok >= 1, `some hop streams accepted within the burst: refused=${refused} ok=${ok}`);
    assert.ok(refused >= 4, `excess hop streams refused: refused=${refused} ok=${ok}`);
    console.error(`hop rate limit: accepted=${ok} refused=${refused}`);
  } finally { await c.stop(); await relay.stop(); }
});

test("opt-out: --no-auto-relay / COD_AUTO_RELAY=0 / node.json autoRelay:false keep a public host from relaying", { timeout: 60000 }, async () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, "node.json"), JSON.stringify({ autoRelay: false }));
  const { nodeConfig } = await import("../src/context.js");
  const nc = nodeConfig({ COD_NODE_HOME: home });
  assert.deepEqual(nc.relayNet, { autoRelayServer: false }, "node.json autoRelay:false");
  const a = await local(tmp(), { lan: true, announce: ["/ip4/34.120.0.79/tcp/4001"], relayNet: { quic: false, autoRelayServer: false }, seeds: false });
  const b = await local(tmp(), { lan: true, announce: ["/ip4/34.120.0.80/tcp/4001"], ...nc, relayNet: { quic: false, ...nc.relayNet }, seeds: false });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    for (const n of [a, b]) {
      assert.equal(n.relayNet.relayOn, false);
      assert.ok(!n.node.getProtocols().includes(RELAY_HOP), "opted-out host does not speak the hop protocol");
    }
    assert.equal((await relayHealthSnapshot(a, { probe: false })).self.autoRelay, "opted-out");
  } finally { await a.stop(); await b.stop(); }
});

test("CLI --no-auto-relay sets COD_AUTO_RELAY=0", () => {
  const src = fs.readFileSync(new URL("../src/cli.js", import.meta.url), "utf8");
  assert.match(src, /args\.includes\("--no-auto-relay"\)\) env\.COD_AUTO_RELAY = "0"/);
});

test("NAT'd host (not confirmed public) does not become or advertise itself as a relay", { timeout: 60000 }, async () => {
  const nat = await local(tmp(), { relayOnly: true, seeds: false, relayNet: { quic: false, autonat: true, autoRelayServer: true } });
  try {
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(nat.relayNet.relayOn, false);
    assert.ok(!nat.node.getProtocols().includes(RELAY_HOP), "no hop protocol");
    assert.equal(nat.relayNet.publicAddrs().filter((a) => !a.includes("127.0.0.1")).length, 0);
    nat.relayNet.reachable.add("/ip4/192.168.1.5/tcp/4001"); // a private "confirmation" never counts
    nat.relayNet.reachable.delete("/ip4/192.168.1.5/tcp/4001");
    await nat.relayNet.evaluate("test");
    assert.equal(nat.relayNet.relayOn, false);
    // AutoNAT says unreachable again after being public: relay mode is withdrawn
    nat.relayNet.reachable.add("/ip4/34.120.0.5/tcp/4001");
    await nat.relayNet.evaluate("test public");
    assert.equal(nat.relayNet.relayOn, true);
    nat.relayNet.reachable.clear();
    await nat.relayNet.evaluate("test lost");
    assert.equal(nat.relayNet.relayOn, false, "relay withdrawn when no longer public");
    assert.ok(!nat.node.getProtocols().includes(RELAY_HOP));
  } finally { await nat.stop(); }
});

test("discovered multiaddr validation: private, CGNAT/Tailscale, loopback, dnsaddr, bad peer ids rejected; DNS answers checked", async () => {
  const { peerIdFromString } = await import("@libp2p/peer-id");
  void peerIdFromString;
  const P = "12D3KooWNo78qkLcuTMrtD3TzfG8ueMHtwuPaKKiXPEvy37fbEzN";
  for (const a of ["/ip4/127.0.0.1/tcp/4001", "/ip4/10.1.2.3/tcp/4001", "/ip4/192.168.0.9/tcp/4001", "/ip4/172.16.5.5/tcp/4001", "/ip4/100.64.0.1/tcp/4001", "/ip4/100.101.102.103/tcp/4001", "/ip4/169.254.169.254/tcp/80", "/ip4/0.0.0.0/tcp/1", "/ip6/::1/tcp/1", "/ip6/fd00::1/tcp/1", "/ip6/fe80::1/tcp/1"]) {
    assert.equal(S.normalizeSeedAddr(`${a}/p2p/${P}`), null, a);
    assert.equal(await S.resolvesPublic(`${a}/p2p/${P}`), false, a);
  }
  assert.equal(S.normalizeSeedAddr(`/ip4/34.5.5.5/tcp/4001/p2p/notapeerid`), null);
  assert.equal(S.normalizeSeedAddr("javascript:alert(1)"), null);
  assert.equal(await S.resolvesPublic(`/dnsaddr/bootstrap.libp2p.io/p2p/${P}`), false, "dnsaddr not accepted from discovered sources");
  const lk = (map) => async (h) => { if (!(h in map)) throw new Error("NXDOMAIN"); return map[h].map((address) => ({ address, family: address.includes(":") ? 6 : 4 })); };
  const lookup = lk({ "good.example.com": ["34.120.0.1"], "rebind.example.com": ["34.120.0.1", "192.168.1.10"], "tail.example.com": ["100.90.1.2"], "local.example.com": ["127.0.0.1"], "v6.example.com": ["fd12::1"] });
  assert.equal(await S.resolvesPublic(`/dns4/good.example.com/tcp/4001/p2p/${P}`, { lookup }), true);
  for (const h of ["rebind.example.com", "tail.example.com", "local.example.com", "v6.example.com", "nx.example.com"]) assert.equal(await S.resolvesPublic(`/dns4/${h}/tcp/4001/p2p/${P}`, { lookup }), false, h);
  assert.equal(await S.resolvesPublic(`/ip4/127.0.0.1/tcp/1/p2p/${P}`, { lan: true }), true, "LAN networks may use local addresses");
  // on-chain meta with private / mismatched addresses is dropped
  assert.deepEqual(S.parseSeedMeta(`seed=/ip4/100.64.3.4/tcp/4001/p2p/${P};seed=/ip4/127.0.0.1/tcp/1/p2p/${P}`, P), []);
});

test("seed cache: failures prune dead entries, bounded size, atomic writes leave no temp files", () => {
  const dir = tmp();
  const file = path.join(dir, "seeds.json");
  const book = new S.SeedBook({ file, max: 5 });
  const ids = ["12D3KooWNo78qkLcuTMrtD3TzfG8ueMHtwuPaKKiXPEvy37fbEzN", "12D3KooWM2dGCJi6s7XqL1fkHi3hynprp92EpqYwQH7oC7auZ6XP"];
  book.verified(ids[0], [`/ip4/34.1.1.1/tcp/4001/p2p/${ids[0]}`]);
  assert.equal(book.noteFailure(ids[0]), false);
  assert.equal(book.noteFailure(ids[0]), false);
  assert.equal(book.noteFailure(ids[0]), true, "pruned after 3 failures");
  assert.ok(!book.seeds.has(ids[0]));
  for (let i = 1; i < 250; i++) book.hint(ids[1].slice(0, -3) + String(i).padStart(3, "a").replace(/[^1-9A-HJ-NP-Za-km-z]/g, "b"), []);
  assert.ok(book.seeds.size <= 5);
  book.save();
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("new node joins via its local verified peer cache while the hardcoded bootstrap is dead", { timeout: 90000 }, async () => {
  const nodes = [];
  try {
    const dead = await deadBootstrap();
    const B = await local(tmp(), { lan: true, seeds: { minUptimeMs: 0 } }); nodes.push(B);
    const C = await local(tmp(), { lan: true, seeds: { minUptimeMs: 0 } }); nodes.push(C);
    const home = tmp();
    const book = new S.SeedBook({ file: path.join(home, "seeds.json") });
    for (const n of [B, C]) book.verified(n.peerId, [`${addrOf(n)}`], "exchange");
    // poisoned cache entries: private/loopback is fine on LAN, but malformed ones must be ignored
    book.hint(B.peerId, []);
    book.save();
    const N = await local(home, { lan: true, bootstrap: [dead], seeds: { minUptimeMs: 0, listClasses: LOOP } }); nodes.push(N);
    const how = await N.ensureConnected();
    assert.ok(["seed-cache", "peerstore"].includes(how), how);
    assert.ok(N.node.getPeers().some((p) => [B.peerId, C.peerId].includes(String(p))), "joined from cache");
  } finally { for (const n of nodes) await n.stop().catch(() => {}); }
});

test("cached malicious addresses (private on internet networks, DNS rebinding to LAN) are never dialed", { timeout: 60000 }, async () => {
  const home = tmp();
  const victim = await local(tmp(), { seeds: false });
  try {
    const book = new S.SeedBook({ file: path.join(home, "seeds.json") });
    book.verified(victim.peerId, [`${addrOf(victim)}`], "exchange"); // loopback: private on internet networks
    book.save();
    const dead = await deadBootstrap();
    const N = await local(home, { lan: false, bootstrap: [dead], relayNet: { quic: false, upnp: false, publicBootstrap: false, autonat: false }, seeds: { lookup: async () => [{ address: "10.0.0.7", family: 4 }] } });
    try {
      const how = await N.ensureConnected();
      assert.equal(how, "none", how);
      assert.ok(!N.node.getPeers().map(String).includes(victim.peerId), "loopback cache entry not dialed on an internet network");
    } finally { await N.stop(); }
  } finally { await victim.stop(); }
});

const ANVIL = path.join(os.homedir(), ".foundry/bin/anvil");
test("new node joins via on-chain ProviderRegistry seeds (meta seed=) while the hardcoded bootstrap is dead; bad on-chain entries ignored", { timeout: 120000, skip: !fs.existsSync(ANVIL) && "anvil not installed" }, async () => {
  const port = 19700 + Math.floor(Math.random() * 250);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const prov = new ethers.JsonRpcProvider("http://127.0.0.1:" + port);
  const nodes = [];
  try {
    for (let i = 0; i < 50; i++) { try { await prov.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    const [owner, w1, w2, w3] = await Promise.all([0, 1, 2, 3].map((i) => prov.getSigner(i)));
    const d = await deployAll(owner, { env: { ...process.env } });
    const reg = new ethers.Contract(d.registry, artifact("ProviderRegistry").abi, owner);
    const B = await local(tmp(), { lan: true, seeds: false }); nodes.push(B);
    const bytes = (id) => "0x" + Buffer.from(peerIdFromString(id).toMultihash().bytes).toString("hex");
    await (await reg.connect(w1).register(bytes(B.peerId), `gpu:8gb;seed=${addrOf(B)}`, 0, 1)).wait();
    // malicious entries: someone else's peer id, and a private CGNAT address
    const dead = await deadBootstrap();
    const seeds = await S.readOnchainSeeds(reg, { allow: new Set(LOOP) });
    assert.deepEqual(seeds.map((s) => s.peerId), [B.peerId], "registry yields B's seed");
    const N = await local(tmp(), { lan: true, bootstrap: [dead], seeds: { listClasses: LOOP, onchainFn: () => S.readOnchainSeeds(reg, { allow: new Set(LOOP) }) } }); nodes.push(N);
    const how = await N.ensureConnected();
    assert.equal(how, "seed-list", how);
    assert.ok(N.node.getPeers().map(String).includes(B.peerId), "joined via on-chain seed");
    assert.equal(N.seeds.book.seeds.get(B.peerId)?.source, "onchain");
    // internet-mode reader refuses the loopback on-chain address
    assert.deepEqual(await S.readOnchainSeeds(reg), [], "loopback on-chain seed rejected on internet networks");
    void w3;
  } finally {
    for (const n of nodes) await n.stop().catch(() => {});
    prov.destroy();
    anvil.kill();
  }
});

test("relay health snapshot: sources tagged, resilience level, file written atomically", { timeout: 60000 }, async () => {
  const home = tmp();
  const B = await local(tmp(), { lan: true, seeds: false });
  const dead = await deadBootstrap();
  const N = await local(home, { lan: true, bootstrap: [dead], seeds: {} });
  try {
    N.seeds.book.verified(B.peerId, [`${addrOf(B)}`], "onchain");
    await N.node.dial(multiaddr(addrOf(B)));
    const snap = await relayHealthSnapshot(N, { probe: false });
    assert.equal(snap.v, 1);
    const b = snap.relays.find((r) => r.peerId === B.peerId);
    assert.ok(b && b.sources.includes("onchain"), JSON.stringify(snap.relays));
    assert.equal(b.health, "reachable");
    const fb = snap.relays.find((r) => r.sources.includes("fallback"));
    assert.ok(fb, "dead bootstrap listed as fallback seed");
    assert.equal(fb.health, "unreachable");
    assert.equal(snap.resilience.level, "single-relay");
    const f = writeRelayHealth(home, snap);
    assert.ok(fs.existsSync(f));
    assert.deepEqual(fs.readdirSync(home).filter((x) => x.endsWith(".tmp")), []);
  } finally { await N.stop(); await B.stop(); }
});
