"use strict";
// Agent hosting on the worker: sandboxed per-session containers.
// Consent: hosting is OFF by default and separate from job consent. It is turned on either
//   (a) with the owner passphrase, or
//   (b) by an agent, if the owner granted "agent autonomy" with the "hosting" scope (set once with
//       the passphrase; revocable any time without it). Agent-enabled hosting is clamped to the
//       owner's autonomy ceiling.
// Note: local files are policy, not a security boundary against a malicious agent running as the
// same OS user; run the worker as its own OS user/service for that (see README).
const { spawn, execFile } = require("node:child_process");
const PRIV = require("./privacy.cjs");
const crypto = require("node:crypto");
const C = require("./config.cjs");
const Gate = require("./runtime-gate.cjs"); // fix-ops-w1 D-01/D-02: runc / NVIDIA toolkit / ROCm version floors
const GPU = require("./gpu.cjs"); // vendor-neutral GPU discovery (NVIDIA + AMD)
const R = require("./resources.cjs"); // live free RAM / VRAM (fix-ops-w1)

const APPROVED_IMAGES = {
  // D-06 (fix-ops-w1): each approved tag runs pinned to its multi-arch index digest (Docker Hub), so a moved tag or
  // a compromised upstream push is not picked up silently. scripts/security/image-digests.mjs (weekly CI) reports drift;
  // bump a digest only after reviewing the new image (trivy job in CI). Node digest refreshed 2026-12-28 after Debian
  // security updates; CI then rebuilds docker/node-session.Dockerfile on top of this pin to clear npm CVEs.
  "node:22-bookworm-slim": { gpu: false, digest: "sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e" },
  "python:3.12-slim": { gpu: false, digest: "sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016" },
  "nvidia/cuda:12.6.3-runtime-ubuntu24.04": { gpu: "nvidia", digest: "sha256:92906d87596d638d35015c6353053121bd299d25943b875763321653884ba924" },
  "rocm/dev-ubuntu-24.04:7.2.4": { gpu: "amd", digest: "sha256:bdc8e61026cbb844ede93d44d2c50055f51ebb2041906b60182bf3bee3139054" }, // AMD ROCm user space (host needs amdgpu + /dev/kfd; see gpu.cjs)
};
/** D-06: the reference docker runs for an approved image: tag@digest (Docker uses the digest; the tag stays for humans). */
function imageRef(name) {
  const e = APPROVED_IMAGES[name];
  if (!e || !/^sha256:[0-9a-f]{64}$/.test(e.digest || "")) throw Error("image not approved or not pinned: " + name);
  return name + "@" + e.digest;
}
// Audit t346 #12: the worker's own helper and egress-proxy containers run the same pinned image, never the bare tag.
const HELPER_IMAGE_NAME = "node:22-bookworm-slim";
const NETS = ["none", "allowlist", "internet"];
const LIMITS = { maxSessions: 8, maxCpus: 16, maxRamGb: 64, maxGpus: 2, maxDiskGb: 100 };
const SESSION_UID = "10001:10001";

function sanitize(h = {}, ceiling = null) {
  const num = (v, max, d) => Math.max(0, Math.min(max, Number.isFinite(Number(v)) ? Number(v) : d));
  const out = {
    enabled: h.enabled !== false,
    maxSessions: Math.round(num(h.maxSessions, LIMITS.maxSessions, 1)),
    maxCpus: num(h.maxCpus, LIMITS.maxCpus, 2),
    maxRamGb: num(h.maxRamGb, LIMITS.maxRamGb, 4),
    maxGpus: Math.round(num(h.maxGpus, LIMITS.maxGpus, 0)),
    maxDiskGb: num(h.maxDiskGb, LIMITS.maxDiskGb, 10),
    allowedHours: require("./daemon-hours.cjs").validHours(h.allowedHours) ? h.allowedHours : "00:00-24:00",
    networkPolicies: Array.isArray(h.networkPolicies) ? h.networkPolicies.filter((n) => NETS.includes(n)) : ["none"],
    allowedImages: Array.isArray(h.allowedImages) ? h.allowedImages.filter((i) => APPROVED_IMAGES[i]) : Object.keys(APPROVED_IMAGES).filter((i) => !APPROVED_IMAGES[i].gpu),
  };
  if (!out.networkPolicies.includes("none")) out.networkPolicies.unshift("none");
  const clamped = [];
  if (ceiling) {
    for (const k of ["maxSessions", "maxCpus", "maxRamGb", "maxGpus", "maxDiskGb"]) if (out[k] > ceiling[k]) (out[k] = ceiling[k]), clamped.push(k);
    for (const k of ["networkPolicies", "allowedImages"]) {
      const n = out[k].length;
      out[k] = out[k].filter((x) => ceiling[k].includes(x));
      if (out[k].length < n) clamped.push(k);
    }
    if (ceiling.allowedHours !== "00:00-24:00" && out.allowedHours !== ceiling.allowedHours) (out.allowedHours = ceiling.allowedHours), clamped.push("allowedHours");
  }
  return { hosting: out, clamped };
}

