"use strict";
// Agent hosting: consent gate, autonomy rule, start/exec/per-minute billing/stop/refund/tip,
// isolation flags and egress policy. Uses the MOCK container runtime (no Docker on CI/box).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const B = require("../hub/lib/billing.cjs");
const { Hub, CONSENT_VERSION } = require("../hub/lib/market.cjs");
const H = require("../worker/lib/hosting.cjs");
const ops = require("../worker/lib/ops.cjs");
const { createEgressProxy, isPrivateIp } = require("../worker/lib/egress-proxy.cjs");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const env = { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };
const PASS = "owner-pass-123";
const consent = () => ({ version: CONSENT_VERSION, ownerConsent: true, consentedBy: "Owner", consentedAt: new Date().toISOString(), ownerSecretHash: B.hashOwnerSecret(PASS), limits: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 }, spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 5, maxJobUsd: 1 } });

function setup() {
  let offset = 0;
  const hub = new Hub({ dir: tmp("cod-hh-"), env, clock: () => Date.now() + offset });
  const acct = hub.createAccount({ ip: "1" });
  const ownerKey = hub.ledger.findKey(acct.apiKey);
  const reg = hub.registerProvider(ownerKey, { name: "darren-pc", consent: consent(), capabilities: { gpus: [{ name: "RTX 5070", vramGb: 12 }], backends: { cpu: { ok: true } } }, policy: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 } });
  hub.claimOwner(ownerKey, { setup_code: acct.ownerSetupCode, owner_secret_hash: consent().ownerSecretHash, spend_caps: consent().spendCaps }); // sec-2 #2
  const prov = () => hub.providerByToken(reg.providerToken);
  const renter = hub.ledger.findKey(hub.createAccount({ ip: "2" }).apiKey);
  hub.ledger.grant(renter.id, 1);
  return { hub, ownerKey, reg, prov, renter, advance: (ms) => (offset += ms) };
}

test("docker args: non-root, caps dropped, read-only, no host mounts, limits, no network by default", () => {
  const a = H.buildRunArgs("s1", { image: "python:3.12-slim", cpus: 2, ram_gb: 4, gpus: 0, disk_gb: 5, network: "none" });
  const iso = H.isolationSummary(a);
  assert.deepEqual([iso.user, iso.capDrop, iso.readOnlyRootfs, iso.noNewPrivileges, iso.pidsLimit, iso.memory, iso.cpus, iso.network, iso.privileged, iso.hostMounts], ["10001:10001", "ALL", true, true, "256", "4096m", "2", "none", false, false]);
  const g = H.buildRunArgs("s2", { image: "nvidia/cuda:12.6.3-runtime-ubuntu24.04", cpus: 1, ram_gb: 2, gpus: 1, disk_gb: 5, network: "allowlist" }, { egressHost: "cod-egress-s2" });
  assert.equal(H.isolationSummary(g).gpus, "count=1");
  assert.equal(H.isolationSummary(g).network, "cod-net-s2");
  assert.ok(g.includes("HTTPS_PROXY=http://cod-egress-s2:3128"));
  assert.throws(() => H.buildRunArgs("s3", { image: "ubuntu:latest", cpus: 1, ram_gb: 1, gpus: 0, network: "none" }), /not approved/);
});

