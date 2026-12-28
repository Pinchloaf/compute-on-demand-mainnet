// Wave 2b Issue #9 regressions (comments after the first Wave 2 PR).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { slug, pickModel } from "../src/models.js";
import { BatchRunner, normalizeSpec } from "../src/batch.js";
import { Relayer } from "../src/gas.js";
import { SeedService } from "../src/seeds.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-wave2b-"));

test("COD_RELAY_MINUTES typo falls back to 60 instead of NaN", () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", "import { RELAY_DURATION_LIMIT_MS } from './node/src/p2p.js'; console.log(RELAY_DURATION_LIMIT_MS)"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, COD_RELAY_MINUTES: "oops" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "3600000");
});

test("seed export drops self after reachability is lost", () => {
  const s = Object.create(SeedService.prototype);
  let addrs = ["/ip4/8.8.8.8/tcp/4001"];
  Object.assign(s, { book: {}, o: { advertise: true, minUptimeMs: 0, lan: false }, cod: { opts: {}, peerId: "peer", relayNet: { reachable: new Set(addrs) }, addrs: () => addrs }, confirmedPublic: () => addrs, confirmedSince: Date.now(), startedAt: Date.now() });
  s.tick();
  assert.equal(s.selfSeed().length > 0, true);
  addrs = [];
  s.cod.relayNet.reachable = new Set();
  s.confirmedPublic = () => addrs;
  s.tick();
  assert.equal(s.selfSeed().length, 0);
  assert.equal(s.book.self, null);
});

test("Relayer constructor stores chargeFees", () => {
  const r = Object.create(Relayer.prototype);
  r.cfg = { chainId: 31337 };
  r.chargeFees = true;
  assert.equal(r.charges(), true);
  r.chargeFees = false;
  assert.equal(r.charges(), false);
  const src = read("node/src/gas.js");
  assert.match(src, /chargeFees/);
  assert.match(src, /Object\.assign\(this, \{[^}]*chargeFees/);
});

test("buyer session holds count toward earningsSummary spentUsd", () => {
  const src = read("node/src/onboarding.js");
  assert.match(src, /SessionOpened\(null, address\)/);
  assert.match(src, /sOpenBuyer\.reduce/);
});

test("resumeAttempt awaits Committed delivery so rejections stay structured", () => {
  const src = read("node/src/batch.js");
  assert.match(src, /return await this\.buyer\.deliver\(att\.peer, \{ \.\.\.att\.quote, deadlineSec: 600 \}, att\.jobId, \{ release: rec\.spec\.release && p\.replicate === 1, deadline: att\.deadline, resume: true \}\)/);
});

test("non-Latin extensionless model ids do not collide through empty slugs", () => {
  const llm = [{ id: "中文" }, { id: "日文" }];
  assert.equal(slug("日文"), "");
  assert.equal(pickModel({ llm }, "llm_chat", { model: "日文" })?.id, "日文");
  assert.equal(pickModel({ llm }, "llm_chat", { model: "法文" }), null);
  assert.equal(pickModel({ llm }, "llm_chat", { model: "中文" })?.id, "中文");
});

test("per-piece max_price_usd must be a positive number", () => {
  const spec = { budget_usd: 2, max_per_piece_usd: 1, pieces: [{ tool: "run_cpu_task", args: {} }] };
  assert.equal(normalizeSpec(spec).pieces[0].maxPerPieceUsd, null);
  assert.throws(() => normalizeSpec({ ...spec, pieces: [{ tool: "run_cpu_task", args: {}, max_price_usd: 0 }] }), (e) => e.code === "bad_batch");
  assert.throws(() => normalizeSpec({ ...spec, pieces: [{ tool: "run_cpu_task", args: {}, max_price_usd: -1 }] }), (e) => e.code === "bad_batch");
});

test("cancel while waiting for budget does not dispatch the waiting piece", async () => {
  const calls = [];
  let release, started;
  const first = new Promise((r) => (started = r));
  const hold = new Promise((r) => (release = r));
  const runner = new BatchRunner({
    buyer: {
      wallet: { authorizeSpend() {} },
      prefs: { get: () => ({ blocklist: [] }) },
      async runJob(_, args) {
        calls.push(args.label);
        if (args.label === "A") { started(); await hold; }
        return { status: "unfilled", reason: "test" };
      },
    },
    dir: tmp(),
  });
  const id = runner.start({ budget_usd: 1, max_per_piece_usd: 1, max_retries: 0, concurrency: 2, pieces: ["A", "B"].map((label) => ({ tool: "run_cpu_task", args: { label } })) }).batchId;
  await first;
  runner.cancel(id);
  release();
  await runner.wait(id, 2500);
  assert.deepEqual(calls, ["A"]);
  assert.equal(runner.get(id).status, "cancelled");
});

test("docs sticky header padding, copy failure hint, dashboard selection and address line breaks", () => {
  const docs = read("docs/index.html");
  assert.match(docs, /scroll-padding-top/);
  assert.match(docs, /Select and copy/);
  const css = read("node/src/dashboard/style.css");
  assert.match(css, /white-space:pre-line/);
  const app = read("node/src/dashboard/app.js");
  assert.match(app, /identical poll: keep the current selection mounted/);
});

test("wizard hides the automatic hint after a manual mode change and wraps long model names", () => {
  const html = read("node/src/easy/ui/wizard.html");
  assert.match(html, /buy === !!D\.mode\.buy && sell === !!D\.mode\.sell/);
  assert.match(html, /overflow-wrap:\s*anywhere/);
});

test("gpu soak uses completion tokens, keeps null latencies, and always stops the server", async () => {
  const soak = read("scripts/gpu/soak.mjs").replace(/^import .*$/gm, "");
  const pct = vm.runInNewContext(read("scripts/gpu/lib.mjs").match(/^export const pct = .*$/m)[0].slice(7) + "\npct");
  async function run(test) {
    let result, stopped = 0;
    const ctx = {
      process: { argv: ["node", "soak", "4b", "1"] }, performance, pct,
      console: { log() {} }, setInterval() {}, clearInterval() {}, lorem() {},
      startServer: async () => ({ ok: true, stop: async () => { stopped++; } }),
      fs: { createWriteStream: () => ({ write() {}, end() {} }), writeFileSync: (_, s) => { if (test === "full") throw Error("ENOSPC"); result = JSON.parse(s); } },
      chat: async () => ({ status: test === "failed" ? 503 : 200, ms: 1000, chunks: test === "batched" ? 2 : 40, usage: { completion_tokens: 40 } }),
      sleep: async () => { await 0; await 0; },
    };
    try { await vm.runInNewContext("(async()=>{" + soak + "\n})()", ctx); } catch (e) { result = e.message; }
    return { result, stopped };
  }
  const batched = await run("batched");
  assert.equal(batched.result.perStreamTokPerS_first3rd, 40);
  const failed = await run("failed");
  assert.equal(failed.result.latP50, null);
  assert.equal(failed.result.latP95, null);
  const full = await run("full");
  assert.equal(full.result, "ENOSPC");
  assert.equal(full.stopped, 1);
});
