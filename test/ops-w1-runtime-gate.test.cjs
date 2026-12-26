"use strict";
// fix-ops-w1 D-01 / D-02 / AMD: container-runtime version gate and vendor-neutral GPU hosting.
// A fake docker / nvidia-smi / nvidia-ctk (shell scripts) and fake sysfs + /dev trees stand in for real hosts, so this runs
// anywhere (no Docker, no GPU). Live counterpart: scripts/security/runtime-preflight.sh on a real host.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const H = require("../worker/lib/hosting.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-gate-"));
function script(dir, name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  return p;
}
// fake docker: answers "version" (plain or JSON) and "info" from canned values; everything else exits 0
function fakeDocker(dir, { engine = "29.1.3", runc = "1.4.0", runtimes = { runc: {} }, cdi = ["/etc/cdi", "/var/run/cdi"] } = {}) {
  const server = JSON.stringify({ Version: engine, Components: [{ Name: "Engine", Version: engine }, { Name: "containerd", Version: "2.2.2" }, ...(runc ? [{ Name: "runc", Version: runc }] : [])] });
  const info = JSON.stringify({ Runtimes: runtimes, CDISpecDirs: cdi });
  fs.writeFileSync(path.join(dir, "server.json"), server);
  fs.writeFileSync(path.join(dir, "info.json"), info);
  return script(dir, "docker", 'case "$*" in\n  *"version --format {{.Server.Version}}"*) echo ' + engine + ' ;;\n  *"version --format {{json .Server}}"*) cat ' + dir + '/server.json ;;\n  *info*) cat ' + dir + '/info.json ;;\n  *) exit 0 ;;\nesac');
}
const NVSMI = (free = 7830) => "echo '0, NVIDIA GeForce GTX 1070, 8192, " + (8192 - free) + ", " + free + ", 3, 580.196.07'";
function rt(dir, o = {}) {
  const env = { COD_SYSFS_ROOT: path.join(dir, "sys"), COD_DEV_ROOT: path.join(dir, "dev"), COD_ROCM_PATH: path.join(dir, "rocm"),
    COD_NVIDIA_SMI_BIN: o.nvsmi || path.join(dir, "no-nvidia-smi"), COD_NVIDIA_CTK_BIN: o.ctk || path.join(dir, "no-nvidia-ctk"), COD_ROCM_SMI_BIN: path.join(dir, "no-rocm-smi"), ...(o.env || {}) };
  return new H.DockerRuntime({ docker: fakeDocker(dir, o), env });
}
function amdTree(dir, { rocm = "7.1.1", kfd = true, renders = [128] } = {}) {
  const card = path.join(dir, "sys/class/drm/card0/device");
  fs.mkdirSync(card, { recursive: true });
  fs.writeFileSync(path.join(card, "vendor"), "0x1002\n");
  fs.writeFileSync(path.join(card, "mem_info_vram_total"), String(16 * 1024 ** 3));
  fs.writeFileSync(path.join(card, "mem_info_vram_used"), String(2 * 1024 ** 3));
  fs.writeFileSync(path.join(card, "gpu_busy_percent"), "4");
  fs.writeFileSync(path.join(card, "product_name"), "AMD Radeon RX 7900 XTX");
  fs.mkdirSync(path.join(dir, "dev/dri"), { recursive: true });
  if (kfd) fs.writeFileSync(path.join(dir, "dev/kfd"), "");
  for (const n of renders) { fs.writeFileSync(path.join(dir, "dev/dri/renderD" + n), ""); fs.mkdirSync(path.join(card, "drm/renderD" + n), { recursive: true }); }
  if (rocm) { fs.mkdirSync(path.join(dir, "rocm/.info"), { recursive: true }); fs.writeFileSync(path.join(dir, "rocm/.info/version"), rocm + "-123\n"); }
}

