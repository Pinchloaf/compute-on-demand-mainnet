// Relay-network units (no namespaces): env switches, address classification, the gated relay server.
import test from "node:test";
import assert from "node:assert";
import { relayNetConfig, isPublicAddr, PUBLIC_LIBP2P_BOOTSTRAP } from "../src/relaynet.js";
import { createCodNode, RELAY_HOP } from "../src/p2p.js";
import { until } from "./netsim/drive.mjs";

test("relayNetConfig: everything on by default, each part can be switched off", () => {
  const d = relayNetConfig({});
  assert.deepEqual([d.upnp, d.autonat, d.autoRelayServer, d.quic, d.persistPeers, d.publicBootstrap, d.reservations], [true, true, true, true, true, true, 2]);
  const off = relayNetConfig({ COD_UPNP: "0", COD_AUTONAT: "0", COD_AUTO_RELAY: "0", COD_QUIC: "0", COD_PERSIST_PEERS: "0", COD_PUBLIC_BOOTSTRAP: "0", COD_RELAY_RESERVATIONS: "9" });
  assert.deepEqual([off.upnp, off.autonat, off.autoRelayServer, off.quic, off.persistPeers, off.publicBootstrap, off.reservations], [false, false, false, false, false, false, 3]);
  assert.equal(relayNetConfig({ COD_RELAY_SERVER: "0" }).autoRelayServer, false, "COD_RELAY_SERVER=0 also turns automatic relaying off");
  assert.equal(relayNetConfig({}).maxReservations, 32, "home-PC reservation cap");
  assert.ok(PUBLIC_LIBP2P_BOOTSTRAP.every((a) => a.startsWith("/dnsaddr/bootstrap.libp2p.io/p2p/")));
});

test("isPublicAddr", () => {
  for (const a of ["/ip4/34.120.0.10/tcp/4001", "/dns4/relay.example.com/tcp/443/wss", "/ip6/2a01:4f8::1/tcp/4001", "/ip4/153.66.57.28/udp/4001/quic-v1"]) assert.ok(isPublicAddr(a), a);
  for (const a of ["/ip4/192.168.1.10/tcp/4001", "/ip4/10.0.0.5/tcp/1", "/ip4/127.0.0.1/tcp/1", "/ip4/100.64.1.1/tcp/1", "/ip4/172.20.0.1/tcp/1", "/dns4/localhost/tcp/1", "/ip6/::1/tcp/1", "/ip6/fd00::1/tcp/1", "/ip4/34.120.0.10/tcp/4001/p2p/12D3KooWJWtqFRtKfCPkba1wtyBU7WWDi3D1aj6qioTx15RQGsFR/p2p-circuit"]) assert.ok(!isPublicAddr(a), a);
});

test("gated relay server: off until the node is public, then it speaks the hop protocol; COD_AUTO_RELAY=0 keeps it off", async () => {
  const pub = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, announce: ["/ip4/34.120.0.99/tcp/4001"], relayNet: { autoRelayServer: true, quic: false }, log: () => {} });
  const optOut = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, announce: ["/ip4/34.120.0.98/tcp/4001"], relayNet: { autoRelayServer: false, quic: false }, log: () => {} });
  try {
    assert.ok(await until(() => pub.relayNet.relayOn, 5000), "owner-announced public address -> relay on");
    assert.ok(pub.node.getProtocols().includes(RELAY_HOP));
    await pub.relayNet.gated.disable();
    assert.ok(!pub.node.getProtocols().includes(RELAY_HOP), "disable withdraws the hop protocol");
    await pub.relayNet.gated.enable();
    assert.ok(pub.node.getProtocols().includes(RELAY_HOP), "and enable brings it back");
    assert.ok(!optOut.node.getProtocols().includes(RELAY_HOP), "opted-out node never relays");
    assert.equal(optOut.relayNet.relayOn, false);
  } finally { await pub.stop(); await optOut.stop(); }
});
