// Provider discovery after a relay/starter restart: DHT records must be re-announced, and Buyer.discover()
// must still find a live provider from fresh verified gossip offers when findProviders returns empty.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { ProviderNode } from "../src/provider.js";
import { Buyer, offerMatchesCapability, OFFER_FRESH_MS } from "../src/buyer.js";
import { signOffer } from "../src/sig.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RELAY_ID = "12D3KooWRelayPeerForDiscoveryTest0001";
const OTHER_ID = "12D3KooWOtherPeerForDiscoveryTest0002";
const PROVIDER_ID = "12D3KooWProviderPeerDiscoveryTest003";
const CIRCUIT = `/ip4/51.15.0.9/tcp/4001/p2p/${RELAY_ID}/p2p-circuit/p2p/${PROVIDER_ID}`;

function fakeProvider({ provide, debounceMs = 25, everyMs = 70 } = {}) {
  const calls = [];
  const listeners = new Map();
  const p2p = {
    peerId: "12D3KooWSelfProvider",
    opts: { bootstrap: [`/ip4/127.0.0.1/tcp/4001/p2p/${RELAY_ID}`], relays: [] },
    provide: async (keys) => {
      calls.push([...keys]);
      if (provide) return provide(keys, calls.length);
      return keys;
    },
    node: {
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener: (ev, fn) => listeners.get(ev)?.delete(fn),
    },
  };
  const logs = [];
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, {
    name: "t",
    log: (m) => logs.push(String(m)),
    capKeys: ["/cod/cpu", "/cod/tool/run_cpu_task"],
    p2p,
    timers: [],
    sessions: new Map(),
    dhtProvideEveryMs: everyMs,
    dhtReannounceDebounceMs: debounceMs,
    hosting: { close: async () => {} },
    endSession: async () => {},
  });
  const emitConnect = (id) => {
    for (const fn of listeners.get("peer:connect") || []) fn({ detail: { toString: () => id } });
  };
  return { p, calls, logs, emitConnect, listeners };
}

test("provider re-announces DHT records on bootstrap/relay reconnect (debounced) and on the periodic timer", { timeout: 10000 }, async () => {
  const reconnect = fakeProvider({ everyMs: 60_000, debounceMs: 25 });
  try {
    await reconnect.p.provideInBackground();
    assert.equal(reconnect.calls.length, 1, "initial provide");
    reconnect.p.startDhtReannounce();

    reconnect.emitConnect(OTHER_ID);
    await sleep(50);
    assert.equal(reconnect.calls.length, 1, "reconnect to a non-relay peer does not re-announce");

    reconnect.emitConnect(RELAY_ID);
    reconnect.emitConnect(RELAY_ID);
    reconnect.emitConnect(RELAY_ID);
    await sleep(15);
    assert.equal(reconnect.calls.length, 1, "debounce holds the reconnect re-announce");
    await sleep(40);
    assert.equal(reconnect.calls.length, 2, "relay reconnect re-announces once after debounce");
    assert.deepEqual(reconnect.calls[1], ["/cod/cpu", "/cod/tool/run_cpu_task"]);
  } finally {
    await reconnect.p.stop();
  }

  const periodic = fakeProvider({ everyMs: 40, debounceMs: 25 });
  try {
    periodic.p.startDhtReannounce();
    await sleep(100);
    assert.ok(periodic.calls.length >= 2, "periodic timer re-announces DHT records");
  } finally {
    await periodic.p.stop();
  }
});

test("provider DHT re-announce timer stops cleanly on stop() and background errors are logged", { timeout: 10000 }, async () => {
  let n = 0;
  const { p, calls, logs } = fakeProvider({
    everyMs: 40,
    provide: async (keys) => {
      n++;
      if (n > 1) throw new Error("dht down");
      return keys;
    },
  });
  p.startDhtReannounce();
  await sleep(100);
  assert.ok(calls.length >= 2, "periodic re-announce ran");
  assert.ok(logs.some((l) => /DHT announce failed: dht down/.test(l)), "provide errors are logged");
  await p.stop();
  const after = calls.length;
  await sleep(90);
  assert.equal(calls.length, after, "stop() cleared the periodic timer");
  assert.equal(p._dhtProvideTimer, null);
});

function chainInfo(wallet, extra = {}) {
  return { wallet, peerProven: true, stake: 0n, stakeUsd: 0, trusted: false, score: 1, completed: 1, failed: 0, disputesLost: 0, quality: null, blocked: false, ...extra };
}

async function signedOffer(wallet, fields) {
  return signOffer(wallet, {
    v: 1,
    kind: "offer",
    peerId: PROVIDER_ID,
    wallet: wallet.address,
    chainId: 8453,
    name: "live-host",
    ts: Date.now(),
    capabilities: ["/cod/cpu", "/cod/tool/run_cpu_task"],
    tools: ["run_cpu_task"],
    models: { llm: [], image: [], audio: [] },
    gpus: [],
    ...fields,
  });
}

