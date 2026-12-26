// Lane G release adopter (design 5.3, GD11, RT-03c / RT-08c / RT-09a-d). The on-chain endorsement is the authority:
//  - the ReleaseRegistry is read on TWO independent RPCs (W-03); they must agree on the adoptable entry;
//  - nothing is considered while the sentinel halt is on, before activatesAt, or before this node's ring delay;
//  - anti-rollback: never a version <= the running one, never below the endorsed minimum;
//  - the artifact (from any mirror) must hash (sha256) to the endorsed artifactHash; a signature is only a second factor;
//  - RT1-16: the endorsed artifactHash is releaseHash(artifact, manifest): sha256 over the artifact's sha256 AND the
//    manifest (hosts, install scripts), so a mirror cannot serve a sanitized manifest; the manifest may not name
//    network hosts or install scripts this node does not allow;
//  - the owner approves on the local page (GD11) unless the owner policy says "auto for patch releases" (default ask);
//  - the artifact is only STAGED (written, never executed) until approval; the previous version is kept for rollback.
// Set selection is a user setting: nothing here changes which contract set the node uses (RT-08c).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const RING = { firstPct: 5, maxSec: 72 * 3600 };
const sha256 = (b) => "0x" + crypto.createHash("sha256").update(b).digest("hex");
const lc = (s) => String(s || "").toLowerCase();

/** RT1-16: the hash a release endorsement carries: sha256 of the canonical JSON { artifactSha256, hosts, installScripts }
 *  (lists sorted). The manifest is bound to the endorsement; the artifact is bound through its sha256 inside it. */
export function releaseHash(artifact, manifest = {}) {
  const m = { artifactSha256: sha256(artifact), hosts: [...(manifest.hosts || [])].map(String).sort(), installScripts: [...(manifest.installScripts || [])].map(String).sort() };
  return sha256(Buffer.from(JSON.stringify(m)));
}

/** Ring delay from a hash of the node id: the first RING.firstPct % adopt at activatesAt, the rest spread over maxSec. */
export function ringDelaySec(nodeId, ring = RING) {
  const h = crypto.createHash("sha256").update(String(nodeId)).digest();
  const x = h.readUInt32BE(0) % 10000;
  if (x < ring.firstPct * 100) return 0;
  return Math.floor((x / 10000) * ring.maxSec);
}