test("egress proxy: blocks private/LAN/loopback after DNS, enforces allowlist, ports and rate", async () => {
  for (const ip of ["10.1.2.3", "192.168.1.10", "127.0.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) assert.ok(isPrivateIp(ip), ip);
  assert.ok(!isPrivateIp("140.82.112.3"));
  const lookup = async (h) => (h === "rebind.example.com" ? [{ address: "10.0.0.7" }] : [{ address: "140.82.112.3" }]);
  const p = createEgressProxy({ policy: "allowlist", allowlist: ["api.github.com", "*.pypi.org"], lookup, maxConnectionsPerMinute: 3 });
  assert.equal((await p.decide("api.github.com", 443)).ok, true);
  assert.equal((await p.decide("files.pypi.org", 443)).ok, true);
  assert.match((await p.decide("evil.com", 443)).reason, /allowlist/);
  assert.match((await p.decide("api.github.com", 22)).reason, /port/);
  const q = createEgressProxy({ policy: "internet", lookup });
  assert.match((await q.decide("rebind.example.com", 443)).reason, /private/);
  assert.match((await q.decide("192.168.0.1", 80)).reason, /private/);
  assert.match((await createEgressProxy({ policy: "none" }).decide("a.com", 443)).reason, /disabled/);
  p.decide("api.github.com", 443);
  assert.match((await p.decide("api.github.com", 443)).reason, /rate limit/);
  // Real proxy socket: CONNECT to loopback is refused.
  const port = await q.listen(0);
  const reply = await new Promise((r) => {
    const s = net.connect(port, "127.0.0.1", () => s.write("CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: x\r\n\r\n"));
    s.on("data", (b) => (r(String(b)), s.destroy()));
  });
  assert.match(reply, /403 Forbidden[\s\S]*private/);
  await q.close();
});

test("hub: enabling hosting needs the owner passphrase unless autonomy (hosting scope) was granted; revoke works", () => {
  const { hub, ownerKey, reg } = setup();
  const pid = reg.providerId;
  assert.throws(() => hub.hosting.setHosting(ownerKey, pid, { hosting: { maxCpus: 4 } }), (e) => e.code === "owner_approval_required");
  assert.throws(() => hub.hosting.setAutonomy(ownerKey, pid, { autonomy: { scopes: ["hosting"] } }), /passphrase/);
  hub.hosting.setAutonomy(ownerKey, pid, { owner_passphrase: PASS, autonomy: { scopes: ["hosting"], hostingCeiling: { maxCpus: 2, maxRamGb: 4, networkPolicies: ["none"] } } });
  const r = hub.hosting.setHosting(ownerKey, pid, { hosting: { maxCpus: 8, maxRamGb: 4, networkPolicies: ["none", "internet"] } });
  assert.equal(r.enabledBy, "agent-autonomy");
  assert.equal(r.hosting.maxCpus, 2);
  assert.deepEqual(r.hosting.networkPolicies, ["none"]);
  assert.ok(r.clampedToOwnerCeiling.includes("maxCpus"));
  hub.hosting.setAutonomy(ownerKey, pid, { autonomy: { enabled: false } }); // revoke needs no passphrase
  assert.equal(hub.hosting.hostingOf(hub.getProvider(pid)), null, "revoking autonomy turns off agent-enabled hosting");
  assert.throws(() => hub.hosting.setHosting(ownerKey, pid, { hosting: {} }), (e) => e.code === "owner_approval_required");
  assert.equal(hub.hosting.setHosting(ownerKey, pid, { owner_passphrase: PASS, hosting: { maxCpus: 8 } }).enabledBy, "owner-passphrase");
  hub.close();
});

test("worker: local enable_hosting refused without approval; allowed with autonomy, clamped; revoke disables", async () => {
  const wenv = { COD_WORKER_HOME: tmp("cod-wh-") };
  ops.approve(wenv, { ownerName: "Darren", passphrase: PASS });
  await assert.rejects(ops.enableHosting(wenv, { hosting: { maxCpus: 4 } }), (e) => e.code === "owner_approval_required");
  assert.throws(() => H.grantAutonomy(wenv, { passphrase: "agent-guess-1" }), /passphrase/);
  await ops.grantAutonomy(wenv, { passphrase: PASS, scopes: ["hosting"], hostingCeiling: { maxCpus: 2, maxGpus: 0 } });
  const r = await ops.enableHosting(wenv, { hosting: { maxCpus: 6, maxGpus: 1 } });
  assert.equal(r.enabledBy, "agent-autonomy");
  assert.equal(r.hosting.maxCpus, 2);
  assert.equal(r.hosting.maxGpus, 0);
  await ops.revokeAutonomy(wenv);
  assert.equal(H.localHosting(wenv), null);
});

test("session lifecycle: start, exec, per-minute billing from heartbeats, stop, wipe, refund, tip", { timeout: 60000 }, async () => {
  const { hub, ownerKey, reg, prov, renter, advance } = setup();
  hub.hosting.setHosting(ownerKey, reg.providerId, { owner_passphrase: PASS, hosting: { maxSessions: 2, maxCpus: 4, maxRamGb: 8 } });
  const wenv = { COD_WORKER_HOME: tmp("cod-wh-"), COD_HOSTING_RUNTIME: "mock", COD_ALLOW_MOCK_RUNTIME: "1" };
  ops.approve(wenv, { ownerName: "Darren", passphrase: PASS });
  await ops.enableHosting(wenv, { passphrase: PASS, hosting: { maxSessions: 2, maxCpus: 4, maxRamGb: 8 } });
  const runtime = new H.MockRuntime();
  const mgr = new H.HostingManager({
    env: wenv, runtime, log: () => {},
    post: async (p, b) => {
      let m;
      if ((m = p.match(/sessions\/(hs_\w+)\/state/))) return hub.hosting.sessionState(prov(), m[1], b);
      if ((m = p.match(/commands\/(hc_\w+)\/result/))) return hub.hosting.commandResult(prov(), m[1], b);
    },
  });
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const r = await hub.poll(prov(), { accepting: false, hosting: await mgr.status() }, 0.3);
      await mgr.handle(r);
      await new Promise((x) => setTimeout(x, 20));
    }
  })();
  // No provider for a GPU spec (hosting GPU share is 0)
  await assert.rejects(hub.hosting.start(renter, { image: "nvidia/cuda:12.6.3-runtime-ubuntu24.04", gpus: 1, minutes: 10 }), /No provider/);
  const offers = hub.hosting.offers({ image: "python:3.12-slim", cpus: 1, ram_gb: 2, minutes: 30 });
  assert.equal(offers.offers[0].available, true);
  assert.ok(offers.price.quote.lines.some((l) => /tip/i.test(l.label)));
  const s = await hub.hosting.start(renter, { image: "python:3.12-slim", cpus: 1, ram_gb: 2, minutes: 30 });
  assert.equal(s.status, "running");
  const holdMicro = B.usdToMicro(s.holdUsd);
  const rateMicro = B.usdToMicro(s.usdPerMinute);
  assert.equal(holdMicro, rateMicro * 30);
  const iso = runtime.sessions.get(s.sessionId).args;
  assert.ok(iso.includes("--read-only") && iso.includes("ALL") && iso.includes("none"));
  const e1 = await hub.hosting.exec(renter, s.sessionId, { command: "id -u" });
  assert.equal(e1.stdout.trim(), "10001");
  const e2 = await hub.hosting.exec(renter, s.sessionId, { command: "curl https://example.com" });
  assert.equal(e2.exitCode, 6, "no network by default");
  // sweep low: the renter's argv / stdin are not kept by the hub once the command is sent
  const e3 = await hub.hosting.exec(renter, s.sessionId, { command: "cat", stdin: "sk-SECRET-API-KEY-123" });
  for (const cid of [e1.commandId, e3.commandId]) {
    const row = hub.db.prepare("SELECT argv_json FROM host_commands WHERE id=?").get(cid);
    assert.doesNotMatch(row.argv_json, /SECRET|"argv"|id -u/, "argv / stdin redacted after delivery");
  }
  await assert.rejects(hub.hosting.exec(renter, s.sessionId, { command: "xmrig -o stratum+tcp://pool:3333" }), (e) => e.status === 451);
  // 3.5 minutes pass with heartbeats -> 4 started minutes billed
  for (let i = 0; i < 7; i++) {
    advance(30000);
    await new Promise((x) => setTimeout(x, 150));
  }
  const v = await hub.hosting.stop(renter, s.sessionId);
  assert.equal(v.status, "ended");
  assert.equal(v.receipt.minutesBilled, 4);
  assert.equal(B.usdToMicro(v.receipt.chargedUsd), rateMicro * 4);
  assert.equal(B.usdToMicro(v.receipt.refundedUsd), holdMicro - rateMicro * 4);
  assert.equal(v.receipt.tipPercent, 2);
  assert.ok(runtime.wiped.includes(s.sessionId), "container + scratch volume wiped");
  const renterBal = hub.balance(renter);
  assert.equal(B.usdToMicro(renterBal.creditUsd), 1_000_000 - rateMicro * 4);
  const tipMicro = hub.tipMicro(rateMicro * 4);
  const ownerBal = hub.balance(ownerKey);
  assert.equal(B.usdToMicro(ownerBal.earnedTotalUsd), rateMicro * 4 - tipMicro);
  stop = true;
  await loop;
  await mgr.close();
  hub.close();
});

