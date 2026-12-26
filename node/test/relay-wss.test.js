// WebSocket relay behind an HTTPS tunnel / reverse proxy (Tailscale Funnel): the relay listens on plain ws on
// 127.0.0.1 and announces a public /dns4/.../wss address; buyers and sellers dial DNS ws/wss addresses and reserve
// circuit-relay slots through them, also in LAN mode (the easy installer's default) and when the name resolves to a
// loopback / non-public address.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { multiaddr } from "@multiformats/multiaddr";
import { WebSockets as WsMatch, WebSocketsSecure as WssMatch } from "@multiformats/multiaddr-matcher";
import { createCodNode, localDialGater, sanitizeDialAddrs } from "../src/p2p.js";
import { isPublicAddr } from "../src/relaynet.js";

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-wss-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
async function until(fn, ms = 10000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(200); } return false; }

test("ws dial filter keeps DNS ws/wss addresses (incl. names that resolve to loopback)", () => {
  const addrs = ["/dns4/localhost/tcp/4003/ws", "/dns4/relay.example.com/tcp/8443/wss", "/dns4/localhost/tcp/8443/wss", "/ip4/127.0.0.1/tcp/4003/ws"].map((a) => multiaddr(a));
  for (const a of addrs) assert.ok(WsMatch.exactMatch(a) || WssMatch.exactMatch(a), String(a));
  assert.ok(WssMatch.exactMatch(multiaddr("/dns4/relay.example.com/tcp/8443/wss/p2p/12D3KooWNo78qkLcuTMrtD3TzfG8ueMHtwuPaKKiXPEvy37fbEzN")));
});

test("DNS wss relay addresses count as public and pass the dial sanitizer on internet networks", () => {
  const a = "/dns4/relay.example.com/tcp/8443/wss/p2p/12D3KooWNo78qkLcuTMrtD3TzfG8ueMHtwuPaKKiXPEvy37fbEzN";
  assert.ok(isPublicAddr(a));
  assert.deepEqual(sanitizeDialAddrs([a], { lan: false }), [a]);
  assert.deepEqual(sanitizeDialAddrs([a], { lan: true }), [a]);
});

test("relay: plain ws listener on 127.0.0.1 announces the configured public wss address", async () => {
  const port = await freePort();
  const relay = await createCodNode({ home: home(), listen: [`/ip4/127.0.0.1/tcp/${port}/ws`], announce: ["/dns4/relay.example.com/tcp/8443/wss"], relay: true, mdns: false, seeds: false });
  try {
    const id = relay.node.peerId.toString();
    assert.ok(relay.addrs().includes(`/dns4/relay.example.com/tcp/8443/wss/p2p/${id}`), JSON.stringify(relay.addrs()));
    assert.ok(relay.node.getProtocols().includes("/libp2p/circuit/relay/0.2.0/hop"), "explicit relay speaks hop");
  } finally { await relay.node.stop(); }
});

for (const lan of [false, true]) {
  test(`clients (lan=${lan}) dial a DNS ws relay that resolves to loopback, reserve a slot, and meet over /p2p-circuit`, async () => {
    const port = await freePort();
    const relay = await createCodNode({ home: home(), listen: [`/ip4/127.0.0.1/tcp/${port}/ws`], announce: [`/dns4/localhost/tcp/${port}/ws`], relay: true, mdns: false, seeds: false });
    const rid = relay.node.peerId.toString();
    const ra = `/dns4/localhost/tcp/${port}/ws/p2p/${rid}`;
    const mk = () => createCodNode({ home: home(), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, seeds: false, lan, bootstrap: [ra], relays: [ra] });
    const A = await mk(), B = await mk();
    try {
      // direct dial of the DNS address (the internet-mode gater must not reject it because it resolves to 127.0.0.1... 
      // it is a configured bootstrap/relay address)
      const conn = await B.node.dial(multiaddr(ra), { signal: AbortSignal.timeout(8000) });
      assert.equal(conn.remotePeer.toString(), rid);
      const reserved = (c) => c.addrs().some((a) => a.includes("/p2p-circuit") && a.includes(rid));
      assert.ok(await until(() => reserved(A) && reserved(B), 15000), `both reserved: A ${A.addrs()} B ${B.addrs()}`);
      const circuit = multiaddr(A.addrs().find((a) => a.includes("/p2p-circuit") && a.includes(rid)));
      const rc = await B.node.dial(circuit, { signal: AbortSignal.timeout(10000) });
      assert.equal(rc.remotePeer.toString(), A.node.peerId.toString());
      assert.ok(rc.remoteAddr.toString().includes("/p2p-circuit"), rc.remoteAddr.toString());
    } finally { await A.node.stop(); await B.node.stop(); await relay.node.stop(); }
  });
}

test("internet-mode gater: a DNS relay address is not denied; loopback IP literals stay denied unless configured", () => {
  const g = localDialGater(["/dns4/localhost/tcp/4003/ws/p2p/12D3KooWNo78qkLcuTMrtD3TzfG8ueMHtwuPaKKiXPEvy37fbEzN"]);
  assert.equal(g.denyDialMultiaddr(multiaddr("/dns4/localhost/tcp/4003/ws")), false);
  assert.equal(g.denyDialMultiaddr(multiaddr("/ip4/127.0.0.1/tcp/4003/ws")), true);
});