// ---------------------------------------------------------------- consent / autonomy (local)
function ownerOk(env, passphrase) {
  const consent = C.read("consent.json", null, env);
  if (!consent) return false;
  return !!(passphrase && C.checkOwnerSecret(env, passphrase, consent.ownerSecretHash)); // shared lockout (R1-9)
}
function grantAutonomy(env, { passphrase, scopes = ["hosting"], hostingCeiling = {}, grantedBy = "owner" } = {}) {
  if (!C.read("consent.json", null, env)) throw Error("No owner consent on this PC yet (cod-worker consent)");
  if (!ownerOk(env, passphrase)) throw Object.assign(Error("Granting agent autonomy needs the PC owner's passphrase"), { code: "owner_approval_required" });
  const doc = { enabled: true, scopes: scopes.filter((s) => ["hosting"].includes(s)), hostingCeiling: sanitize({ ...hostingCeiling, enabled: true }).hosting, grantedBy: String(grantedBy).slice(0, 80), grantedAt: new Date().toISOString() };
  C.write("autonomy.json", doc, env, { secret: true });
  return doc;
}
function revokeAutonomy(env) {
  const doc = { enabled: false, revokedAt: new Date().toISOString() };
  C.write("autonomy.json", doc, env, { secret: true });
  const h = C.read("hosting.json", null, env);
  if (h && h.enabled && h.enabledBy === "agent-autonomy") C.write("hosting.json", { ...h, enabled: false, disabledReason: "autonomy revoked" }, env);
  return doc;
}
function autonomy(env) {
  return C.read("autonomy.json", { enabled: false }, env) || { enabled: false };
}
// enable_hosting: owner passphrase, or autonomy with the "hosting" scope (clamped to ceiling).
function enableLocal(env, { passphrase, hosting = {} } = {}) {
  if (!C.read("consent.json", null, env)) throw Error("No owner consent on this PC yet (cod-worker consent)");
  if (hosting.enabled === false) return disableLocal(env);
  let via;
  let ceiling = null;
  if (ownerOk(env, passphrase)) via = "owner-passphrase";
  else {
    const a = autonomy(env);
    if (a.enabled && (a.scopes || []).includes("hosting")) [via, ceiling] = ["agent-autonomy", a.hostingCeiling];
    else throw Object.assign(Error("Enabling hosting needs the PC owner's approval: the owner passphrase, or an owner autonomy grant with the 'hosting' scope (cod-worker autonomy grant)."), { code: "owner_approval_required" });
  }
  const { hosting: h, clamped } = sanitize(hosting, ceiling);
  const doc = { ...h, enabledBy: via, enabledAt: new Date().toISOString() };
  C.write("hosting.json", doc, env);
  return { hosting: doc, enabledBy: via, clampedToOwnerCeiling: clamped };
}
function disableLocal(env) {
  const doc = { ...(C.read("hosting.json", {}, env) || {}), enabled: false, disabledAt: new Date().toISOString() };
  C.write("hosting.json", doc, env);
  return { hosting: doc };
}
function localHosting(env) {
  const h = C.read("hosting.json", null, env);
  return h && h.enabled ? h : null;
}

// ---------------------------------------------------------------- container runtime
// Pure: the exact `docker` argv for a session. Exported for tests and audit.
// Scratch storage at /work always has an enforced size (outside audit #5):
//   "loop"  (default): a per-session ext4 filesystem in a sparse image file, loop-mounted by the Docker
//           daemon as a named volume. Writes beyond disk_gb fail with ENOSPC. The image is deleted on stop.
//   "tmpfs": RAM-backed tmpfs of disk_gb (memory limit grows by disk_gb; it counts toward the RAM share).
// A plain named volume (no quota) is never used. The size is verified with df after start.
const DISK_MODES = ["loop", "tmpfs"];
const SAFE_ID = /^[A-Za-z0-9_.-]{1,64}$/;
// Hardening (sec-2): the container spec is type-checked where it is used, not only by the callers' normalizers
// (normalizeHostSpec, the hub's normalizeSpec). Before, a value such as gpus: "all" from a caller that skipped normalization
// made localFits add strings ("0all" > maxGpus is false, so it passed) and reached docker. Returns an error string or null.
function specError(spec) {
  if (!spec || typeof spec !== "object") return "spec must be an object";
  const num = (k, { int = false, min = 0, gt = false } = {}) => {
    const v = spec[k];
    if (typeof v !== "number" || !Number.isFinite(v) || (gt ? v <= min : v < min) || (int && !Number.isInteger(v))) return `spec.${k} must be a finite ${int ? "integer" : "number"} ${gt ? ">" : ">="} ${min}`;
    return null;
  };
  return num("cpus", { gt: true }) || num("ram_gb", { gt: true }) || num("gpus", { int: true }) || num("disk_gb") || (["none", "allowlist", "internet"].includes(spec.network) ? null : "spec.network must be none, allowlist or internet");
}
function buildRunArgs(id, spec, { egressHost, storageOpt = false, disk = "loop", maxSeconds = 1800, now = Date.now(), ipv6Off = true, gpu = null } = {}) {
  if (!spec || !APPROVED_IMAGES[spec.image]) throw Error("image not approved: " + (spec && spec.image));
  const se = specError(spec);
  if (se) throw Error("bad container spec: " + se);
  if (!SAFE_ID.test(String(id))) throw Error("bad session id");
  if (!DISK_MODES.includes(disk)) throw Error("unknown disk mode " + disk);
  const name = `cod-sess-${id}`;
  const ramMb = Math.round(spec.ram_gb * 1024) + (disk === "tmpfs" ? Math.round(spec.disk_gb * 1024) : 0);
  const life = Math.max(60, Math.ceil(maxSeconds)) + 120; // container-side expiry, independent of the worker process
  const work = disk === "tmpfs"
    ? ["--tmpfs", `/work:rw,nosuid,nodev,size=${Math.round(spec.disk_gb * 1024)}m,uid=10001,gid=10001,mode=0700`]
    : ["--mount", `type=volume,src=cod-scratch-${id},dst=/work`];
  const a = ["run", "-d", "--name", name, "--hostname", "sandbox", "--label", `cod.session=${id}`, "--label", `cod.expires=${Math.floor(now / 1000) + life}`,
    "--user", SESSION_UID, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=256m",
    ...work, "--workdir", "/work", "-e", "HOME=/work",
    "--pids-limit", "256", "--memory", `${ramMb}m`, "--memory-swap", `${ramMb}m`,
    "--cpus", String(spec.cpus), "--ulimit", "nofile=1024:2048", "--init", "--stop-timeout", "5"];
  if (storageOpt && spec.disk_gb) a.push("--storage-opt", `size=${spec.disk_gb}G`); // honoured on overlay2+xfs(pquota); ignored with a warning elsewhere
  if (spec.gpus > 0) {
    // Vendor-specific GPU access (fix-ops-w1). NVIDIA: the toolkit's --gpus. AMD/ROCm: pass through /dev/kfd and the card's
    // DRI render node(s) and add the groups that own them (AMD's documented docker flags), never --privileged.
    const want = APPROVED_IMAGES[spec.image].gpu === "amd" ? "amd" : "nvidia";
    if (gpu && gpu.vendor && gpu.vendor !== want) throw Error(`image ${spec.image} needs an ${want === "amd" ? "AMD" : "NVIDIA"} GPU; this host's GPU container runtime is ${gpu.vendor}`);
    if (want === "nvidia") a.push("--gpus", `count=${spec.gpus}`);
    else {
      if (!gpu || gpu.vendor !== "amd" || !Array.isArray(gpu.devices)) throw Error("an AMD GPU session needs the AMD devices detected on this host (/dev/kfd + a render node)");
      for (const d of gpu.devices) if (!GPU.DEVICE_OK.test(d)) throw Error("forbidden device passthrough " + d);
      const renders = gpu.devices.filter((d) => /^\/dev\/dri\/renderD\d+$/.test(d));
      if (!gpu.devices.includes("/dev/kfd") || renders.length < spec.gpus) throw Error(`not enough AMD GPUs for gpus=${spec.gpus}`);
      for (const d of [...gpu.devices.filter((x) => !/^\/dev\/dri\/renderD\d+$/.test(x)), ...renders.slice(0, spec.gpus)]) a.push(`--device=${d}`);
      for (const g of gpu.groups || []) if (Number.isInteger(g) && g > 0) a.push("--group-add", String(g));
    }
  }
  if (spec.network === "none") a.push("--network", "none");
  else {
    // Internal network: no route out except the egress proxy sidecar on the same network. Audit #2: IPv6 is off inside the
    // sandbox (an --internal bridge still gives the host a link-local fe80:: address the renter could connect to).
    // (ipv6Off=false only when the daemon's kernel has no IPv6 at all: the sysctl does not exist there and docker run would fail.)
    if (ipv6Off) a.push("--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--sysctl", "net.ipv6.conf.default.disable_ipv6=1");
    a.push("--network", `cod-net-${id}`, "-e", `HTTP_PROXY=http://${egressHost}:3128`, "-e", `HTTPS_PROXY=http://${egressHost}:3128`, "-e", `http_proxy=http://${egressHost}:3128`, "-e", `https_proxy=http://${egressHost}:3128`, "-e", "NO_PROXY=");
  }
  // Audit #8: PID 1 is `sleep`; nothing the session needs goes to the container log, but a renter can write to /proc/1/fd/1
  // and the json-file default is unbounded and outside the /work quota. Sandbox containers keep no log at all.
  a.push("--log-driver", "none");
  a.push(imageRef(spec.image), "sleep", String(life)); // PID 1 (tini) exits when this ends: the session can't outlive its lease
  for (const bad of ["--privileged", "-v", "--volume", "/var/run/docker.sock", "--pid", "--ipc", "--cap-add", "--device"]) if (a.includes(bad)) throw Error("forbidden docker flag " + bad);
  for (const x of a) if (/^--device/.test(x) && !GPU.DEVICE_OK.test(x.slice("--device=".length))) throw Error("forbidden device passthrough " + x); // only /dev/kfd and DRI render nodes
  return a;
}
// Audit #8: the sidecar log is read back (`docker logs --tail 5` for the egress summary), so it keeps a log, capped:
// the "local" driver, 1 MiB x 2 files per session (plus the proxy's own denial aggregation).
const EGRESS_LOG_OPTS = ["--log-driver", "local", "--log-opt", "max-size=1m", "--log-opt", "max-file=2"];
function buildEgressArgs(id, egress, proxyScriptPath) {
  return ["run", "-d", "--name", `cod-egress-${id}`, "--label", `cod.session=${id}`, "--user", "65534:65534", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
    "--memory", "128m", "--pids-limit", "64", "--network", "bridge", ...EGRESS_LOG_OPTS,
    "--mount", `type=bind,src=${proxyScriptPath},dst=/proxy.cjs,readonly`, "-e", `COD_EGRESS_JSON=${JSON.stringify(egress)}`, imageRef(HELPER_IMAGE_NAME), "node", "/proxy.cjs"];
}

