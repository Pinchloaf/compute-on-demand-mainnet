// Relay network in a simulated internet (unprivileged user + network namespaces, see test/netsim/net.sh):
// public nodes become relays on their own (AutoNAT v2), NATed nodes reserve on them, a buyer behind another NAT
// reaches a NATed provider, a relay dies and the provider fails over, a public buyer gets a direct connection
// (DCUtR), and a restarted node rejoins from its persisted peer store while the bootstrap node is down.
// Needs: unshare + nsenter (util-linux) and iptables (COD_NETSIM_IPTABLES=<path> if not on PATH). Skipped otherwise.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SimNode, until } from "./netsim/drive.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const NET = path.join(here, "netsim", "net.sh");
const ipt = process.env.COD_NETSIM_IPTABLES || ["iptables-nft", "iptables"].find((b) => spawnSync("sh", ["-c", `command -v ${b}`]).status === 0);
const canNs = spawnSync("unshare", ["-Urn", "true"]).status === 0 && spawnSync("sh", ["-c", "command -v nsenter"]).status === 0;
const skip = !canNs ? "no unprivileged namespaces (unshare -Urn)" : !ipt ? "no iptables (set COD_NETSIM_IPTABLES)" : false;

test("relay network: auto relays, reservations, NAT-to-NAT job path, failover, DCUtR reversal, peer-store rejoin", { skip, timeout: 240000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-netsim-"));
  const netEnv = { ...process.env, NETSIM_DIR: dir, IPT: ipt };
  const up = spawnSync("bash", [NET, "up"], { env: netEnv, encoding: "utf8" });
  assert.equal(up.status, 0, up.stderr);
  const env = { COD_RELAY_TOPUP_MS: "2000", COD_PUBLIC_BOOTSTRAP: "0" };
  const nodes = [];
  const start = async (ns, cfg) => { const n = await new SimNode(ns, { home: path.join(dir, "homes", ns), ...cfg }, { nsDir: dir, env }).ready; nodes.push(n); return n; };
  try {
    // R1 = first seed (e.g. Darren's PC with a forwarded port); every other node only knows R1
    const R1 = await start("R1", {});
    const boot = [`/ip4/34.120.0.10/tcp/4001/p2p/${R1.peerId}`];
    const R2 = await start("R2", { bootstrap: boot });
    const P = await start("P", { bootstrap: boot }); // provider behind home NAT A
    const B = await start("B", { bootstrap: boot }); // buyer behind home NAT B

    // 1. public nodes turn relay mode on by themselves, NATed nodes do not
    assert.ok(await until(async () => (await R1.status()).relayOn && (await R2.status()).relayOn, 60000), "R1 and R2 became relays (AutoNAT v2)");
    assert.ok((await R1.status()).logs.some((l) => /RELAY MODE ON/.test(l)), "relay mode is logged");
    assert.equal((await P.status()).relayOn, false, "NATed provider is not a relay");

    // 2. the NATed provider keeps 2 reservations (R1 + R2, R2 found via the network, not configured)
    assert.ok(await until(async () => (await P.status()).reservedOn.length >= 2, 120000), "provider holds 2 reservations");
    assert.deepEqual(new Set((await P.status()).reservedOn), new Set([R1.peerId, R2.peerId]));

    // 3. the buyer (other NAT) finds the provider on the DHT and reaches it through a relay
    await P.call("provide", { cap: "/cod/test" });
    const found = await until(async () => { const f = await B.call("find", { cap: "/cod/test" }); return f.find((x) => x.peerId === P.peerId); }, 30000);
    assert.ok(found && found.addrs.some((a) => a.includes("/p2p-circuit")), "provider record has relayed addresses");
    const r1 = await B.call("request", { peer: P.peerId, addrs: found.addrs, body: { n: 1 } });
    assert.equal(r1.echo.n, 1);
    assert.equal(r1.limited, true, "NAT-to-NAT goes through the relay (no hole punch between two NATs)");

    // 4. failover: R1 dies; a new public node R3 appears; the provider ends up on R2 + R3 and stays reachable
    const R3 = await start("R3", { bootstrap: [`/ip4/34.120.0.20/tcp/4001/p2p/${R2.peerId}`] });
    assert.ok(await until(async () => (await R3.status()).relayOn, 60000), "R3 became a relay");
    R1.kill();
    assert.ok(await until(async () => { const s = await P.status(); return s.reservedOn.length >= 2 && !s.reservedOn.includes(R1.peerId); }, 90000), "provider replaced the dead relay");
    const viaR = (await P.status()).addrs.filter((a) => a.includes("/p2p-circuit") && !a.includes(R1.peerId) && /34\.120\.0\.\d+\/tcp/.test(a));
    const r2 = await B.call("request", { peer: P.peerId, addrs: viaR, body: { n: 2 } });
    assert.equal(r2.echo.n, 2, "buyer reaches the provider after failover");

    // 5. DCUtR: a buyer with a public address gets a direct connection to the NATed provider (connection reversal)
    const r3 = await R3.call("request", { peer: P.peerId, addrs: viaR, body: { n: 3 } });
    assert.equal(r3.echo.n, 3);
    assert.ok(await until(async () => (await R3.status()).conns.some((c) => c.peer === P.peerId && !c.limited), 20000), "relayed connection upgraded to direct");

    // 6. rejoin: buyer restarts with only the dead R1 as bootstrap, and reconnects from its persisted peer store
    await B.call("stop").catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    const B2 = await start("B", { bootstrap: boot });
    assert.ok(await until(async () => (await B2.status()).peers.length > 0, 40000), "rejoined without a live bootstrap node");
    const r4 = await B2.call("request", { peer: P.peerId, addrs: viaR, body: { n: 4 } });
    assert.equal(r4.echo.n, 4);
  } finally {
    for (const n of nodes) n.kill();
    spawnSync("bash", [NET, "down"], { env: netEnv });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
