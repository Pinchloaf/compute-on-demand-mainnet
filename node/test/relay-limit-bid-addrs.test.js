// Regression: relay reservation replies were corrupted when the relay's per-connection data limit was in
// [2^31, 2^32) bytes (COD_RELAY_DATA_MB=2048), so NAT'd buyers never got a /p2p-circuit address and their bids
// carried only private addresses that providers could not dial back (NoValidAddressesError).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HopMessage } from "../node_modules/@libp2p/circuit-relay-v2/dist/src/pb/index.js";
import { createCodNode, orderBidAddrs, relayDataLimitMb, RELAY_DATA_LIMIT_MAX_MB } from "../src/p2p.js";
import { Buyer } from "../src/buyer.js";

const P2P = fileURLToPath(new URL("../src/p2p.js", import.meta.url));
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-rellimit-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
async function until(fn, ms = 10000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(100); } return false; }
const MiB = 1048576n;

function roundTrips(data) {
  for (let i = 0; i < 20; i++) {
    const msg = { type: HopMessage.Type.STATUS, reservation: { expire: 1n, addrs: [], voucher: new Uint8Array(0) }, limit: { duration: 3600, data } };
    try { if (HopMessage.decode(HopMessage.encode(msg)).limit?.data !== data) return false; } catch { return false; }
  }
  return true;
}

test("circuit-relay-v2 reservation Limit round-trips below 2^31 bytes and is corrupted at exactly 2^31 (2048 MiB)", () => {
  assert.ok(roundTrips(1024n * MiB), "1024 MiB");
  assert.ok(roundTrips(BigInt(RELAY_DATA_LIMIT_MAX_MB) * MiB), "2047 MiB (our cap)");
  assert.ok(!roundTrips(2048n * MiB), "2048 MiB = 2^31 bytes is the known library bug (if this passes, the library was fixed and the cap can be revisited)");
});

test("COD_RELAY_DATA_MB is clamped below 2^31 bytes", () => {
  assert.equal(relayDataLimitMb(undefined), 1024);
  assert.equal(relayDataLimitMb("1024"), 1024);
  assert.equal(relayDataLimitMb("2047"), 2047);
  assert.equal(relayDataLimitMb("2048"), 2047);
  assert.equal(relayDataLimitMb("4096"), 2047);
  assert.equal(relayDataLimitMb("junk"), 1024);
  const limit = (mb) => execFileSync(process.execPath, ["-e", `import(${JSON.stringify(P2P)}).then((m) => console.log(String(m.RELAY_DATA_LIMIT)))`], { env: { ...process.env, COD_RELAY_DATA_MB: mb }, encoding: "utf8" }).trim();
  const l = BigInt(limit("2048"));
  assert.ok(l < 1n << 31n, `2048 MiB setting must stay below 2^31 bytes, got ${l}`);
  assert.ok(roundTrips(l), "clamped limit round-trips");
  assert.equal(BigInt(limit("512")), 512n * MiB);
});

test("loopback-only client reserves a relay slot, and its bid lists the /p2p-circuit address first", async () => {
  const port = await freePort();
  const relay = await createCodNode({ home: home(), listen: [`/ip4/127.0.0.1/tcp/${port}`], relay: true, mdns: false, seeds: false });
  const ra = `/ip4/127.0.0.1/tcp/${port}/p2p/${relay.node.peerId.toString()}`;
  const c = await createCodNode({ home: home(), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, seeds: false, bootstrap: [ra], relays: [ra] });
  try {
    assert.ok(await c.waitForRelayAddr(15000), `client reserved: ${c.addrs()}`);
    assert.ok(c.hasRelayAddr());
    const bid = await Buyer.prototype.bidSelfAddrs.call({ p2p: c });
    assert.ok(bid[0].includes("/p2p-circuit"), `circuit first in bid addrs: ${JSON.stringify(bid)}`);
  } finally { await c.node.stop(); await relay.node.stop(); }
});

test("orderBidAddrs puts /p2p-circuit first, then public, then private, and keeps the circuit inside the 8-address slice", () => {
  const circuit = "/dns4/relay.example.com/tcp/8443/wss/p2p/12D3KooWM2dGCJi6s7XqL1fkHi3hynprp92EpqYwQH7oC7auZ6XP/p2p-circuit";
  const lan = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `/ip4/192.168.1.${i}/tcp/4001`);
  const input = [...lan, "/ip4/127.0.0.1/tcp/4001", "/ip4/8.8.4.4/tcp/4001", circuit];
  const out = orderBidAddrs(input).slice(0, 8);
  assert.equal(out[0], circuit);
  assert.equal(out[1], "/ip4/8.8.4.4/tcp/4001");
  assert.deepEqual(orderBidAddrs([]), []);
});

test("bidSelfAddrs waits for a relay reservation when the buyer only has private addresses", async () => {
  let addrs = ["/ip4/127.0.0.1/tcp/4001", "/ip4/192.168.0.5/tcp/4001"];
  let waited = 0;
  const p2p = {
    addrs: () => addrs,
    waitForRelayAddr: async () => { waited++; await sleep(20); addrs = [...addrs, "/dns4/relay.example.com/tcp/8443/wss/p2p/12D3KooWM2dGCJi6s7XqL1fkHi3hynprp92EpqYwQH7oC7auZ6XP/p2p-circuit"]; return true; },
  };
  const out = await Buyer.prototype.bidSelfAddrs.call({ p2p });
  assert.equal(waited, 1);
  assert.ok(out[0].includes("/p2p-circuit"), JSON.stringify(out));
  // buyers built without a real p2p (tests) still work
  const plain = await Buyer.prototype.bidSelfAddrs.call({ p2p: { addrs: () => ["/ip4/10.0.0.2/tcp/1"] } });
  assert.deepEqual(plain, ["/ip4/10.0.0.2/tcp/1"]);
});
