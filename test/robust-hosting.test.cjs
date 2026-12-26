"use strict";
// rt8: hosting's default disk=loop needs the Docker daemon to loop-mount an ext4 image; where it can't, every host_open died
// with a bare "sandbox failed to start". The default now falls back to size-capped tmpfs (with a warning); an owner who chose
// loop explicitly gets a clear error that names COD_HOSTING_DISK=tmpfs.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const H = require("../worker/lib/hosting.cjs");
const ops = require("../worker/lib/ops.cjs");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const spec = (o = {}) => ({ image: Object.keys(H.APPROVED_IMAGES)[0], cpus: 1, ram_gb: 1, gpus: 0, disk_gb: 1, network: "none", ...o });
function hostingHome(hosting) {
  const wenv = { COD_WORKER_HOME: tmp("cod-rh-"), COD_HOSTING_RUNTIME: "mock", COD_ALLOW_MOCK_RUNTIME: "1" };
  ops.approve(wenv, { ownerName: "Darren", passphrase: "owner-pass-123" });
  H.enableLocal(wenv, { passphrase: "owner-pass-123", hosting: { maxSessions: 1, maxCpus: 4, maxRamGb: 8, maxGpus: 1, maxDiskGb: 20, networkPolicies: ["none"], ...hosting } });
  return wenv;
}
/** fake `docker` CLI: logs argv, answers the queries the runtime makes, fails any call whose argv contains `failOn`. */
function fakeDocker({ dfKb = 1024 * 1024, failOn = null } = {}) {
  const dir = tmp("cod-rfd-");
  const log = path.join(dir, "calls.jsonl");
  const bin = path.join(dir, "docker");
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("fs"); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
const j = a.join(" ");
if (${JSON.stringify(failOn)} && j.includes(${JSON.stringify(failOn)})) { process.stderr.write("failed to mount local volume: mount /var/lib/x.img: operation not permitted"); process.exit(32); }
if (j.startsWith("version") && j.includes("json .Server")) process.stdout.write(JSON.stringify({ Version: "24.0.7", Components: [{ Name: "runc", Version: "1.3.3" }] }) + "\\n");
else if (j.startsWith("version")) process.stdout.write("24.0.7\\n");
else if (j.startsWith("volume inspect")) process.stdout.write("/var/lib/docker/volumes/cod-diskimgs/_data\\n");
else if (a[0] === "exec" && a.includes("df")) process.stdout.write("Filesystem 1024-blocks Used Available Capacity Mounted on\\ntmpfs ${dfKb} 24 ${dfKb} 1% /work\\n");
`, { mode: 0o755 });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { bin, calls };
}
const skip = process.platform === "win32" ? "fake docker is a shebang script" : false;

test("default disk mode: loop mounts are not possible -> tmpfs fallback with a size cap and a warning (session starts)", { skip }, async () => {
  const d = fakeDocker({ failOn: "dst=/w node" }); // the probe's mount of a loop scratch volume fails like on rootless Docker
  const logs = [];
  const rt = new H.DockerRuntime({ docker: d.bin }); // COD_HOSTING_DISK not set
  const m = new H.HostingManager({ env: hostingHome({ maxSessions: 2, maxRamGb: 8 }), runtime: rt, log: (l) => logs.push(l), post: async () => ({}) });
  await m.ready;
  await m.start({ id: "s1", spec: spec({ disk_gb: 1 }), maxSeconds: 600 });
  assert.equal(rt.disk, "tmpfs");
  assert.ok(m.sessions.has("s1") && !m.sessions.get("s1").pending, "the session started");
  assert.ok(logs.some((l) => /WARNING.*loop-mounted scratch is not available.*tmpfs.*COD_HOSTING_DISK=tmpfs/.test(l)), logs.join("\n"));
  assert.equal(logs.filter((l) => /WARNING/.test(l)).length, 1, "warned once");
  const run = d.calls().find((a) => a[0] === "run" && a.includes("-d") && a.includes("cod-sess-s1"));
  assert.ok(run.includes("/work:rw,nosuid,nodev,size=1024m,uid=10001,gid=10001,mode=0700"), "size-capped tmpfs /work");
  assert.ok(!run.some((x) => /cod-scratch-s1/.test(x)));
  // tmpfs scratch is RAM: the owner's RAM share now includes disk_gb
  assert.match(m.localFits(spec({ ram_gb: 5, disk_gb: 4 })), /share/);
  assert.ok(!d.calls().some((a) => a.join(" ").includes("probe-") && a[0] === "volume" && a[1] === "create") || d.calls().some((a) => a[0] === "volume" && a[1] === "rm" && a.join(" ").includes("probe-")), "probe volume cleaned up");
  await m.close();
});

test("default disk mode: when loop works it stays loop (no fallback)", { skip }, async () => {
  const d = fakeDocker();
  const rt = new H.DockerRuntime({ docker: d.bin });
  assert.equal(await rt.probeDisk(), null);
  assert.equal(rt.disk, "loop");
});

test("COD_HOSTING_DISK=loop chosen explicitly is never switched; the failure is reported with the cause and the tmpfs hint", { skip }, async () => {
  const d = fakeDocker({ failOn: "src=cod-scratch-s9,dst=/work" });
  const rt = new H.DockerRuntime({ docker: d.bin, disk: "loop", diskExplicit: true });
  assert.equal(await rt.probeDisk(), null);
  assert.equal(rt.disk, "loop");
  const m = new H.HostingManager({ env: hostingHome({}), runtime: rt, log() {}, post: async () => ({}) });
  await m.ready;
  await m.start({ id: "s9", spec: spec(), maxSeconds: 600 });
  assert.ok(!m.sessions.has("s9"));
  const why = m.startErrors.get("s9");
  assert.match(why, /docker run failed/);
  assert.match(why, /COD_HOSTING_DISK=tmpfs/);
  await m.close();
});

test("a session start refused by the owner's limits records why (the peer path shows it instead of a bare 'sandbox failed to start')", async () => {
  const m = new H.HostingManager({ env: hostingHome({ maxSessions: 1 }), runtime: Object.assign(new H.MockRuntime(), {}), log() {}, post: async () => ({}) });
  await m.ready;
  await m.start({ id: "a", spec: spec(), maxSeconds: 600 });
  await m.start({ id: "b", spec: spec(), maxSeconds: 600 });
  assert.match(m.startErrors.get("b"), /no free session slot/);
  await m.close();
});