test("D-01: hosting is refused on a runc with a known container escape (Leaky Vessels, Nov 2025 trio)", async () => {
  for (const [v, ok] of [["1.1.12", false], ["1.1.11", false], ["1.0.0-rc95", false], ["1.2.7", false], ["1.2.8", true], ["1.3.2", false], ["1.3.3", true], ["1.4.0-rc.2", false], ["1.4.0-rc.3", true], ["1.4.0", true], ["1.4.0-0ubuntu1", true], ["1.5.3", true], ["1.6.0", true]]) {
    const d = await rt(tmp(), { runc: v }).detect();
    assert.equal(d.ok, ok, "runc " + v + ": " + JSON.stringify(d));
    if (!ok) assert.match(d.reason, /runc .*vulnerable|CVE-20(24-21626|25-31133)/);
    assert.equal(d.runc, v);
  }
});
test("D-01: unknown runc version fails closed; an owner-verified distro build can be accepted explicitly", async () => {
  const d = await rt(tmp(), { runc: null }).detect();
  assert.equal(d.ok, false);
  assert.match(d.reason, /runc version/);
  const ok = await rt(tmp(), { runc: "1.1.12-0ubuntu3.1", env: { COD_RUNC_VERIFIED: "1.1.12-0ubuntu3.1" } }).detect();
  assert.equal(ok.ok, true);
  assert.ok(ok.warnings.some((w) => /COD_RUNC_VERIFIED/.test(w)));
});
test("D-01: low / non-Docker-reachable runc advisories are warnings, not refusals (Z640: runc 1.4.0-0ubuntu1)", async () => {
  const d = await rt(tmp(), { runc: "1.4.0-0ubuntu1" }).detect();
  assert.equal(d.ok, true);
  assert.ok(d.warnings.some((w) => /GHSA-g2c3-j8g3-7gpw/.test(w)), JSON.stringify(d.warnings));
  const n = await rt(tmp(), { runc: "1.4.4" }).detect();
  assert.ok(!n.warnings.some((w) => /GHSA-g2c3/.test(w)));
});
test("D-02: GPU hosting is refused on an NVIDIA Container Toolkit below 1.19.1 (CVE-2026-24260), CPU hosting continues", async () => {
  for (const [v, gpu] of [["1.16.0", false], ["1.17.7", false], ["1.17.8", false], ["1.19.0", false], ["1.19.1", true], ["1.20.0", true]]) {
    const dir = tmp();
    const d = await rt(dir, { runtimes: { runc: {}, nvidia: {} }, nvsmi: script(dir, "nvidia-smi", NVSMI()), ctk: script(dir, "nvidia-ctk", "echo 'NVIDIA Container Toolkit CLI version " + v + "'; echo 'commit: abc'") }).detect();
    assert.equal(d.ok, true, v);
    assert.equal(d.gpu, gpu, v + " " + JSON.stringify(d));
    assert.equal(d.gpuVendor, "nvidia");
    if (!gpu) assert.match(d.gpuReason, /CVE-20(24-0132|25-23266|26-24260)/);
  }
});
test("missing NVIDIA container runtime: GPU found, clear install hint, CPU hosting still on (the Z640 today)", async () => {
  const dir = tmp();
  const d = await rt(dir, { runtimes: { runc: {}, "io.containerd.runc.v2": {} }, nvsmi: script(dir, "nvidia-smi", NVSMI()) }).detect();
  assert.equal(d.ok, true);
  assert.equal(d.gpu, false);
  assert.match(d.gpuReason, /NVIDIA GPU found but the container runtime is missing: install the NVIDIA Container Toolkit/);
  assert.equal(d.gpus.length, 1);
});
test("AMD: ROCm GPU detected from sysfs + /dev/kfd; container flags are device passthrough, never --privileged or --gpus", async () => {
  const dir = tmp();
  amdTree(dir);
  const r = rt(dir);
  const d = await r.detect();
  assert.equal(d.ok, true);
  assert.equal(d.gpu, true, JSON.stringify(d));
  assert.equal(d.gpuVendor, "amd");
  assert.equal(d.gpus[0].vendor, "amd");
  assert.equal(d.gpus[0].vramGb, 16);
  assert.equal(d.gpus[0].vramFreeGb, 14);
  const img = Object.keys(H.APPROVED_IMAGES).find((i) => H.APPROVED_IMAGES[i].gpu === "amd");
  assert.ok(img, "an approved ROCm image");
  const a = H.buildRunArgs("a1", { image: img, cpus: 2, ram_gb: 4, gpus: 1, disk_gb: 5, network: "none" }, { gpu: d.gpuRun });
  assert.ok(a.includes("--device=" + path.join(dir, "dev/kfd")) || a.includes("--device=/dev/kfd"), a.join(" "));
  assert.ok(a.some((x) => /^--device=.*renderD128$/.test(x)));
  assert.ok(a.includes("--group-add"));
  for (const bad of ["--privileged", "--gpus", "--device"]) assert.ok(!a.includes(bad), bad);
  assert.ok(!a.some((x) => /seccomp=unconfined|apparmor=unconfined/.test(x)));
});
test("AMD: ROCm below the AMD-SB-6028 fix (7.1) or a missing /dev/kfd disables GPU hosting with a clear reason", async () => {
  let dir = tmp();
  amdTree(dir, { rocm: "6.4.1" });
  let d = await rt(dir).detect();
  assert.equal(d.gpu, false);
  assert.match(d.gpuReason, /ROCm 6\.4\.1 .*AMD-SB-6028/);
  dir = tmp();
  amdTree(dir, { kfd: false });
  d = await rt(dir).detect();
  assert.equal(d.gpu, false);
  assert.match(d.gpuReason, /AMD GPU found but the container runtime is missing: .*\/dev\/kfd/);
});
test("buildRunArgs: device passthrough is allowlisted (only /dev/kfd and DRI render nodes, only for AMD GPU sessions)", () => {
  const img = Object.keys(H.APPROVED_IMAGES).find((i) => H.APPROVED_IMAGES[i].gpu === "amd");
  assert.throws(() => H.buildRunArgs("a2", { image: img, cpus: 1, ram_gb: 1, gpus: 1, disk_gb: 1, network: "none" }, { gpu: { vendor: "amd", devices: ["/dev/sda"], groups: [] } }), /device/);
  assert.throws(() => H.buildRunArgs("a3", { image: img, cpus: 1, ram_gb: 1, gpus: 1, disk_gb: 1, network: "none" }), /AMD GPU/);
  const nv = H.buildRunArgs("n1", { image: "nvidia/cuda:12.6.3-runtime-ubuntu24.04", cpus: 1, ram_gb: 1, gpus: 1, disk_gb: 1, network: "none" });
  assert.ok(nv.includes("--gpus") && !nv.some((x) => /^--device/.test(x)));
});
test("an NVIDIA image on an AMD host (or the reverse) is refused before docker runs", async () => {
  const dir = tmp();
  amdTree(dir);
  const env = { COD_WORKER_HOME: path.join(dir, "home"), COD_ALLOW_UNLOCKED_HOME: "1" };
  const m = new H.HostingManager({ env, runtime: rt(dir), log: () => {}, post: async () => ({}) });
  await m.ready;
  m.rt = await m.runtime.detect(); m.rtAt = Date.now();
  assert.match(m.gpuMismatch({ image: "nvidia/cuda:12.6.3-runtime-ubuntu24.04", gpus: 1 }), /needs an NVIDIA GPU/);
  await m.close();
});