// ---------------------------------------------------------------- audit #2: session network isolation
// An --internal bridge has no route out, but the HOST still owns the bridge's gateway address (and a link-local IPv6), so a
// renter program that ignores HTTP(S)_PROXY could connect straight to host services bound to 0.0.0.0 / [::] (databases,
// LM Studio, admin UIs). The session network is therefore created so that the host has NO address on it:
//   Docker Engine >= 28: com.docker.network.bridge.gateway_mode_ipv4=isolated (internal + isolated = no host address)
//   older engines:       com.docker.network.bridge.inhibit_ipv4=true (Docker does not assign the bridge an IPv4)
// and the bridge gets a predictable name (codsb + 10 hex) so owners can add host firewall rules
// (`iptables -I INPUT -i codsb+ -j DROP; ip6tables -I INPUT -i codsb+ -j DROP`, see docs/HOSTING-NETWORK.md).
// After the network is created the worker checks that this machine owns no address in it and refuses the session if it does.
const BRIDGE_PREFIX = "codsb";
function bridgeName(id) {
  return BRIDGE_PREFIX + require("node:crypto").createHash("sha256").update(String(id)).digest("hex").slice(0, 10);
}
function engineMajor(version) {
  const m = String(version || "").match(/^(\d+)\./);
  return m ? Number(m[1]) : 0;
}
function buildNetworkArgs(id, { engineVersion = "" } = {}) {
  if (!SAFE_ID.test(String(id))) throw Error("bad session id");
  const iso = engineMajor(engineVersion) >= 28 ? ["-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated"] : ["-o", "com.docker.network.bridge.inhibit_ipv4=true"];
  return ["network", "create", "--internal", ...iso, "-o", `com.docker.network.bridge.name=${bridgeName(id)}`, "--label", `cod.session=${id}`, `cod-net-${id}`];
}
/**
 * Fail-closed check after `network create`: does this machine own an address on the session network (its gateway, or any
 * address inside its subnet, or an interface named like its bridge)? `ifaces` = os.networkInterfaces(). On Docker Desktop
 * the daemon runs in a VM, so the check sees no local bridge (the VM's own services are out of reach of an internal
 * network without a gateway address). Returns a reason string, or null when isolated.
 */
function hostExposure({ gateway, subnet, bridge }, ifaces) {
  const inSubnet = (ip) => {
    const m = String(subnet || "").match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
    if (!m || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
    const n = (x) => x.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
    const bits = Number(m[2]);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n(ip) & mask) >>> 0) === ((n(m[1]) & mask) >>> 0);
  };
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const a of list || []) {
      if (a.family === "IPv4" || a.family === 4) {
        if (gateway && a.address === gateway) return `this machine owns the session network's gateway ${gateway} (${name})`;
        if (inSubnet(a.address)) return `this machine has ${a.address} inside the session subnet ${subnet} (${name})`;
      }
      // The bridge always gets an fe80:: link-local once it is up. That is not an exposure here: the sandbox has IPv6 disabled
      // (EADDRNOTAVAIL on connect, live-verified), so only IPv4 and non-link-local IPv6 addresses on the bridge count.
      if (bridge && name === bridge && !/^fe80:/i.test(String(a.address))) return `the session bridge ${bridge} has a host address (${a.address})`;
    }
  }
  return null;
}