export class ReleaseAdopter {
  /**
   * readers: two objects { adoptable(): {idx, version, minVersion, artifactHash}, entry(idx): {activatesAt, status, version, minVersion, artifactHash, infoHash} }
   * fetch(urlOrHash) -> { artifact: Buffer, manifest: { hosts, installScripts } }; approvals: { request(o) } (agent-gate page)
   * state dir: current.json { version, path, prev }; stage dir: staged/<version>/artifact
   */
  constructor({ readers, fetch, approvals = null, dir, nodeId, currentVersion, policy = { patch: "ask" }, now = () => Math.floor(Date.now() / 1000), allowedHosts = [], allowedInstallScripts = [], health = async () => true, log = () => {} }) {
    if (!readers || readers.length < 2) throw new Error("the adopter needs two independent RPC readers");
    Object.assign(this, { readers, fetch, approvals, dir, nodeId, currentVersion: Number(currentVersion), policy, now, allowedHosts, allowedInstallScripts, health, log });
    this.report = [];
  }
  #note(status, extra = {}) {
    const r = { at: this.now(), status, ...extra };
    this.report.push(r);
    this.log("[adopter] " + status + (extra.why ? ": " + extra.why : ""));
    return r;
  }
  /** One look: returns { status, ... }. Never runs the artifact. */
  async check() {
    const [a, b] = await Promise.all(this.readers.map((r) => r.adoptable()));
    if (!a || !b) return this.#note("rpc_error", { why: "an RPC did not answer" });
    if (Number(a.version) !== Number(b.version) || lc(a.artifactHash) !== lc(b.artifactHash) || Number(a.idx) !== Number(b.idx)) return this.#note("rpc_mismatch", { why: "the two RPCs disagree on the adoptable release" });
    if (!Number(a.version)) return this.#note("none", { why: "no adoptable release (none endorsed, or halted)" });
    const v = Number(a.version), min = Number(a.minVersion);
    if (v <= this.currentVersion) return this.#note("up_to_date", { version: v });
    if (this.currentVersion < min) this.#note("below_min", { why: "running version is below the endorsed minimum " + min });
    const [ea, eb] = await Promise.all(this.readers.map((r) => r.entry(Number(a.idx) - 1)));
    if (Number(ea.activatesAt) !== Number(eb.activatesAt) || Number(ea.status) !== Number(eb.status)) return this.#note("rpc_mismatch", { why: "entry differs between RPCs" });
    if (Number(ea.status) !== 1) return this.#note("not_endorsed", { why: "entry is revoked" });
    const ready = Number(ea.activatesAt) + ringDelaySec(this.nodeId);
    if (this.now() < ready) return this.#note("waiting_ring", { version: v, readyAt: ready, ringDelaySec: ringDelaySec(this.nodeId) });
    return this.stage({ idx: Number(a.idx), version: v, minVersion: min, artifactHash: lc(a.artifactHash), infoHash: ea.infoHash });
  }
  /** Download + verify + stage. */
  async stage(rel) {
    if (rel.version <= this.currentVersion) return this.#note("rollback_refused", { why: "v" + rel.version + " is not newer than the running v" + this.currentVersion });
    if (rel.version < rel.minVersion) return this.#note("rollback_refused", { why: "below the endorsed minimum" });
    let got;
    try { got = await this.fetch(rel); } catch (e) { return this.#note("fetch_failed", { why: e.message }); }
    const m = got.manifest || {};
    const h = releaseHash(got.artifact, m);
    if (lc(h) !== lc(rel.artifactHash)) return this.#note("hash_mismatch", { why: "release hash (artifact sha256 + manifest) " + h + " != endorsed " + rel.artifactHash, version: rel.version });
    const hosts = (m.hosts || []).filter((x) => !this.allowedHosts.includes(x));
    const scripts = (m.installScripts || []).filter((x) => !this.allowedInstallScripts.includes(x));
    if (hosts.length || scripts.length) return this.#note("manifest_refused", { why: "new hosts " + JSON.stringify(hosts) + " / install scripts " + JSON.stringify(scripts) });
    const sd = path.join(this.dir, "staged", String(rel.version));
    fs.mkdirSync(sd, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(sd, "artifact"), got.artifact, { mode: 0o600 }); // data only: never chmod +x, never spawned here
    fs.writeFileSync(path.join(sd, "release.json"), JSON.stringify({ ...rel, sha256: h }), { mode: 0o600 });
    this.staged = { ...rel, dir: sd };
    const auto = this.policy.patch === "auto" && Math.floor(rel.version / 100) === Math.floor(this.currentVersion / 100);
    if (auto) return this.adopt();
    if (!this.approvals) return this.#note("approval_needed", { version: rel.version });
    const info = await this.approvals.request({ action: "adopt_release", title: "Update this node to release v" + rel.version, details: [["Version", "v" + this.currentVersion + " -> v" + rel.version], ["Endorsed on chain", "entry #" + rel.idx + " (checked on two RPCs)"], ["Release hash", rel.artifactHash + " (artifact + manifest match the download)"], ["Manifest hosts", JSON.stringify(m.hosts || [])], ["Install scripts", JSON.stringify(m.installScripts || [])], ["Minimum version", String(rel.minVersion)], ["Rollback", "the running version is kept and restored if the health check fails"]], passphrase: "if_set", exec: async () => this.adopt() });
    return this.#note("approval_pending", { version: rel.version, approval: info && (info.url || info.id) });
  }
  /** Swap after approval; health check; rollback on failure. */
  async adopt() {
    const s = this.staged;
    if (!s) throw new Error("nothing staged");
    if (s.version <= this.currentVersion) return this.#note("rollback_refused", { why: "already at v" + this.currentVersion });
    const curF = path.join(this.dir, "current.json");
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(curF, "utf8")); } catch {}
    fs.writeFileSync(curF, JSON.stringify({ version: s.version, path: s.dir, prev }), { mode: 0o600 });
    const ok = await this.health(s).catch(() => false);
    if (!ok) {
      fs.writeFileSync(curF, JSON.stringify(prev || { version: this.currentVersion }), { mode: 0o600 });
      return this.#note("rolled_back", { version: s.version, why: "health check failed" });
    }
    this.currentVersion = s.version;
    return this.#note("adopted", { version: s.version });
  }
}

/** Reader over a ReleaseRegistry ethers contract. */
export function registryReader(rr) {
  return {
    adoptable: async () => { const r = await rr.adoptable(); return { idx: Number(r[0]), version: Number(r[1]), minVersion: Number(r[2]), artifactHash: r[3] }; },
    entry: async (i) => { const e = await rr.entry(i); return { kind: Number(e.kind), status: Number(e.status), activatesAt: Number(e.activatesAt), version: Number(e.version), minVersion: Number(e.minVersion), artifactHash: e.artifactHash, infoHash: e.infoHash }; },
  };
}
