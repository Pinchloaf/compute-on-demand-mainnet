import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { layout, getClusterSetup, saveClusterSetup, clusterConfigPath } from "../src/easy/setup.js";

const page = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/easy/ui/wizard.html"), "utf8");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const A = "192.168.1.10:50052", B = "192.168.1.11:50052", C = "192.168.1.12:50052";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-cluster-preserve-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const L = layout({ COD_EASY_HOME: dir });
  return { L, file: clusterConfigPath(L) };
}

function browser(L) {
  const ids = {};
  const $ = (id) => (ids[id] ??= { style: {}, value: "", checked: false, disabled: false, innerHTML: "", addEventListener() {} });
  const messages = [], requests = [];
  const context = vm.createContext({
    $, esc: String, msg: (...m) => messages.push(m),
    api: async (method, url, value) => {
      requests.push({ method, url, value });
      if (url === "/api/confirm") { $("captured").body = value; throw new Error("captured"); }
      assert.equal(url, "/api/cluster");
      return method === "GET" ? getClusterSetup(L) : saveClusterSetup(L, value);
    },
  });
  const summary = page.slice(page.indexOf("function modeText"), page.indexOf('$("confirm").onclick'));
  const confirm = page.slice(page.indexOf('$("confirm").onclick'), page.indexOf("function showDone"));
  const cluster = page.slice(page.indexOf("async function loadCluster()"), page.indexOf('$("clOff").onclick'));
  vm.runInContext([
    "let loadReady = true;",
    'const D = { payoutSet: true, ownerPassphraseSet: true, sellerLimits: { allowedJobTypes: ["llm_chat"], maxConcurrentJobs: 1, maxJobsPerDay: 1 }, lmStudio: { detected: true, ok: true, url: "http://127.0.0.1:1234", models: [] } };',
    "const S = null; const isMainnet = () => true; const previewCap = () => 0;",
    summary, confirm, cluster,
  ].join("\n"), context);
  return { $, context, messages, requests };
}

const initial = { workers: [A, B], model: "example.gguf", alias: "small-demo", ctx: 4096, parallel: 2, localGpusGb: [12], workerGpusGb: [16, 8] };

test("reopening the cluster panel shows the saved weights", async (t) => {
  const { L, file } = fixture(t);
  saveClusterSetup(L, { ...initial, workers: "127.0.0.1:50052", workerGpusGb: [16] });
  const before = fs.readFileSync(file, "utf8");
  const c = getClusterSetup(L);
  assert.deepEqual(c.tensorSplit, { rpc: [4], gpus: [12] });
  assert.ok(c.splitNote.includes("-ts 4,12)"));
  const b = browser(L);
  await vm.runInContext("loadCluster()", b.context);
  assert.ok(b.$("clHelp").innerHTML.includes("-ts 4,12)"));
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("changing only the cluster label in the wizard preserves hidden settings", async (t) => {
  const { L, file } = fixture(t);
  saveClusterSetup(L, { ...initial, expectedTokensPerSec: 11, expectedPromptTokensPerSec: 55, jobTimeLimitSec: 200, thinking: "off" });
  const saved = read(file);
  Object.assign(saved, { quiet: false, startTimeoutSec: 300, extraArgs: ["--flash-attn", "on"], apiKey: "test-only-cluster-key" });
  fs.writeFileSync(file, JSON.stringify(saved));
  const wcfg = path.join(L.sellerWorker, "config.json");
  const cfg = read(wcfg);
  cfg.backends.lmstudio.cluster.healthTimeoutMs = 4500;
  fs.writeFileSync(wcfg, JSON.stringify(cfg));

  const b = browser(L);
  await vm.runInContext("loadCluster()", b.context);
  b.$("clLabel").value = "Evening test";
  await b.$("clSave").onclick();
  assert.deepEqual(read(file), saved);
  const cl = read(wcfg).backends.lmstudio.cluster;
  assert.deepEqual([cl.label, cl.expectedTokensPerSec, cl.expectedPromptTokensPerSec, cl.jobTimeLimitSec, cl.thinking, cl.healthTimeoutMs],
    ["Evening test", 11, 55, 200, "off", 4500]);
  const partial = saveClusterSetup(L, { label: "Another label" });
  assert.deepEqual(read(file), saved);
  assert.equal(JSON.stringify(partial).includes("test-only-cluster-key"), false);
  assert.ok(partial.splitNote.includes("-ts 4,2,12)"));
});

test("worker weights follow each worker when workers are inserted, reordered or removed", (t) => {
  const { L, file } = fixture(t);
  saveClusterSetup(L, initial);
  saveClusterSetup(L, { workers: [C, B, A], localGpusGb: "12" });
  assert.deepEqual(read(file).rpc, [C, B, A]);
  assert.deepEqual(read(file).tensorSplit, { rpc: [1, 2, 4], gpus: [12] });
  saveClusterSetup(L, { workers: [B, C] });
  assert.deepEqual(read(file).tensorSplit, { rpc: [2, 1], gpus: [12] });
  saveClusterSetup(L, { enabled: false });
  saveClusterSetup(L, { label: "Re-enabled" });
  assert.equal(getClusterSetup(L).enabled, true);
  assert.deepEqual(read(file).tensorSplit, { rpc: [2, 1], gpus: [12] });
  saveClusterSetup(L, { localGpusGb: "8, 24" });
  assert.deepEqual(read(file).tensorSplit, { rpc: [2, 1], gpus: [8, 24] });
});

test("explicit cluster settings override saved ones and explicit clearing still works", (t) => {
  const { L, file } = fixture(t);
  saveClusterSetup(L, initial);
  saveClusterSetup(L, { alias: "other", ctx: 2048, parallel: 3, workerGpusGb: [8, 16], thinking: "auto", model: "" });
  const c = read(file);
  assert.deepEqual([c.alias, c.ctx, c.parallel, c.model], ["other", 2048, 3, ""]);
  assert.deepEqual(c.tensorSplit, { rpc: [2, 4], gpus: [12] });
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => saveClusterSetup(L, { workers: "8.8.8.8:50052" }), /private LAN IP/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("wizard Confirm uses the preview value for a cleared gaming timer and keeps explicit zero", async (t) => {
  const { L } = fixture(t);
  const b = browser(L);
  b.$("mSell").checked = true;
  b.$("gamingEnabled").checked = true;
  for (const [value, expected] of [["", 10], ["0", 0], ["5", 5]]) {
    b.$("gamingIdleMin").value = value;
    await b.$("confirm").onclick();
    assert.equal(b.$("captured").body.gaming.unloadAfterIdleMin, expected, "idle value: " + value);
    vm.runInContext("renderSummary()", b.context);
    assert.ok(b.$("summary").innerHTML.includes("idle unload " + expected + "m"));
  }
});

test("saving a cluster immediately updates the review table", async (t) => {
  const { L } = fixture(t);
  const b = browser(L);
  b.$("lmsUrl").value = "http://127.0.0.1:1234";
  vm.runInContext("renderSummary()", b.context);
  assert.match(b.$("summary").innerHTML, /found at http:\/\/127\.0\.0\.1:1234/);
  b.$("clWorkers").value = A;
  b.$("clPort").value = "8091";
  await b.$("clSave").onclick();
  assert.match(b.$("summary").innerHTML, /edited to http:\/\/127\.0\.0\.1:8091 \(not probed yet\)/);
  for (const id of ["gamingIdleMin", "clWorkers", "clGpus", "clPort", "clLabel", "clModel", "clBin"])
    assert.ok(page.includes('<label for="' + id + '"'), id);
});
