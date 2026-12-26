// One simulated PC for the relay-network test, run inside its namespace. JSON-lines control on stdin/stdout.
import readline from "node:readline";
import { createCodNode } from "../../src/p2p.js";
import { multiaddr } from "@multiformats/multiaddr";
const cfg = JSON.parse(process.argv[2]);
const logs = [];
const cod = await createCodNode({ mdns: false, listen: ["/ip4/0.0.0.0/tcp/4001"], ...cfg, log: (m) => { logs.push(m); process.stderr.write(`[${cfg.name}] ${m}\n`); } });
await cod.handle("/cod-test/echo/1", async (req, from, conn) => ({ echo: req, by: cod.peerId, via: conn.remoteAddr.toString(), limited: !!conn.limits }));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const cmds = {
  status: async () => ({
    peerId: cod.peerId, addrs: cod.addrs(), relayOn: !!cod.relayNet?.relayOn, reservedOn: [...(cod.relayNet?.reservedOn() || [])],
    peers: cod.node.getPeers().map(String), logs,
    meta: (cod.node.components?.addressManager?.getAddressesWithMetadata?.() || []).map((a) => ({ a: a.multiaddr.toString(), type: a.type, verified: a.verified })),
    conns: cod.node.getConnections().map((c) => ({ peer: c.remotePeer.toString(), addr: c.remoteAddr.toString(), limited: !!c.limits, dir: c.direction })),
  }),
  provide: async ({ cap }) => cod.provide([cap]),
  find: async ({ cap }) => cod.findProviders(cap, { timeoutMs: 8000 }),
  request: async ({ peer, addrs, body }) => cod.request(peer, "/cod-test/echo/1", body, { addrs, timeoutMs: 20000 }),
  ensureConnected: async () => cod.ensureConnected(),
  // seed discovery (test/seeds-ns.test.js)
  seeds: async () => ({ self: cod.seeds?.selfSeed() || [], servable: cod.seeds?.book.servable() || [], known: [...(cod.seeds?.book.seeds.keys() || [])], listSeq: cod.seeds?.book.listSeq || 0, external: cod.seeds?.external?.seeds || null }),
  exportList: async (o) => { const { buildSeedList } = await import("../../src/seeds.js"); cod.seeds.tick(); return buildSeedList(cod.seeds.book, { minAgeMs: 0, ...o }); },
  stop: async () => { await cod.stop(); setTimeout(() => process.exit(0), 100); return true; },
};
out({ ready: true, peerId: cod.peerId });
readline.createInterface({ input: process.stdin }).on("line", async (l) => {
  const { id, cmd, args } = JSON.parse(l);
  try { out({ id, ok: await cmds[cmd](args || {}) }); } catch (e) { out({ id, error: String(e.message || e) }); }
});
