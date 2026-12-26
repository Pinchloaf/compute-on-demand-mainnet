// Network robustness found in the 2026-12-02 namespace test round (docs/test-round-2026-12-02.md).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCodNode, publicListenAddrs, isPrivateIPv4, CodNode } from "../src/p2p.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(200); } return false; }

test("public listen addresses are announced; private ones are not", () => {
  const ifaces = { eth0: [{ family: "IPv4", internal: false, address: "34.120.0.10" }], lan: [{ family: "IPv4", internal: false, address: "192.168.1.5" }], lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }] };
  assert.deepStrictEqual(publicListenAddrs(["/ip4/0.0.0.0/tcp/4001", "/ip4/0.0.0.0/tcp/0", "/ip4/0.0.0.0/tcp/4002/ws"], ifaces), ["/ip4/34.120.0.10/tcp/4001", "/ip4/34.120.0.10/tcp/4002/ws"]);
  assert.deepStrictEqual(publicListenAddrs(["/ip4/0.0.0.0/tcp/4001"], { lan: ifaces.lan }), []);
  for (const ip of ["10.1.2.3", "172.20.0.1", "192.168.0.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "0.0.0.0"]) assert.ok(isPrivateIPv4(ip), ip);
  for (const ip of ["34.120.0.10", "8.8.8.8", "172.32.0.1"]) assert.ok(!isPrivateIPv4(ip), ip);
});

test("a node behind NAT starts even when its relay is offline, and reserves once the relay comes up", async () => {
  const relayHome = fs.mkdtempSync(path.join(os.tmpdir(), "cod-relay-"));
  // pick the relay's port first so the NAT'd node can be configured with it before it exists
  const probe = await createCodNode({ home: relayHome, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, relay: true });
  const addr = probe.addrs()[0];
  await probe.stop();
  const nat = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, bootstrap: [addr] }); // not lan: 127.0.0.1 is "private" -> auto relay
  assert.ok(!nat.hasRelayAddr());
  clearInterval(nat.relayTimer); clearInterval(nat.bootTimer);
  nat.keepRelays([addr], 500);
  nat.keepConnected(500);
  const port = addr.match(/tcp\/(\d+)/)[1];
  const relay = await createCodNode({ home: relayHome, listen: [`/ip4/127.0.0.1/tcp/${port}`], mdns: false, lan: true, relay: true });
  try {
    assert.ok(await until(() => nat.hasRelayAddr()), "reservation after the relay came up");
    await relay.stop();
    assert.ok(await until(() => !nat.hasRelayAddr(), 20000), "reservation dropped with the relay");
    const relay2 = await createCodNode({ home: relayHome, listen: [`/ip4/127.0.0.1/tcp/${port}`], mdns: false, lan: true, relay: true });
    try {
      assert.ok(await until(() => nat.hasRelayAddr(), 20000), "re-reserved after the relay restarted");
    } finally { await relay2.stop(); }
  } finally { await nat.stop(); await relay.stop().catch(() => {}); }
});

test("requests reuse an open (relayed) connection instead of re-dialing the peer's direct addresses", async () => {
  const calls = [];
  const conn = (limits, fail) => ({ status: "open", limits, newStream: async (p) => { calls.push(["newStream", !!limits]); if (fail) throw new Error("reset"); return { p }; } });
  const fake = { getConnections: () => [conn({ bytes: 1 }), conn(undefined, true)], dialProtocol: async (pid, p) => { calls.push(["dial"]); return { p }; } };
  const cod = Object.create(CodNode.prototype);
  cod.node = fake;
  const s = await cod.openStream("peer", "/x/1", 1000);
  assert.equal(s.p, "/x/1");
  assert.deepEqual(calls, [["newStream", false], ["newStream", true]]); // direct first (failed), then the relayed one; no new dial
  calls.length = 0;
  fake.getConnections = () => [];
  await cod.openStream("peer", "/x/1", 1000);
  assert.deepEqual(calls, [["dial"]]);
});

test("a relayed connection carries a result larger than libp2p's 128 KiB default relay limit", { timeout: 60000 }, async () => {
  const { multiaddr } = await import("@multiformats/multiaddr");
  const relay = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, relay: true });
  const raddr = relay.addrs()[0];
  const a = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, bootstrap: [raddr] });
  const b = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, bootstrap: [raddr] });
  try {
    assert.ok(await until(() => b.hasRelayAddr(), 20000), "b reserved on the relay");
    const big = "x".repeat(600 * 1024);
    await b.handle("/cod-test/big/1", async () => ({ big }));
    const circuit = b.addrs().find((x) => x.includes("/p2p-circuit"));
    const conn = await a.node.dial(multiaddr(circuit));
    assert.ok(conn.limits, "the connection is relayed (limited)");
    for (let i = 0; i < 2; i++) {
      const res = await a.request(b.peerId, "/cod-test/big/1", { i }, { timeoutMs: 20000 });
      assert.equal(res.big.length, big.length);
    }
  } finally { await a.stop(); await b.stop(); await relay.stop(); }
});
