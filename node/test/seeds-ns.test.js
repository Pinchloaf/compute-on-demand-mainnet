// Seed discovery on a simulated internet with real public addresses (unprivileged network namespaces, test/netsim/pubnet.sh):
// public nodes are confirmed by AutoNAT v2, become seed candidates, and the first node verifies them by peer exchange; its
// exported list holds public addresses only (no loopback / LAN); the first node dies and a brand-new node that only knows
// the dead address joins through the signed list fetched from a mirror, then learns the rest by peer exchange.
// Needs: unshare + nsenter. Skipped otherwise.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SimNode, until } from "./netsim/drive.mjs";
import * as S from "../src/seeds.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const NET = path.join(here, "netsim", "pubnet.sh");
const canNs = spawnSync("unshare", ["-Urn", "true"]).status === 0 && spawnSync("sh", ["-c", "command -v nsenter"]).status === 0;
const skip = !canNs ? "no unprivileged namespaces (unshare -Urn)" : false;

test("seeds on a public network: AutoNAT-confirmed candidates, public-only export, join via signed mirror after the first node dies", { skip, timeout: 240000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-pubnet-"));
  const netEnv = { ...process.env, NETSIM_DIR: dir };
  const up = spawnSync("bash", [NET, "up"], { env: netEnv, encoding: "utf8" });
  assert.equal(up.status, 0, up.stderr);
  const env = { COD_PUBLIC_BOOTSTRAP: "0", COD_RELAY_TOPUP_MS: "2000", COD_SEED_ASK_INTERVAL_MS: "5000", COD_SEED_REFRESH_MS: "3000", COD_DEBUG_SEEDS: "1", COD_SEED_PER_SUBNET: "8" }; // all simulated hosts share one /24
  process.env.COD_SEED_PER_SUBNET = "8"; // the export below runs in this process too
  const nodes = [];
  let mirror = null;
  const seedOpts = { minUptimeMs: 0, chainId: 84532, network: "base-sepolia" };
  const start = async (ns, cfg) => { const n = await new SimNode(ns, { home: path.join(dir, "homes", ns), ...cfg, seeds: { ...seedOpts, ...(cfg.seeds || {}) } }, { nsDir: dir, env }).ready; nodes.push(n); return n; };
  try {
    const R1 = await start("R1", {});
    const boot = [`/ip4/34.120.0.10/tcp/4001/p2p/${R1.peerId}`];
    const R2 = await start("R2", { bootstrap: boot });
    const R3 = await start("R3", { bootstrap: boot });
    const R4 = await start("R4", { bootstrap: boot });
    // 1. AutoNAT confirms the public nodes; they advertise themselves; R1 verifies them by peer exchange
    assert.ok(await until(async () => (await R2.call("seeds")).self.length > 0, 90000), "R2 became a seed candidate (AutoNAT)");
    assert.ok(await until(async () => (await R1.call("seeds")).servable.length >= 3, 90000, 1000), "R1 verified R2..R4: " + JSON.stringify(await R1.call("seeds")) + "\nR1 log: " + R1.stderr.join("").split("\n").filter((l) => /seeds/.test(l)).slice(-30).join("\n") + "\nR2 peer " + R2.peerId);
    const self2 = (await R2.call("seeds")).self;
    assert.ok(self2.every((a) => a.startsWith("/ip4/34.120.0.20/")), "only the confirmed public address is advertised: " + self2.join(" "));
    // 2. export (what `cod-node seeds export --sign` does): public addresses only
    const key = S.generateSeedKey();
    const doc = await R1.call("exportList", { chainId: 84532, network: "base-sepolia" });
    const flat = doc.seeds.flatMap((s) => s.addrs);
    assert.ok(flat.length >= 3 && flat.every((a) => /^\/ip4\/34\.120\.0\.\d+\//.test(a)), "public only: " + flat.join(" "));
    fs.writeFileSync(path.join(dir, "list.json"), JSON.stringify(S.signSeedList(doc, key.privateKeyPem)));
    // mirror: plain HTTP server in the "internet core" (http allowed for this test via allowHttp)
    mirror = spawn("bash", [NET, "exec", "world", process.execPath, "-e", `require("http").createServer((q,s)=>{s.end(require("fs").readFileSync(${JSON.stringify(path.join(dir, "list.json"))}))}).listen(8080,"34.120.0.1")`], { env: netEnv, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 1000));
    // 3. the first node dies; a brand-new node (R5) only knows its address, the mirror and the public key
    R1.kill();
    const N = await start("R5", { bootstrap: boot, seeds: { mirrors: ["http://34.120.0.1:8080/list.json"], keys: [key.publicKey], allowHttp: true } });
    assert.ok(await until(async () => (await N.status()).peers.length > 0, 60000, 1000), "joined without the first node");
    const st = await N.call("seeds");
    assert.ok(st.external && st.external.length >= 3 && st.listSeq === doc.seq, "came in through the signed list");
    // 4. peer exchange: N verifies the seeds it reaches itself
    assert.ok(await until(async () => (await N.call("seeds")).servable.length >= 2, 60000, 1000), "N verified seeds by exchange");
    // 5. a second newcomer that only knows N (not the list) still learns every seed from N by exchange
    const M = await start("R6", { bootstrap: [`/ip4/34.120.0.50/tcp/4001/p2p/${N.peerId}`] });
    assert.ok(await until(async () => (await M.call("seeds")).known.filter((id) => [R2.peerId, R3.peerId, R4.peerId].includes(id)).length >= 2, 60000, 1000), "M learned seeds from N");
  } finally {
    for (const n of nodes) n.kill();
    try { mirror?.kill(); } catch {}
    spawnSync("bash", [NET, "down"], { env: netEnv });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