// ---- outside audit 2026-12-03 ----------------------------------------------------------------
function hostingHome(hosting) {
  const wenv = { COD_WORKER_HOME: tmp("cod-wa-"), COD_HOSTING_RUNTIME: "mock", COD_ALLOW_MOCK_RUNTIME: "1" };
  ops.approve(wenv, { ownerName: "Darren", passphrase: PASS });
  H.enableLocal(wenv, { passphrase: PASS, hosting: { maxSessions: 1, maxCpus: 4, maxRamGb: 8, maxGpus: 1, maxDiskGb: 20, networkPolicies: ["none"], ...hosting } });
  return wenv;
}
const spec = (o = {}) => ({ image: Object.keys(H.APPROVED_IMAGES)[0], cpus: 1, ram_gb: 1, gpus: 0, disk_gb: 1, network: "none", ...o });

test("audit #4: concurrent hosting starts can't exceed the owner's session / resource limits", async () => {
  const wenv = hostingHome({ maxSessions: 1 });
  const rt = new H.MockRuntime();
  const slowStart = rt.start.bind(rt);
  let starts = 0;
  rt.start = async (...a) => { starts += 1; await new Promise((r) => setTimeout(r, 50)); return slowStart(...a); };
  const states = [];
  const m = new H.HostingManager({ env: wenv, runtime: rt, log() {}, post: async (p, b) => states.push([p, b.state, b.error]) });
  try {
    await Promise.all([m.start({ id: "a", spec: spec() }), m.start({ id: "b", spec: spec() }), m.start({ id: "c", spec: spec() })]);
    assert.equal(starts, 1, `EXPLOIT: ${starts} containers started with maxSessions 1`);
    assert.equal(m.sessions.size, 1);
    assert.equal(states.filter((s) => s[1] === "failed" && /no free session slot/.test(s[2])).length, 2);
  } finally { await m.close(); }
  // CPU share: two 3-CPU sessions against maxCpus 4 (slots for 2)
  const wenv2 = hostingHome({ maxSessions: 2, maxCpus: 4 });
  const rt2 = new H.MockRuntime();
  const s2 = rt2.start.bind(rt2);
  rt2.start = async (...a) => { await new Promise((r) => setTimeout(r, 30)); return s2(...a); };
  const m2 = new H.HostingManager({ env: wenv2, runtime: rt2, log() {}, post: async () => ({}) });
  try {
    await Promise.all([m2.start({ id: "x", spec: spec({ cpus: 3 }) }), m2.start({ id: "y", spec: spec({ cpus: 3 }) })]);
    assert.equal(m2.sessions.size, 1, "EXPLOIT: 6 CPUs leased against maxCpus 4");
  } finally { await m2.close(); }
});

