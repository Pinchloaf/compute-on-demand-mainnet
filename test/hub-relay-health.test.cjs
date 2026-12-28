"use strict";
// Hub Relay & Network Health Map: GET /api/v1/relay-health returns the bounded shape read from the local node's
// relay-health.json snapshot; GET /relay-health serves the self-contained dashboard (inline SVG, no external resources).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createServer } = require("../hub/server.cjs");
const { Hub } = require("../hub/lib/market.cjs");
const RH = require("../hub/lib/relay-health.cjs");

const A = "12D3KooWNo78qkLcuTMrtD3TzfG8ueMHtwuPaKKiXPEvy37fbEzN";
const B = "12D3KooWM2dGCJi6s7XqL1fkHi3hynprp92EpqYwQH7oC7auZ6XP";
const C = "12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEp";

function snapshot() {
  return {
    v: 1,
    generatedAt: new Date().toISOString(),
    self: { peerId: A, autonat: "public", reachableAddrs: ["/ip4/34.120.0.10/tcp/4001"], autoRelay: "active", relayActive: true, explicitRelay: false, reservations: { active: 3, role: "server", cap: 32, reservedOn: [] }, caps: { maxReservations: 32, maxRelayedConns: 64, dataLimitMb: 1024, durationMin: 60, peerHopBurst: 30, peerHopsPerMin: 30 }, connectedPeers: 4, secret: "do-not-leak" },
    relays: [
      { peerId: B, addrs: ["/ip4/34.120.0.20/tcp/4001/p2p/" + B], sources: ["onchain"], connected: true, reservedHere: false, verified: false, latencyMs: 42, lastSeen: Date.now(), health: "reachable" },
      { peerId: C, addrs: ["/dns4/ark-workstation.tail635da0.ts.net/tcp/8443/wss/p2p/" + C, "<script>alert(1)</script>"], sources: ["fallback", "bogus"], connected: false, health: "unreachable", latencyMs: "x" },
      { peerId: "not-a-peer", sources: ["cached"] },
    ],
    resilience: { level: "single-relay", message: "Single-relay warning", reachable: 1, discoveredReachable: 1, known: 2 },
  };
}

async function withHub(env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-hub-rh-"));
  const hub = new Hub({ dir, env: { ...process.env, ...env } });
  const server = createServer({ hub, env: { ...process.env, COD_ADMIN_TOKEN: "", ...env } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try { await fn("http://127.0.0.1:" + server.address().port); } finally { await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); }
}

test("relay health endpoint: data shape, source tags, sanitizing; dashboard page is self-contained", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-rh-"));
  const file = path.join(dir, "relay-health.json");
  fs.writeFileSync(file, JSON.stringify(snapshot()));
  await withHub({ COD_RELAY_HEALTH_FILE: file }, async (base) => {
    const res = await fetch(base + "/api/v1/relay-health");
    assert.equal(res.status, 200);
    const h = await res.json();
    assert.equal(h.available, true);
    assert.equal(h.stale, false);
    assert.deepEqual([h.self.autonat, h.self.autoRelay, h.self.relayActive, h.self.reservations.active, h.self.reservations.cap], ["public", "active", true, 3, 32]);
    assert.equal(h.self.secret, undefined, "unknown fields dropped");
    assert.equal(h.relays.length, 2, "invalid peer id dropped");
    assert.deepEqual(h.relays[0].sourceLabels, ["on-chain ProviderRegistry"]);
    assert.deepEqual(h.relays[1].sources, ["fallback"]);
    assert.deepEqual(h.relays[1].sourceLabels, ["fallback seed"]);
    assert.equal(h.relays[1].addrs.length, 1, "malformed address dropped");
    assert.equal(h.relays[1].latencyMs, null);
    assert.equal(h.resilience.level, "single-relay");
    const page = await fetch(base + "/relay-health");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
    const html = await page.text();
    assert.match(html, /Relay &amp; Network Health Map/);
    assert.match(html, /createElementNS/);
    assert.doesNotMatch(html.replace('http://www.w3.org/2000/svg', ''), /https?:/, "no external resources");
    assert.doesNotMatch(html, /<script[^>]+src=/, "no external scripts");
    assert.equal((await fetch(base + "/api/v1/relay-health", { method: "POST" })).status, 404);
  });
});

test("relay health endpoint: missing, corrupt, oversized or symlinked snapshot -> available:false", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-rh-"));
  const file = path.join(dir, "relay-health.json");
  await withHub({ COD_RELAY_HEALTH_FILE: file }, async (base) => {
    let h = await (await fetch(base + "/api/v1/relay-health")).json();
    assert.equal(h.available, false);
    assert.deepEqual(h.relays, []);
    fs.writeFileSync(file, "{not json");
    h = await (await fetch(base + "/api/v1/relay-health")).json();
    assert.equal(h.available, false);
    fs.writeFileSync(file, JSON.stringify({ v: 99 }));
    assert.equal((await (await fetch(base + "/api/v1/relay-health")).json()).available, false);
    fs.rmSync(file);
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, JSON.stringify(snapshot()));
    fs.symlinkSync(real, file);
    assert.equal((await (await fetch(base + "/api/v1/relay-health")).json()).available, false, "symlink refused");
  });
  const old = snapshot();
  old.generatedAt = new Date(Date.now() - 3600e3).toISOString();
  assert.equal(RH.shape(old).stale, true);
});

test("relay health: hub finds the snapshot of any relay in the standard locations (node home or easy-installer seller dir)", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cod-rh-home-"));
  const nodeFile = path.join(fakeHome, ".cod-node", "relay-health.json");
  const sellerFile = path.join(fakeHome, ".compute-on-demand", "seller", "relay-health.json");
  const env = { COD_RELAY_HEALTH_FILE: "", COD_NODE_HOME: "", COD_EASY_HOME: "" };
  const realHomedir = os.homedir;
  os.homedir = () => fakeHome;
  try {
    assert.deepEqual(RH.healthCandidates(env), [nodeFile, sellerFile]);
    assert.equal(RH.readRelayHealth(env).available, false, "nothing written yet");
    fs.mkdirSync(path.dirname(sellerFile), { recursive: true });
    fs.writeFileSync(sellerFile, JSON.stringify(snapshot()));
    assert.equal(RH.healthFile(env), sellerFile, "easy-installer seller snapshot found");
    assert.equal(RH.readRelayHealth(env).available, true);
    fs.mkdirSync(path.dirname(nodeFile), { recursive: true });
    fs.writeFileSync(nodeFile, JSON.stringify(snapshot()));
    const old = new Date(Date.now() - 600e3);
    fs.utimesSync(sellerFile, old, old);
    assert.equal(RH.healthFile(env), nodeFile, "most recently written snapshot wins");
    assert.equal(RH.healthFile({ ...env, COD_NODE_HOME: path.dirname(sellerFile) }), sellerFile, "explicit COD_NODE_HOME wins");
  } finally {
    os.homedir = realHomedir;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