function appendCapped(buf, b, maxBytes) {
  if (buf.length >= maxBytes) return { buf, truncated: b.length > 0 };
  const truncated = buf.length + b.length > maxBytes;
  return { buf: Buffer.concat([buf, b]).subarray(0, maxBytes), truncated };
}

const run = (cmd, args, { input, timeoutMs = 60000, maxBytes = 65536 } = {}) =>
  new Promise((resolve) => {
    // minimal environment: the docker CLI gets PATH/HOME/DOCKER_* only, never the worker's secrets (wallet / owner passphrase, API keys)
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: PRIV.minimalEnv(process.env, {}, { docker: true }) });
    let out = Buffer.alloc(0);
    let err = Buffer.alloc(0);
    let truncated = false;
    const add = (buf, b) => {
      const next = appendCapped(buf, b, maxBytes);
      if (next.truncated) truncated = true;
      return next.buf;
    };
    p.stdout.on("data", (b) => (out = add(out, b)));
    p.stderr.on("data", (b) => (err = add(err, b)));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => (clearTimeout(t), resolve({ exitCode: -1, stdout: "", stderr: e.message, truncated })));
    p.on("close", (code) => (clearTimeout(t), resolve({ exitCode: code == null ? -1 : code, stdout: out.toString(), stderr: err.toString(), truncated })));
    // Audit t346 #4: a command that exits before reading its input closes the pipe; without a handler the EPIPE was an uncaught
    // exception that ended the whole provider. The exit code and output still come from "close" above.
    p.stdin.on("error", () => {});
    if (input != null) p.stdin.end(Buffer.isBuffer(input) ? input : String(input));
    else p.stdin.end();
  });