function fakeBuyer({ dht = [], offer, connections = [], storeAddrs = [] } = {}) {
  const wallet = ethers.Wallet.createRandom();
  const p2p = {
    peerId: "12D3KooWBuyer",
    findProviders: async () => dht,
    node: {
      addEventListener() {},
      getConnections: () => connections.map((a) => ({ remoteAddr: a })),
      peerStore: {
        get: async () => ({ addresses: storeAddrs.map((a) => ({ multiaddr: a })) }),
      },
    },
  };
  const b = new Buyer({ p2p, wallet: {}, chain: {}, cfg: { chainId: 8453 }, log: () => {}, snapshot: false });
  b.verifyPeer = async (peerId) => (peerId === PROVIDER_ID ? chainInfo(wallet.address) : null);
  return { b, wallet, p2p };
}

test("Buyer.discover() returns a live provider from fresh verified gossip when the DHT is empty", { timeout: 10000 }, async () => {
  const { b, wallet } = fakeBuyer({ dht: [], storeAddrs: [CIRCUIT] });
  const offer = await signedOffer(wallet, { addrs: [CIRCUIT] });
  b.offers.set(PROVIDER_ID, offer);
  const found = await b.discover("/cod/cpu");
  assert.equal(found.length, 1);
  assert.equal(found[0].peerId, PROVIDER_ID);
  assert.equal(found[0].via, "gossip");
  assert.ok(found[0].addrs.includes(CIRCUIT), "relay /p2p-circuit addr is preserved so a NAT'd provider is dialable");
  assert.equal(found[0].wallet, wallet.address);
});

test("Buyer.discover() deduplicates a peer present in both DHT and gossip and merges live addrs", { timeout: 10000 }, async () => {
  const dhtAddr = `/ip4/203.0.113.10/tcp/4001/p2p/${PROVIDER_ID}`;
  const { b, wallet } = fakeBuyer({
    dht: [{ peerId: PROVIDER_ID, addrs: [dhtAddr] }],
    storeAddrs: [CIRCUIT],
  });
  b.offers.set(PROVIDER_ID, await signedOffer(wallet));
  const found = await b.discover("/cod/cpu");
  assert.equal(found.length, 1, "same peerId is not listed twice");
  assert.equal(found[0].via, "dht+gossip");
  assert.ok(found[0].addrs.includes(dhtAddr));
  assert.ok(found[0].addrs.includes(CIRCUIT));
});

test("Buyer.discover() ignores stale, unverified, unmatched, and unregistered gossip offers", { timeout: 10000 }, async () => {
  const { b, wallet } = fakeBuyer({ dht: [] });
  const fresh = await signedOffer(wallet);
  b.offers.set(PROVIDER_ID, await signedOffer(wallet, { ts: Date.now() - OFFER_FRESH_MS - 1000 }));
  assert.equal((await b.discover("/cod/cpu")).length, 0, "stale offer ignored");

  b.offers.set(PROVIDER_ID, { ...fresh, walletSig: "0x" + "11".repeat(65) });
  assert.equal((await b.discover("/cod/cpu")).length, 0, "unverified offer ignored");

  b.offers.set(PROVIDER_ID, await signedOffer(wallet, { capabilities: ["/cod/llm"], tools: ["llm_chat"] }));
  assert.equal((await b.discover("/cod/cpu")).length, 0, "capability mismatch ignored");

  b.offers.set(PROVIDER_ID, fresh);
  b.verifyPeer = async () => null;
  assert.equal((await b.discover("/cod/cpu")).length, 0, "unregistered peer ignored");

  b.verifyPeer = async () => chainInfo(wallet.address, { trusted: false });
  assert.equal((await b.discover("/cod/cpu", { trustedOnly: true })).length, 0, "trusted_only still applied");
});

test("offerMatchesCapability covers tool, model, host, and gpu keys", () => {
  const offer = {
    capabilities: ["/cod/llm", "/cod/tool/llm_chat", "/cod/llm/qwen3-4b"],
    tools: ["llm_chat"],
    models: { llm: [{ id: "Qwen3-4B" }], image: [], audio: [] },
    hosting: { limits: {} },
    gpus: [{ vramGb: 16 }],
  };
  assert.equal(offerMatchesCapability(offer, "/cod/llm"), true);
  assert.equal(offerMatchesCapability(offer, "/cod/tool/llm_chat"), true);
  assert.equal(offerMatchesCapability(offer, "/cod/llm/qwen3-4b"), true);
  assert.equal(offerMatchesCapability(offer, "/cod/cpu"), false);
  assert.equal(offerMatchesCapability({ ...offer, capabilities: [], tools: [] }, "/cod/host"), true);
  assert.equal(offerMatchesCapability({ capabilities: [], tools: [], gpus: [{ vramGb: 16 }] }, "/cod/gpu/12gb"), true);
});