test("audit #4: a failed start releases its reservation", async () => {
  const wenv = hostingHome({ maxSessions: 1 });
  const rt = new H.MockRuntime();
  const ok = rt.start.bind(rt);
  let fail = true;
  rt.start = async (...a) => { await new Promise((r) => setTimeout(r, 20)); if (fail) throw new Error("image pull failed"); return ok(...a); };
  const m = new H.HostingManager({ env: wenv, runtime: rt, log() {}, post: async () => ({}) });
  try {
    await m.start({ id: "a", spec: spec() });
    assert.equal(m.sessions.size, 0);
    fail = false;
    await m.start({ id: "b", spec: spec() });
    assert.equal(m.sessions.size, 1);
  } finally { await m.close(); }
});

/** A fake `docker` CLI: logs every argv (JSON lines) and answers the few queries the runtime makes. */
function fakeDocker({ dfKb = 5 * 1024 * 1024, failOn = null, ps = "" } = {}) {
  const dir = tmp("cod-fd-");
  const log = path.join(dir, "calls.jsonl");
  const bin = path.join(dir, "docker");
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("fs"); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
const j = a.join(" ");
if (${JSON.stringify(failOn)} && j.includes(${JSON.stringify(failOn)})) { process.stderr.write("boom"); process.exit(1); }
if (j.startsWith("version") && j.includes("json .Server")) process.stdout.write(JSON.stringify({ Version: "29.1.3", Components: [{ Name: "runc", Version: "1.4.0" }] }) + "\\n"); // fix-ops-w1: detect() reads runc
else if (j.startsWith("volume inspect")) process.stdout.write("/var/lib/docker/volumes/cod-diskimgs/_data\\n");
else if (a[0] === "exec" && a.includes("df")) process.stdout.write("Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/loop0 ${dfKb} 24 ${dfKb} 1% /work\\n");
else if (a[0] === "ps") process.stdout.write(${JSON.stringify(ps)});
`, { mode: 0o755 });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { bin, calls };
}

test("audit #5: /work is a size-capped loop-mounted ext4 volume (never a plain unlimited volume), verified with df", async () => {
  const d = fakeDocker({ dfKb: 5 * 1024 * 1024 - 2000 });
  const rt = new H.DockerRuntime({ docker: d.bin });
  await rt.start("s1", spec({ disk_gb: 5 }), {}, { deadline: Date.now() + 600e3 });
  const calls = d.calls().map((a) => a.join(" "));
  const mk = calls.find((c) => c.includes("mkfs.ext4"));
  assert.ok(mk && /truncate -s 5120M \/imgs\/s1\.img/.test(mk) && /root_owner=10001:10001/.test(mk), mk);
  assert.ok(calls.some((c) => /^volume create .*--opt type=ext4 --opt device=\/var\/lib\/docker\/volumes\/cod-diskimgs\/_data\/s1\.img --opt o=loop cod-scratch-s1$/.test(c)), "loop volume");
  assert.ok(!calls.some((c) => /^volume create (--label \S+ )?cod-scratch-s1$/.test(c)), "EXPLOIT: plain (unlimited) scratch volume created");
  const runArgs = d.calls().find((a) => a[0] === "run" && a.includes("-d") && a.includes("cod-sess-s1"));
  assert.ok(runArgs.includes("type=volume,src=cod-scratch-s1,dst=/work"));
  assert.ok(calls.some((c) => c === "exec cod-sess-s1 df -Pk /work"), "quota verified");
});

test("audit #5: refuses the session when the quota can't be enforced (mkfs fails, or /work is bigger than disk_gb)", async () => {
  const big = fakeDocker({ dfKb: 900 * 1024 * 1024 }); // host-sized /work: quota not in effect
  await assert.rejects(new H.DockerRuntime({ docker: big.bin }).start("s2", spec({ disk_gb: 5 }), {}), /disk quota could not be enforced/);
  assert.ok(big.calls().some((a) => a[0] === "rm" && a.includes("cod-sess-s2")), "wiped after refusing");
  const noMkfs = fakeDocker({ failOn: "mkfs.ext4" });
  await assert.rejects(new H.DockerRuntime({ docker: noMkfs.bin }).start("s3", spec({ disk_gb: 5 }), {}), /disk quota could not be enforced/);
  assert.ok(!noMkfs.calls().some((a) => a[0] === "run" && a.includes("-d")), "no session container started");
});

test("audit #5: tmpfs mode caps /work in RAM and counts disk toward the RAM share", async () => {
  const a = H.buildRunArgs("t1", spec({ ram_gb: 2, disk_gb: 3 }), { disk: "tmpfs" });
  assert.ok(a.includes("/work:rw,nosuid,nodev,size=3072m,uid=10001,gid=10001,mode=0700"));
  assert.equal(a[a.indexOf("--memory") + 1], "5120m");
  assert.ok(!a.some((x) => /cod-scratch/.test(x)));
  const wenv = hostingHome({ maxSessions: 2, maxRamGb: 4, maxDiskGb: 20 });
  const m = new H.HostingManager({ env: wenv, runtime: Object.assign(new H.MockRuntime(), { disk: "tmpfs" }), log() {}, post: async () => ({}) });
  assert.match(m.localFits(spec({ ram_gb: 2, disk_gb: 3 })), /share/);
  await m.close();
});

test("audit #10: containers expire on their own, leases persist, and a restarted worker adopts or wipes leftovers", async () => {
  const a = H.buildRunArgs("e1", spec(), { maxSeconds: 600, now: 1_000_000_000 });
  assert.ok(!a.includes("infinity"), "EXPLOIT: sleep infinity outlives the worker");
  assert.equal(a[a.length - 1], "720"); // lease + 2 min grace, then PID 1 exits
  assert.ok(a.includes(`cod.expires=${1_000_000 + 720}`));
  const wenv = hostingHome({ maxSessions: 1 });
  const rt = new H.MockRuntime();
  const m1 = new H.HostingManager({ env: wenv, runtime: rt, log() {}, post: async () => ({}) });
  await m1.ready;
  await m1.start({ id: "live", spec: spec(), maxSeconds: 600 });
  clearInterval(m1.watchdog); // simulated crash: no close(), the container keeps running
  const leases = JSON.parse(fs.readFileSync(path.join(wenv.COD_WORKER_HOME, "hosting-leases.json"), "utf8"));
  assert.ok(leases.live && leases.live.deadline > Date.now());
  // leftovers: one with an expired lease, one with no lease at all
  rt.sessions.set("stale", { spec: spec(), expiresAt: Date.now() });
  rt.sessions.set("unknown", { spec: spec(), expiresAt: Date.now() + 1e6 });
  const l2 = { ...leases, stale: { spec: spec(), startedAt: 0, deadline: Date.now() - 3600e3 } };
  fs.writeFileSync(path.join(wenv.COD_WORKER_HOME, "hosting-leases.json"), JSON.stringify(l2));
  const m2 = new H.HostingManager({ env: wenv, runtime: rt, log() {}, post: async () => ({}) });
  await m2.ready;
  assert.deepEqual([...m2.sessions.keys()], ["live"], "live session adopted");
  assert.ok(rt.wiped.includes("stale") && rt.wiped.includes("unknown"));
  assert.match(m2.localFits(spec()), /no free session slot/, "EXPLOIT: restarted worker ignores the running session's capacity");
  m2.sessions.get("live").deadline = Date.now() - 120e3;
  await m2.enforce();
  assert.ok(rt.wiped.includes("live"), "adopted session stopped at its deadline");
  await m2.close();
});
