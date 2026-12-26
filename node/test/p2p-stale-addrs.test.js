// #32: a request carrying the peer's own current addresses must not also dial every address the peer store remembers
// from the peer's earlier runs (ports change on each start; dead UDP / LAN entries hang and ate the 10 s the accept gets).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCodNode, CodNode } from "../src/p2p.js";
import { multiaddr } from "@multiformats/multiaddr";

test("#32 request(): the peer's fresh addresses replace stale peer-store entries, so a restarted peer is reached at once", async () => {
  const a = await createCodNode({ home: fs.mkdtempSync(path.join(os.tmpdir(), "cod-sa-")), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: [] });
  const b = await createCodNode({ home: fs.mkdtempSync(path.join(os.tmpdir(), "cod-sb-")), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: [] });
  try {
    a.handle("/cod/test/1", async () => ({ ok: true }));
    // what B remembers of A from "earlier runs": many addresses that never answer (TEST-NET-1 blackholes: connect hangs, no refusal)
    const stale = Array.from({ length: 24 }, (_, i) => multiaddr(`/ip4/192.0.2.${i + 1}/tcp/${40000 + i}`));
    await b.node.peerStore.merge(a.node.peerId, { multiaddrs: stale });
    const t0 = Date.now();
    const res = await b.request(String(a.node.peerId), "/cod/test/1", { hi: 1 }, { timeoutMs: 5000, addrs: a.addrs() });
    assert.deepEqual(res, { ok: true });
    assert.ok(Date.now() - t0 < 3000, `reached in ${Date.now() - t0} ms`);
    const kept = (await b.node.peerStore.get(a.node.peerId)).addresses.map((x) => String(x.multiaddr));
    assert.ok(!kept.some((m) => m.includes("192.0.2.")), "stale addresses are gone");
  } finally { await a.stop(); await b.stop(); }
});