const HELPER_IMAGE = imageRef(HELPER_IMAGE_NAME); // pinned by digest like the session images. Debian: has truncate + mkfs.ext4 (e2fsprogs is a required package)
class DockerRuntime {
  constructor({ docker = "docker", storageOpt = false, disk = "loop", diskExplicit = false, env = process.env } = {}) {
    this.kind = "docker";
    this.env = env; // version-gate overrides (COD_RUNC_VERIFIED ...) and GPU probe paths
    this.storageOpt = storageOpt; // --storage-opt size=..G needs overlay2 on xfs with pquota
    this.docker = docker;
    if (!DISK_MODES.includes(disk)) throw Error(`COD_HOSTING_DISK must be one of ${DISK_MODES.join(", ")}`);
    this.disk = disk;
    this.diskExplicit = diskExplicit; // COD_HOSTING_DISK was set by the owner: never switch modes behind their back
  }
  /**
   * The default "loop" scratch needs the Docker daemon to loop-mount an ext4 image (root daemon with /dev/loop-control; it
   * fails on rootless Docker, in some VMs and on Docker Desktop) - found by the rt8 test: every host_open died with a bare
   * "sandbox failed to start". When the mode was not chosen by the owner, try it once (create + mount a 64 MiB scratch
   * volume); if that fails, use RAM-backed tmpfs of disk_gb (still size-capped; it counts toward the owner's RAM share) and
   * say so. Returns the warning text the first time it switches, else null.
   */
  async probeDisk() {
    if (this.disk !== "loop" || this.diskExplicit) return null;
    if (!this._probe) {
      this._probe = (async () => {
        if (!(await this.detect()).ok) return null; // docker itself is down: not a loop problem, the start reports it
        const id = `probe-${process.pid}`;
        try {
          await this.makeLoopVolume(id, 0.0625);
          const r = await run(this.docker, ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--mount", `type=volume,src=cod-scratch-${id},dst=/w`, HELPER_IMAGE, "true"], { timeoutMs: 120000 });
          if (r.exitCode !== 0) throw Error("mount: " + r.stderr.trim().slice(0, 160));
          return null;
        } catch (e) {
          this.disk = "tmpfs";
          this.diskFallback = `loop-mounted scratch is not available here (${String(e.message).slice(0, 200)}); hosting scratch now uses RAM-backed tmpfs capped at disk_gb per session (counted in the RAM share). Set COD_HOSTING_DISK=tmpfs to silence this, or fix the Docker loop-mount support.`;
          return this.diskFallback;
        } finally {
          await this.stop(id).catch(() => {});
        }
      })();
    }
    const msg = await this._probe;
    if (msg && !this._warned) { this._warned = true; return msg; }
    return null;
  }
  /** Per-session ext4 image (sparse) in the cod-diskimgs volume, loop-mounted as cod-scratch-<id>. */
  async makeLoopVolume(id, diskGb) {
    const dk = (args, o) => run(this.docker, args, o);
    const fail = (why) => Error(`disk quota could not be enforced (${why}); refusing the session. Set COD_HOSTING_DISK=tmpfs to use RAM-backed scratch instead.`);
    await dk(["volume", "create", "--label", "cod.role=diskimgs", "cod-diskimgs"]);
    const mp = (await dk(["volume", "inspect", "-f", "{{.Mountpoint}}", "cod-diskimgs"])).stdout.trim();
    if (!mp.startsWith("/")) throw fail("no mountpoint for cod-diskimgs");
    const mb = Math.max(64, Math.round(diskGb * 1024));
    const mk = await dk(["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--mount", "type=volume,src=cod-diskimgs,dst=/imgs", HELPER_IMAGE,
      "sh", "-c", `rm -f /imgs/${id}.img && truncate -s ${mb}M /imgs/${id}.img && mkfs.ext4 -q -F -m 0 -E root_owner=10001:10001 /imgs/${id}.img`], { timeoutMs: 300000 });
    if (mk.exitCode !== 0) throw fail("mkfs: " + mk.stderr.slice(0, 160));
    const v = await dk(["volume", "create", "--label", `cod.session=${id}`, "--driver", "local", "--opt", "type=ext4", "--opt", `device=${mp}/${id}.img`, "--opt", "o=loop", `cod-scratch-${id}`]);
    if (v.exitCode !== 0) throw fail("volume: " + v.stderr.slice(0, 160));
  }
  /** Size of /work as the session sees it (KiB), or null. */
  async workSizeKb(id) {
    const r = await run(this.docker, ["exec", `cod-sess-${id}`, "df", "-Pk", "/work"], { timeoutMs: 15000 });
    const line = r.stdout.trim().split("\n").pop() || "";
    const kb = Number(line.split(/\s+/)[1]);
    return r.exitCode === 0 && Number.isFinite(kb) && kb > 0 ? kb : null;
  }
  /** Labeled session containers/volumes on this host (for startup reconcile). */
  async list() {
    const ps = await run(this.docker, ["ps", "-a", "--filter", "label=cod.session", "--format", '{{.Label "cod.session"}} {{.Label "cod.expires"}}'], { timeoutMs: 15000 });
    const vs = await run(this.docker, ["volume", "ls", "--filter", "label=cod.session", "--format", '{{.Label "cod.session"}}'], { timeoutMs: 15000 });
    const out = new Map();
    for (const l of ps.stdout.split("\n").map((x) => x.trim()).filter(Boolean)) {
      const [id, exp] = l.split(" ");
      if (SAFE_ID.test(id)) out.set(id, { id, expiresAt: Number(exp) > 0 ? Number(exp) * 1000 : null });
    }
    for (const id of vs.stdout.split("\n").map((x) => x.trim()).filter(Boolean)) if (SAFE_ID.test(id) && !out.has(id)) out.set(id, { id, expiresAt: null, volumeOnly: true });
    return [...out.values()];
  }
  /**
   * fix-ops-w1 D-01/D-02: engine + runc version (refuse hosting on a runc with a known container escape), and whether a
   * container can get this host's GPU (NVIDIA toolkit or AMD ROCm devices, version-gated). A missing or vulnerable GPU
   * stack only turns GPU hosting off (gpu:false + gpuReason); CPU hosting continues.
   */
  async detect() {
    const v = await run(this.docker, ["version", "--format", "{{json .Server}}"], { timeoutMs: 8000 });
    if (v.exitCode !== 0) return { ok: false, kind: "docker", reason: (v.stderr || "docker not available").slice(0, 200), gpu: false };
    let server = {};
    try { server = JSON.parse(v.stdout) || {}; } catch {}
    const comp = (n) => ((server.Components || []).find((c) => String(c.Name).toLowerCase() === n) || {}).Version || null;
    const version = server.Version || comp("engine") || "";
    const runc = comp("runc");
    const info = await run(this.docker, ["info", "--format", "{{json .}}"], { timeoutMs: 8000 });
    let inf = {};
    try { inf = JSON.parse(info.stdout) || {}; } catch {}
    const rg = Gate.check("runc", runc, { verified: this.env.COD_RUNC_VERIFIED });
    const gpus = await GPU.listGpus({ env: this.env }).catch(() => []);
    const cg = await GPU.containerGpu({ gpus, runtimes: inf.Runtimes || {}, cdiDirs: inf.CDISpecDirs || [], env: this.env });
    this.gpuRun = rg.ok && cg.gpu ? cg.run : null;
    const out = { ok: rg.ok, kind: "docker", version, runc, reason: rg.reason || undefined, warnings: [...rg.warnings, ...cg.warnings], gpu: rg.ok && cg.gpu, gpuVendor: cg.vendor, gpuReason: !rg.ok ? rg.reason : cg.reason, gpus, toolkit: cg.toolkit, gpuRun: this.gpuRun };
    this.detected = { at: Date.now(), info: out };
    return out;
  }
  async detectCached(maxAgeMs = 60000) {
    return this.detected && Date.now() - this.detected.at < maxAgeMs ? this.detected.info : this.detect();
  }
  async start(id, spec, egress, { deadline } = {}) {
    if (!SAFE_ID.test(String(id))) throw Error("bad session id");
    const dk = (args, o) => run(this.docker, args, o);
    const maxSeconds = deadline ? Math.max(60, (deadline - Date.now()) / 1000) : 1800;
    // fix-ops-w1: never start a container on a runc with a known escape, or a GPU session without a safe GPU stack
    const d = await this.detectCached();
    if (!d.ok) throw Error("hosting refused on this PC: " + (d.reason || "container runtime not usable"));
    if (spec.gpus > 0 && !d.gpu) throw Error("GPU hosting is off on this PC: " + (d.gpuReason || "no GPU container runtime"));
    if (spec.network !== "none") {
      const engineVersion = this.engineVersion || (this.engineVersion = (await dk(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 8000 })).stdout.trim());
      const nc = await dk(buildNetworkArgs(id, { engineVersion }));
      if (nc.exitCode !== 0) throw Error("session network could not be created isolated from the host: " + nc.stderr.slice(0, 200));
      const r = await dk(buildEgressArgs(id, { ...egress, policy: spec.network, allowlist: spec.allowlist }, require.resolve("./egress-proxy.cjs")));
      if (r.exitCode !== 0) throw Error("egress proxy failed: " + r.stderr.slice(0, 200));
      await dk(["network", "connect", `cod-net-${id}`, `cod-egress-${id}`]);
      // Audit #2 fail-closed check. It runs HERE, after the sidecar is attached: Docker creates the bridge device lazily, so
      // right after `network create` the host owns no interface address yet and a live test saw the check pass on a plain
      // --internal network (Docker 29.1.3 on Ubuntu 26.04).
      const why = await this.networkExposure(id);
      if (why) {
        await this.stop(id);
        throw Error(`refusing a network-enabled session: the sandbox network is not isolated from this host (${why}). Update Docker (>= 28) or use network "none" (audit #2)`);
      }
    }
    // Fresh scratch filesystem with a hard size (owned by the session user via mkfs root_owner).
    try {
      if (this.disk === "loop") await this.makeLoopVolume(id, spec.disk_gb);
    } catch (e) {
      await this.stop(id);
      throw e;
    }
    // a Linux host booted with ipv6.disable=1 has no /proc/sys/net/ipv6 (nothing to turn off; the sysctl would fail the run)
    const ipv6Off = !(process.platform === "linux" && !require("node:fs").existsSync("/proc/sys/net/ipv6"));
    const args = buildRunArgs(id, spec, { egressHost: `cod-egress-${id}`, storageOpt: this.storageOpt, disk: this.disk, maxSeconds, ipv6Off, gpu: this.gpuRun });
    const r = await dk(args, { timeoutMs: 600000 });
    if (r.exitCode !== 0) {
      await this.stop(id);
      throw Error("docker run failed: " + r.stderr.slice(0, 300) + (this.disk === "loop" ? " (loop-mounted scratch volume could not be started; set COD_HOSTING_DISK=tmpfs to use RAM-backed scratch)" : ""));
    }
    // Refuse the session unless /work really is capped at disk_gb.
    const kb = await this.workSizeKb(id);
    if (!kb || kb > spec.disk_gb * 1024 * 1024 * 1.05) {
      await this.stop(id);
      throw Error(`disk quota could not be enforced (/work is ${kb ? Math.round(kb / 1024) + " MiB" : "unknown"}, want ${spec.disk_gb} GiB); refusing the session`);
    }
    return { args };
  }
  /** Audit #2 fail-closed check: reason string when this machine owns an address on cod-net-<id>, else null. */
  async networkExposure(id) {
    if (process.env.COD_HOSTING_ALLOW_HOST_GATEWAY === "1") return null; // owner override (documented; not recommended)
    const r = await run(this.docker, ["network", "inspect", "-f", "{{json .IPAM.Config}}", `cod-net-${id}`], { timeoutMs: 15000 });
    let cfg;
    try { cfg = JSON.parse(r.stdout)[0] || {}; } catch { return "network inspect failed: " + (r.stderr || r.stdout).slice(0, 120); }
    // An isolated / inhibit_ipv4 internal network has NO gateway address in its IPAM config; a gateway means the host owns one.
    if (cfg.Gateway) return `Docker gave the session network a gateway address ${cfg.Gateway} (the host owns it)`;
    return hostExposure({ gateway: cfg.Gateway, subnet: cfg.Subnet, bridge: bridgeName(id) }, require("node:os").networkInterfaces());
  }
  exec(id, argv, { stdin, timeoutSec = 60, maxOutputBytes = 65536 } = {}) {
    return run(this.docker, ["exec", "-i", "-u", SESSION_UID, "-w", "/work", `cod-sess-${id}`, "timeout", "-s", "KILL", String(timeoutSec), ...argv], { input: stdin, timeoutMs: (timeoutSec + 10) * 1000, maxBytes: maxOutputBytes });
  }
  async usage(id) {
    const r = await run(this.docker, ["stats", "--no-stream", "--format", "{{json .}}", `cod-sess-${id}`], { timeoutMs: 8000 });
    try {
      const j = JSON.parse(r.stdout);
      return { cpu: j.CPUPerc, mem: j.MemUsage, pids: j.PIDs };
    } catch {
      return null;
    }
  }
  async egressSummary(id) {
    const r = await run(this.docker, ["logs", "--tail", "5", `cod-egress-${id}`], { timeoutMs: 8000 });
    const line = r.stdout.trim().split("\n").reverse().find((l) => l.includes('"summary"'));
    try {
      return line ? JSON.parse(line).summary : null;
    } catch {
      return null;
    }
  }
  // Wipe: container, egress sidecar, scratch volume, network.
  async stop(id) {
    if (!SAFE_ID.test(String(id))) return { wiped: false };
    await run(this.docker, ["rm", "-f", "-v", `cod-sess-${id}`, `cod-egress-${id}`]);
    await run(this.docker, ["volume", "rm", "-f", `cod-scratch-${id}`]);
    await run(this.docker, ["network", "rm", `cod-net-${id}`]);
    if (this.disk === "loop" || /^probe-/.test(id)) await run(this.docker, ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--mount", "type=volume,src=cod-diskimgs,dst=/imgs", HELPER_IMAGE, "rm", "-f", `/imgs/${id}.img`], { timeoutMs: 120000 });
    return { wiped: true };
  }
}

// Mock runtime for tests/demos on machines without Docker. It NEVER runs anything on the host:
// commands get canned answers. Requires COD_ALLOW_MOCK_RUNTIME=1.
class MockRuntime {
  constructor() {
    this.kind = "mock";
    this.sessions = new Map();
    this.wiped = [];
  }
  async detect() {
    return { ok: true, kind: "mock", gpu: true, note: "mock runtime: no containers are created and no commands run on this machine" };
  }
  async start(id, spec, egress, { deadline } = {}) {
    const args = buildRunArgs(id, spec, { egressHost: `cod-egress-${id}`, maxSeconds: deadline ? (deadline - Date.now()) / 1000 : 1800 });
    this.sessions.set(id, { spec, args, egress, files: new Map(), cmds: 0, expiresAt: (deadline || Date.now() + 1800e3) + 120e3 });
    return { args };
  }
  async list() {
    return [...this.sessions.entries()].map(([id, s]) => ({ id, expiresAt: s.expiresAt }));
  }
  async exec(id, argv, { stdin } = {}) {
    const s = this.sessions.get(id);
    if (!s) return { exitCode: 125, stdout: "", stderr: "no such session", truncated: false };
    s.cmds += 1;
    const cmd = argv[0] === "sh" && argv[1] === "-lc" ? argv[2] : argv.join(" ");
    let m;
    if (cmd === "id -u") return { exitCode: 0, stdout: "10001\n", stderr: "", truncated: false };
    if (cmd === "whoami") return { exitCode: 0, stdout: "sandbox\n", stderr: "", truncated: false };
    if (cmd === "pwd") return { exitCode: 0, stdout: "/work\n", stderr: "", truncated: false };
    if ((m = cmd.match(/^echo (.*)$/s))) return { exitCode: 0, stdout: m[1] + "\n", stderr: "", truncated: false };
    if ((m = cmd.match(/^cat > (\S+)$/))) return s.files.set(m[1], String(stdin || "")), { exitCode: 0, stdout: "", stderr: "", truncated: false };
    if ((m = cmd.match(/^cat (\S+)$/))) return s.files.has(m[1]) ? { exitCode: 0, stdout: s.files.get(m[1]), stderr: "", truncated: false } : { exitCode: 1, stdout: "", stderr: `cat: ${m[1]}: No such file or directory\n`, truncated: false };
    if (/^touch \/(etc|usr|bin)\//.test(cmd)) return { exitCode: 1, stdout: "", stderr: "touch: Read-only file system\n", truncated: false };
    if (/^curl /.test(cmd) && s.spec.network === "none") return { exitCode: 6, stdout: "", stderr: "curl: (6) Could not resolve host\n", truncated: false };
    return { exitCode: 0, stdout: `[mock] ran: ${cmd}\n`, stderr: "", truncated: false };
  }
  async usage(id) {
    const s = this.sessions.get(id);
    return s ? { cpu: "0.5%", mem: "12MiB / " + Math.round(s.spec.ram_gb * 1024) + "MiB", pids: 2, commands: s.cmds } : null;
  }
  async egressSummary(id) {
    const s = this.sessions.get(id);
    return s ? { policy: s.spec.network, connections: 0, denied: 0, mbOut: 0, mbIn: 0 } : null;
  }
  async stop(id) {
    this.sessions.delete(id);
    this.wiped.push(id);
    return { wiped: true };
  }
}

function pickRuntime(env = process.env) {
  const want = env.COD_HOSTING_RUNTIME || "docker";
  if (want === "mock") {
    if (env.COD_ALLOW_MOCK_RUNTIME !== "1") throw Error("mock runtime needs COD_ALLOW_MOCK_RUNTIME=1 (tests/demos only)");
    return new MockRuntime();
  }
  return new DockerRuntime({ docker: env.COD_DOCKER_BIN || "docker", storageOpt: env.COD_DOCKER_STORAGE_OPT === "1", disk: env.COD_HOSTING_DISK || "loop", diskExplicit: !!env.COD_HOSTING_DISK, env });
}

// ---------------------------------------------------------------- session manager (used by the daemon)
class HostingManager {
  constructor({ env = process.env, runtime, log = console.log, post, resourceProbe = null } = {}) {
    this.env = env;
    // fix-ops-w1: live RAM / VRAM check for sessions. The mock runtime starts nothing, so it is checked only when a probe is given.
    this.resourceProbe = resourceProbe;
    this.res = null;
    this.log = log;
    this.runtime = runtime || pickRuntime(env);
    if (!this.resourceProbe && this.runtime.kind !== "mock") this.resourceProbe = () => R.snapshot({ env, nvidiaSmi: C.loadConfig(env).nvidiaSmi });
    this.post = post; // async (path, body) => hub/peer response
    this.sessions = new Map(); // id -> { spec, deadline, startedAt, usage, egress }
    this.startErrors = new Map(); // id -> why the last start failed
    this.rt = null;
    this.rtAt = 0;
    this.watchdog = setInterval(() => this.enforce(), 5000);
    this.watchdog.unref && this.watchdog.unref();
    // Leases survive a worker crash (hosting-leases.json); containers left from a previous run are adopted
    // (counted against the limits, stopped at their deadline) or wiped if their lease expired / is unknown.
    this.ready = this.reconcile().catch((e) => this.log(`[hosting] reconcile failed: ${e.message}`));
  }
  leases() {
    return C.read("hosting-leases.json", {}, this.env) || {};
  }
  #saveLease(id, lease) {
    const all = this.leases();
    if (lease) all[id] = lease;
    else delete all[id];
    try { C.write("hosting-leases.json", all, this.env); } catch { /* read-only home */ }
  }
  async reconcile() {
    if (!this.runtime.list) return { adopted: [], wiped: [] };
    const leases = this.leases();
    const found = await this.runtime.list();
    const on = !!localHosting(this.env);
    const adopted = [], wiped = [];
    for (const c of found) {
      if (this.sessions.has(c.id)) continue; // started by this process meanwhile
      const lease = leases[c.id];
      const deadline = lease && Number.isFinite(Number(lease.deadline)) ? Number(lease.deadline) : null;
      if (!on || !lease || deadline == null || c.volumeOnly || Date.now() > deadline + 60000) {
        await this.runtime.stop(c.id).catch(() => {});
        this.#saveLease(c.id, null);
        wiped.push(c.id);
        this.log(`[hosting] reconcile: wiped ${c.id} (${!on ? "hosting off" : !lease ? "no lease" : deadline == null ? "invalid lease deadline" : c.volumeOnly ? "orphaned volume" : "lease expired"})`);
      } else {
        this.sessions.set(c.id, { spec: lease.spec, startedAt: lease.startedAt, deadline, args: [], adopted: true });
        adopted.push(c.id);
        this.log(`[hosting] reconcile: adopted ${c.id} until ${new Date(deadline).toISOString()}`);
      }
    }
    const seen = new Set(found.map((c) => c.id));
    for (const id of Object.keys(leases)) if (!seen.has(id) && !this.sessions.has(id)) this.#saveLease(id, null); // container already gone
    return { adopted, wiped };
  }
  async runtimeInfo() {
    if (!this.rt || Date.now() - this.rtAt > 60000) [this.rt, this.rtAt] = [await this.runtime.detect(), Date.now()];
    return this.rt;
  }
  async refreshResources() {
    if (!this.resourceProbe) return null;
    try { this.res = await this.resourceProbe(); } catch {}
    return this.res;
  }
  gpuBusy() {
    return [...this.sessions.values()].some((s) => s.spec.gpus > 0);
  }
  async status() {
    const runtime = await this.runtimeInfo();
    const h = localHosting(this.env);
    const activeSessions = [];
    for (const [id, s] of this.sessions) activeSessions.push({ id, usage: await this.runtime.usage(id).catch(() => null), egress: await this.runtime.egressSummary(id).catch(() => null) });
    return { runtime: { ok: runtime.ok, kind: runtime.kind, gpu: !!runtime.gpu, gpuVendor: runtime.gpuVendor || null, reason: runtime.reason || undefined, gpuReason: runtime.gpuReason || undefined, warnings: runtime.warnings || undefined }, enabledLocally: !!h, limits: h || undefined, activeSessions };
  }
  /** fix-ops-w1: a GPU session this host cannot serve (no safe GPU stack, or the image is for the other vendor). Uses the last detect(). */
  gpuMismatch(spec) {
    if (!spec || !(spec.gpus > 0)) return null;
    const rt = this.rt;
    if (!rt) return null; // not probed yet: DockerRuntime.start() checks again before docker runs
    if (!rt.gpu) return "GPU hosting is off on this PC: " + (rt.gpuReason || "no GPU container runtime");
    const want = APPROVED_IMAGES[spec.image] && APPROVED_IMAGES[spec.image].gpu;
    const need = want === "amd" ? "amd" : "nvidia";
    if (rt.gpuVendor && need !== rt.gpuVendor) return `image ${spec.image} needs an ${need === "amd" ? "AMD" : "NVIDIA"} GPU; this PC's GPU container runtime is ${rt.gpuVendor}`;
    return null;
  }
  // Local consent check: the hub/peer can never start more than the owner allowed here.
  localFits(spec) {
    const h = localHosting(this.env);
    if (!h) return "hosting is off on this PC";
    const se = specError(spec);
    if (se) return "bad container spec: " + se;
    if (!require("./daemon-hours.cjs").inHours(h.allowedHours)) return "outside hosting hours";
    if (!h.allowedImages.includes(spec.image) || !APPROVED_IMAGES[spec.image]) return "image not allowed";
    if (!h.networkPolicies.includes(spec.network)) return "network policy not allowed";
    const gm = HostingManager.prototype.gpuMismatch.call(this, spec); // (tests call localFits with a plain object as this)
    if (gm) return gm;
    const act = [...this.sessions.values()].map((s) => s.spec);
    if (act.length >= h.maxSessions) return "no free session slot";
    const sum = (k) => act.reduce((a, s) => a + s[k], 0) + spec[k];
    const ramUse = sum("ram_gb") + (this.runtime && this.runtime.disk === "tmpfs" ? sum("disk_gb") : 0); // tmpfs scratch is RAM
    if (sum("cpus") > h.maxCpus || ramUse > h.maxRamGb || sum("gpus") > h.maxGpus || sum("disk_gb") > h.maxDiskGb) return "over the owner's hosting share";
    // fix-ops-w1: and it must fit what is actually free on the PC right now (last reading; start() takes a fresh one)
    if (this.resourceProbe && this.res) {
      const set = R.settings(this.env, C.loadConfig(this.env));
      const pending = [...this.sessions.values()].filter((s) => s.pending).map((s) => ({ ramGb: s.spec.ram_gb, vramGb: 0 }));
      const why = R.fitSession(spec, this.res, set, { tmpfsDisk: !!(this.runtime && this.runtime.disk === "tmpfs"), pending });
      if (why) return why;
    }
    return null;
  }
  async handle({ sessions = [], commands = [] } = {}) {
    for (const a of sessions) {
      if (a.action === "start") await this.start(a);
      else if (a.action === "stop" || (a.action === "tick" && a.remainingSec <= 0)) await this.stop(a.id, a.reason || "duration reached");
    }
    await Promise.all(commands.map((c) => this.exec(c)));
  }
  async start(a) {
    if (this.runtime.probeDisk) { // once: may switch the default "loop" scratch to tmpfs (changes the RAM accounting below)
      const warn = await this.runtime.probeDisk().catch(() => null);
      if (warn) this.log(`[hosting] WARNING: ${warn}`);
    }
    await this.refreshResources(); // fix-ops-w1: fresh RAM / VRAM reading right before the container starts
    // Check and reserve with no await in between: the slot (sessions/CPU/RAM/GPU/disk all count from
    // this.sessions) is taken before the container starts, so concurrent starts can't all pass the check.
    const why = this.sessions.has(a.id) ? "session already exists" : this.localFits(a.spec);
    if (why) {
      this.startErrors.set(a.id, why);
      return this.post(`/api/worker/v1/sessions/${a.id}/state`, { state: "failed", error: why }).catch(() => {});
    }
    const deadline = Date.now() + (a.maxSeconds || 1800) * 1000;
    this.sessions.set(a.id, { spec: a.spec, startedAt: Date.now(), deadline, pending: true });
    this.#saveLease(a.id, { spec: a.spec, startedAt: Date.now(), deadline });
    try {
      const r = await this.runtime.start(a.id, a.spec, a.egress || {}, { deadline });
      this.sessions.set(a.id, { spec: a.spec, startedAt: Date.now(), deadline, args: r.args });
      this.log(`[hosting] started ${a.id} ${a.spec.image} cpus=${a.spec.cpus} ram=${a.spec.ram_gb}G gpus=${a.spec.gpus} net=${a.spec.network}`);
      await this.post(`/api/worker/v1/sessions/${a.id}/state`, { state: "running", runtime: this.runtime.kind, isolation: isolationSummary(r.args) });
    } catch (e) {
      this.sessions.delete(a.id); // release the reservation
      this.startErrors.set(a.id, String(e.message).slice(0, 300)); // the peer path (provider.openSession) reports why, not just "failed"
      if (this.startErrors.size > 50) this.startErrors.delete(this.startErrors.keys().next().value);
      this.log(`[hosting] start ${a.id} failed: ${e.message}`);
      this.#saveLease(a.id, null);
      await this.runtime.stop(a.id).catch(() => {});
      await this.post(`/api/worker/v1/sessions/${a.id}/state`, { state: "failed", error: e.message }).catch(() => {});
    }
  }
  async exec(c) {
    const s = this.sessions.get(c.sessionId);
    const r = s && !s.pending ? await this.runtime.exec(c.sessionId, c.argv, { stdin: c.stdin, timeoutSec: c.timeoutSec, maxOutputBytes: c.maxOutputBytes }) : { exitCode: 125, stdout: "", stderr: "session not running on this PC" };
    await this.post(`/api/worker/v1/commands/${c.id}/result`, r).catch((e) => this.log(`[hosting] result upload failed: ${e.message}`));
  }
  async stop(id, reason) {
    const egress = await this.runtime.egressSummary(id).catch(() => null);
    await this.runtime.stop(id).catch(() => {});
    const had = this.sessions.delete(id);
    this.#saveLease(id, null);
    if (had) this.log(`[hosting] stopped+wiped ${id} (${reason})`);
    await this.post(`/api/worker/v1/sessions/${id}/state`, { state: "ended", reason, egress }).catch(() => {});
  }
  // Watchdog: enforce the deadline locally even if the hub/peer is unreachable; kill everything
  // if the owner disables hosting.
  async enforce() {
    const on = !!localHosting(this.env);
    for (const [id, s] of this.sessions) {
      if (!on) await this.stop(id, "hosting disabled by owner");
      else if (Date.now() > s.deadline + 60000) await this.stop(id, "local watchdog: duration exceeded");
    }
  }
  async close() {
    clearInterval(this.watchdog);
    for (const id of [...this.sessions.keys()]) await this.stop(id, "worker shutting down");
  }
}
function isolationSummary(args) {
  const v = (f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  return { user: v("--user"), capDrop: v("--cap-drop"), readOnlyRootfs: args.includes("--read-only"), noNewPrivileges: args.includes("no-new-privileges"), pidsLimit: v("--pids-limit"), memory: v("--memory"), cpus: v("--cpus"), network: v("--network"), gpus: v("--gpus") || null, privileged: args.includes("--privileged"), hostMounts: args.some((x) => x === "-v" || x === "--volume" || /type=bind/.test(x)), seccomp: "docker default profile" };
}

module.exports = { specError, DISK_MODES, APPROVED_IMAGES, imageRef, buildNetworkArgs, bridgeName, hostExposure, EGRESS_LOG_OPTS, sanitize, ownerOk, grantAutonomy, revokeAutonomy, autonomy, enableLocal, disableLocal, localHosting, buildRunArgs, buildEgressArgs, isolationSummary, DockerRuntime, MockRuntime, pickRuntime, HostingManager, appendCapped };
