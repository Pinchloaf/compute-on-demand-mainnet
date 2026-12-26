"use strict";
// fix-ops-w1 (Darren t253/t254): resource-aware admission. Free RAM and free VRAM per GPU are read live (other apps such as
// LM Studio hold them); work is offered / admitted only when it fits with a safety margin, re-checked right before it starts.
// Readings are mocked here; the Z640's real numbers on 2026-12-12 were ~1 GB free RAM and ~1.5 GB free VRAM on its GTX 1070.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const C = require("../worker/lib/config.cjs");
const { AdmissionGate } = require("../worker/lib/admission.cjs");
const H = require("../worker/lib/hosting.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-res-"));
function home(limits = {}, config = null) {
  const env = { COD_WORKER_HOME: tmp(), COD_FAKE_IDLE_SECONDS: "99999" };
  C.write("consent.json", { limits: C.sanitizeLimits({ allowedJobTypes: ["run_cpu_task", "llm_chat", "generate_image", "transcribe_audio"], idleOnly: false, maxConcurrentJobs: 4, ...limits }) }, env);
  if (config) C.write("config.json", config, env);
  return env;
}
const Z640 = { freeRamGb: 1, totalRamGb: 15, gpus: [{ vendor: "nvidia", index: 0, name: "NVIDIA GeForce GTX 1070", vramGb: 8, vramFreeGb: 1.5 }] };
const ROOMY = { freeRamGb: 10, totalRamGb: 15, gpus: [{ vendor: "nvidia", index: 0, name: "NVIDIA GeForce GTX 1070", vramGb: 8, vramFreeGb: 7.8 }] };

test("Z640 today (1 GB RAM, 1.5 GB VRAM free): image generation is declined as busy instead of OOMing; small jobs still fit", async () => {
  const g = new AdmissionGate({ env: home(), resourceProbe: async () => Z640 });
  await g.refreshResources();
  assert.match(g.check("generate_image") || "", /^busy \(.*insufficient free VRAM/);
  assert.equal(g.check("run_cpu_task"), null);
  assert.equal(g.check("llm_chat"), null, "an LLM already resident in LM Studio needs little extra VRAM");
  await assert.rejects(g.admit("generate_image"), (e) => e.code === "busy" && /VRAM/.test(e.message));
});
test("the safety margin is configurable (config.json resources.ramMarginGb / env COD_RAM_MARGIN_GB)", async () => {
  const strict = new AdmissionGate({ env: home({}, { resources: { ramMarginGb: 0.9 } }), resourceProbe: async () => Z640 });
  await strict.refreshResources();
  assert.match(strict.check("run_cpu_task") || "", /insufficient free RAM/);
  const env = { ...home(), COD_RAM_MARGIN_GB: "0.1" };
  const loose = new AdmissionGate({ env, resourceProbe: async () => Z640 });
  await loose.refreshResources();
  assert.equal(loose.check("run_cpu_task"), null);
});
test("admit re-reads free memory right before the job starts (another app grabbed the VRAM after the bid)", async () => {
  let snap = ROOMY;
  const g = new AdmissionGate({ env: home(), resourceProbe: async () => snap });
  await g.refreshResources();
  assert.equal(g.check("generate_image"), null, "fits while the GPU is free");
  snap = Z640; // LM Studio loads a model between the bid and the run
  await assert.rejects(g.admit("generate_image"), /insufficient free VRAM/);
  assert.equal(g.running.size, 0);
});
test("jobs admitted a moment ago count against free memory before the reading shows them (no double booking)", async () => {
  const snap = { freeRamGb: 10, totalRamGb: 15, gpus: [{ vendor: "nvidia", index: 0, name: "x", vramGb: 12, vramFreeGb: 9 }] };
  const g = new AdmissionGate({ env: home(), resourceProbe: async () => snap });
  const a = await g.admit("generate_image"); // needs ~4 GB VRAM
  const b = await g.admit("generate_image");
  await assert.rejects(g.admit("generate_image"), /insufficient free VRAM/, "9 GB free - 2 x 4 GB pending leaves < 4 GB + margin");
  a.release(); b.release();
});
test("advertised capacity follows the readings (capacity() lists only tools that fit now)", async () => {
  let snap = Z640;
  const g = new AdmissionGate({ env: home(), resourceProbe: async () => snap });
  await g.refreshResources();
  let cap = g.capacity(["run_cpu_task", "llm_chat", "generate_image"]);
  assert.deepEqual(cap.fits.sort(), ["llm_chat", "run_cpu_task"]);
  assert.equal(cap.freeRamGb, 1);
  assert.equal(cap.gpus[0].vramFreeGb, 1.5);
  snap = ROOMY;
  await g.refreshResources();
  cap = g.capacity(["run_cpu_task", "llm_chat", "generate_image"]);
  assert.deepEqual(cap.fits.sort(), ["generate_image", "llm_chat", "run_cpu_task"]);
});
test("hosting: a session that does not fit free RAM / VRAM is refused before docker runs, with the reason", async () => {
  const env = home();
  C.write("hosting.json", { enabled: true, maxSessions: 2, maxCpus: 8, maxRamGb: 16, maxGpus: 1, maxDiskGb: 20, allowedHours: "00:00-24:00", networkPolicies: ["none"], allowedImages: Object.keys(H.APPROVED_IMAGES) }, env);
  const m = new H.HostingManager({ env, runtime: new H.MockRuntime(), log: () => {}, post: async () => ({}), resourceProbe: async () => Z640 });
  await m.ready;
  await m.refreshResources();
  const spec = { image: "python:3.12-slim", cpus: 1, ram_gb: 2, gpus: 0, disk_gb: 1, network: "none" };
  assert.match(m.localFits(spec) || "", /insufficient free RAM/);
  assert.equal(m.localFits({ ...spec, ram_gb: 0.25 }), null);
  assert.match(m.localFits({ ...spec, image: "nvidia/cuda:12.6.3-runtime-ubuntu24.04", ram_gb: 0.25, gpus: 1 }) || "", /insufficient free VRAM/);
  await m.close();
});
test("resources.snapshot reads MemAvailable on Linux (not MemFree) and per-GPU free VRAM", async () => {
  const R = require("../worker/lib/resources.cjs");
  const d = tmp();
  fs.writeFileSync(path.join(d, "meminfo"), "MemTotal:       15758336 kB\nMemFree:          262144 kB\nMemAvailable:    1048576 kB\n");
  const s = await R.snapshot({ env: { COD_MEMINFO_PATH: path.join(d, "meminfo") }, listGpus: async () => Z640.gpus });
  assert.equal(s.freeRamGb, 1);
  assert.equal(s.gpus[0].vramFreeGb, 1.5);
});
