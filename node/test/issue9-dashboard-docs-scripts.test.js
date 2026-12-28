// Issue #9 dashboard / docs / benchmark-script regressions (BUG-019, 030, 038, 047-052, 061-067, 073-079, 081-083, 091-101, 320px grid).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import vm from "node:vm";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StarterNode } from "../src/starter.js";
import { parseSmiCsv, takeSseEvents, sseData, chat } from "../../scripts/gpu/lib.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-issue9-"));
const runNode = (args, opts = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { encoding: "utf8", ...opts });
  let stdout = "", stderr = "";
  p.stdout.on("data", (d) => { stdout += d; });
  p.stderr.on("data", (d) => { stderr += d; });
  p.on("close", (status) => resolve({ status, stdout, stderr }));
});

test("BUG-019: dashboard modelsOnline keeps distinct LLM variants and stays stable across refresh order", async () => {
  const node = { services: {}, getPeers: () => ["A", "B"], getConnections: () => [] };
  const d = new StarterNode({ p2p: { node, gossipLog: [], addrs: () => [] } });
  d.ratings = [];
  let ts = Date.now() - 5000;
  const seen = [];
  for (const peerId of "ABAB") {
    const [quant, contextLength, tokensPerSec] = peerId === "A" ? ["Q8_0", 32768, 12] : ["Q4_K_M", 4096, 60];
    d.offers.delete(peerId);
    d.offers.set(peerId, { peerId, ts: ++ts, capabilities: ["/cod/llm"], models: { llm: [{ id: "qwen2.5-7b-instruct", quant, contextLength, tokensPerSec }] } });
    const s = await d.state();
    seen.push(s.modelsOnline.map((m) => [m.providers, m.quant, m.contextLength, m.tokensPerSec]));
  }
  for (const rows of seen.slice(1)) {
    assert.equal(rows.length, 2, JSON.stringify(rows));
    const q8 = rows.find((r) => r[1] === "Q8_0"), q4 = rows.find((r) => r[1] === "Q4_K_M");
    assert.deepEqual(q8, [1, "Q8_0", 32768, 12]);
    assert.deepEqual(q4, [1, "Q4_K_M", 4096, 60]);
  }
});

test("BUG-030: overlapping dashboard polls ignore a slower older /api/state", async () => {
  const app = read("node/src/dashboard/app.js");
  const pending = [], seen = [];
  const tick = vm.runInNewContext(
    app.slice(app.indexOf("let pollSeq"), app.indexOf("tick(); setInterval")) + "\n;tick",
    { fetch: () => new Promise((resolve) => pending.push((n) => resolve({ json: async () => n }))), render: (n) => seen.push(n) },
  );
  const first = tick(), second = tick();
  pending[1](102); await second;
  pending[0](101); await first;
  assert.deepEqual(seen, [102]);
});

test("BUG-038: volume columns keep six-decimal fill prices", () => {
  const app = read("node/src/dashboard/app.js");
  const render = app.slice(0, app.indexOf("let pollSeq"));
  for (const priceUsd of [0.0005, 0.000525, 0.000475]) {
    const fill = { fills1h: 1, fills24h: 1, openBids: 0, providersAsking: 0, lastFillUsd: priceUsd, volume24hUsd: priceUsd, recentFills: [{ priceUsd }] };
    const win = { completed: 1, failed: 0, challenged: 0, volumeUsd: priceUsd };
    const state = { market: { stats: { run_cpu_task: fill }, openBids: [] }, jobs: { lastHour: win, lastDay: win, allTime: win }, peers: { list: [], agents: 0 }, chain: {}, node: { systemLoad: [], addrs: [] }, gossip: { byTopic: {} }, providersByCapability: {}, relay: {}, dht: {}, bandwidth: {} };
    const tables = {};
    const document = { getElementById: () => ({ replaceChildren() {} }), createElement: () => ({ append() {} }) };
    vm.runInNewContext(render + "\ndl=()=>{};table=(id,h,rows)=>tables[id]=rows;render(state)", { document, tables, state });
    const r = tables.market[0];
    const want = "$" + String(priceUsd);
    assert.equal(r[6], want);
    assert.equal(r[8], want);
    assert.equal(r[9], want);
    assert.equal(tables.jobs[0][4], want);
  }
});

test("BUG-091: agents connected tile uses peers.agents, not every connected peer", () => {
  const starter = read("node/src/starter.js");
  const app = read("node/src/dashboard/app.js");
  const peers = [{ name: "worker", registered: true }, { name: null, registered: false }];
  const counts = vm.runInNewContext("(" + starter.match(/peers: (\{ connected: .*? \}),/)[1] + ")", { peers });
  const firstTile = app.match(/const tiles = \[(\["agents connected", [^\]]+\])/)[1];
  assert.equal(counts.connected, 2);
  assert.equal(counts.agents, 1);
  assert.equal(JSON.stringify(vm.runInNewContext(firstTile, { s: { peers: counts } })), JSON.stringify(["agents connected", 1]));
});

test("BUG-320px: grid columns can shrink below 320px so the starter dashboard keeps its gutters", () => {
  const css = read("node/src/dashboard/style.css");
  assert.match(css, /minmax\(min\(320px,\s*100%\),\s*1fr\)/);
  assert.doesNotMatch(css, /minmax\(320px,\s*1fr\)/);
});

test("BUG-073: docs Copy button restores Copy after a double click", async () => {
  const timers = [], btn = { textContent: "Copy", getAttribute: () => "cfg-cli", addEventListener: (_, f) => { btn.click = f; } };
  vm.runInNewContext(read("docs/index.html").split("<script>").at(-1).split("</script>")[0], {
    document: { querySelectorAll: () => [btn], querySelector: () => ({ offsetHeight: 80 }), getElementById: () => ({ textContent: "example" }), documentElement: { style: { setProperty() {} } } },
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (f) => { timers.push(f); return timers.length; },
    clearTimeout: (id) => { if (id) timers[id - 1] = () => {}; },
  });
  btn.click(); await Promise.resolve(); btn.click(); await Promise.resolve();
  const labels = timers.map((f) => { f(); return btn.textContent; });
  assert.deepEqual(labels, ["Copied", "Copy"]);
});

test("BUG-047/048/049/050: GPU helpers parse multi-card CSV, file URLs, SSE, and merged usage", async () => {
  const rows = parseSmiCsv("1024, 8192, 1, 60, 82, 1000, 7000, 0x0, 42\n2048, 8192, 1, 60, 82, 1000, 7000, 0x0, 41");
  assert.equal(rows.length, 2);
  assert.equal(rows[0][8], "42");
  assert.equal(rows[1][0], "2048");
  const lib = read("scripts/gpu/lib.mjs");
  assert.match(lib, /fileURLToPath\(new URL\("\.\.\/\.\.", import\.meta\.url\)\)/);

  const sse = async (chunks) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of chunks) res.write(c);
      res.end();
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try { return await chat(srv.address().port, { messages: [] }, { stream: true, key: "k" }); }
    finally { srv.close(); }
  };
  const content = { choices: [{ delta: { content: "ok" } }] };
  for (const [nl, sp] of [["\n", " "], ["\r\n", " "], ["\n", ""]]) {
    const msg = "data:" + sp + JSON.stringify(content) + nl + nl;
    const res = await sse([Buffer.from(msg.slice(0, -1)), Buffer.from(msg.slice(-1))]);
    assert.equal(res.text, "ok", JSON.stringify([nl, sp, res]));
    assert.equal(res.chunks, 1);
  }
  const merged = await sse([Buffer.from('data: {"timings":{"predicted_n":4}}\n\ndata: {"usage":{"completion_tokens":4}}\n\n')]);
  assert.equal(merged.usage.completion_tokens, 4);
  assert.equal(merged.usage.timings.predicted_n, 4);

  const taken = takeSseEvents("data:x\r\n\r\ndata: y\n\n");
  assert.equal(sseData(taken.events[0]), "x");
  assert.equal(sseData(taken.events[1]), "y");
});

test("BUG-061/062/063/081: conc.mjs uses usage tokens, keeps null latencies, saves load failures, stops after warm-up errors", async () => {
  const conc = read("scripts/gpu/conc.mjs").replace(/^import .*$/gm, "");
  const pct = vm.runInNewContext(read("scripts/gpu/lib.mjs").match(/^export const pct = .*$/m)[0].slice(7) + "\npct");
  async function run(chunks, status = 200, last = 4, warmFail = false) {
    let output, stops = 0, starts = 0, now = 0;
    const log = [];
    try {
      await vm.runInNewContext("(async()=>{" + conc + "\n})()", {
        process: { argv: ["node", "conc.mjs", "4b", "trial.json"] },
        fs: { writeFileSync: (_, s) => { output = JSON.parse(s); } },
        console: { log: (...x) => log.push(x.join(" ")) },
        performance: { now: () => (now += 1000) }, pct,
        smi: () => ({ usedMiB: 42 }), lorem: () => "example", sleep: async () => {},
        startServer: async ({ parallel }) => { starts++; return { ok: parallel <= last, stop: async () => { stops++; } }; },
        chat: async () => { if (warmFail) throw new Error("warm-up timed out"); return { status, chunks, ms: 100, ttftMs: 30, usage: { completion_tokens: 6 }, text: "one two three four five six" }; },
      });
    } catch (e) { log.push(String(e.message || e)); }
    return { output, log, stops, starts };
  }
  for (const n of [2, 6]) {
    const { output } = await run(n);
    assert.equal(output[0].ok, 8);
    assert.equal(output[0].genTokPerS, 48);
  }
  const failed = await run(0, 503);
  assert.equal(failed.output[0].ok, 0);
  assert.equal(failed.output[0].latP50, null);
  assert.equal(failed.output[0].ttftP95, null);
  const partial = await run(6, 200, 4);
  assert.equal(partial.output.filter((r) => r.loaded === false).length, 1);
  const none = await run(6, 200, 0);
  assert.equal(none.output.filter((r) => r.loaded === false).length, 4);
  const warm = await run(6, 200, 8, true);
  assert.equal(warm.starts, 1);
  assert.equal(warm.stops, 1);
});

test("BUG-074/075/076: gpu soak thirds, CSV width, and duration validation", async () => {
  const soak = read("scripts/gpu/soak.mjs").replace(/^import .*$/gm, "");
  const pct = vm.runInNewContext(read("scripts/gpu/lib.mjs").match(/^export const pct = .*$/m)[0].slice(7) + "\npct");
  async function run(minutes) {
    let summary, delay, starts = 0, exited = false;
    const csv = [];
    const ctx = {
      process: { argv: ["node", "soak", "4b", minutes], exit: (c) => { exited = c; throw new Error("exit " + c); } },
      performance, console: { log() {}, error() {} },
      startServer: async () => { starts++; return { ok: true, stop: async () => {} }; },
      fs: { createWriteStream: () => ({ write: (x) => csv.push(String(x).trim()), end() {} }), writeFileSync: (_, x) => { summary = JSON.parse(x); } },
      setInterval: (f) => { f(); return 1; }, clearInterval() {},
      smi() { throw new Error("sensor offline"); }, sleep: async (ms) => { delay = ms; },
      chat: () => new Promise((r) => setImmediate(() => r({ status: 200, chunks: 5, ms: 500 }))),
      lorem: () => "", pct,
    };
    try { await vm.runInNewContext("(async()=>{\n" + soak + "\n})()", ctx); } catch (e) { if (!String(e.message).startsWith("exit")) throw e; }
    return { summary, delay, starts, csv, exited };
  }
  const ok = await run("1");
  assert.equal(ok.summary.ok >= 1, true);
  assert.equal(ok.summary.perStreamTokPerS_first3rd, null);
  assert.equal(ok.summary.last3rd, null);
  assert.equal(ok.csv[0].split(",").length, 9);
  assert.equal(ok.csv[1].split(",").length, 9);
  const bad = await run("oops");
  assert.equal(bad.starts, 0);
  assert.equal(bad.exited, 1);
});

test("BUG-077/082/083: vram.mjs stops after sensor errors; timed-out loads keep loadMs and wait for exit", async () => {
  const vram = read("scripts/gpu/vram.mjs").replace(/^import .*$/gm, "");
  let polls = 0, stops = 0;
  await assert.rejects(() => vm.runInNewContext("(async()=>{" + vram + "\n})()", {
    process: { argv: [], env: {} }, console: { log() {} },
    smi() { if (++polls === 2) throw new Error("sensor offline"); return { usedMiB: 20 }; },
    startServer: async () => ({ ok: true, stop: async () => { stops++; } }),
    chat: async () => ({ status: 200 }), lorem: () => "", sleep: async () => {}, fs: { writeFileSync() {} }, M: {},
  }), /sensor offline/);
  assert.equal(stops, 1);

  let ms = 0, live = 0, overlap = 0, rows;
  const lib = read("scripts/gpu/lib.mjs");
  const body = lib.slice(lib.indexOf("export async function startServer"), lib.indexOf("export function stopProc"));
  const stopBody = lib.slice(lib.indexOf("export function stopProc"), lib.indexOf("/** Split complete SSE"));
  const startServer = vm.runInNewContext(body.replace("export ", "") + "\n" + stopBody.replace("export ", "") + "\nstartServer", {
    LLAMA: "", KEY: "", MODELS: "", M: {}, process: { env: {} },
    Date: { now: () => ms }, sleep: async (n) => { ms += n; await new Promise(setImmediate); }, AbortSignal: { timeout: () => null }, setTimeout, clearTimeout,
    fetch: async () => ({ ok: false }),
    PRIV: { launchLlamaServer() {
      if (live > 0) overlap++;
      live++;
      let exit;
      const child = { exitCode: null, signalCode: null, on: (ev, f) => { if (ev === "exit") exit = f; }, once: (ev, f) => { if (ev === "exit") child._exit = f; }, kill: () => { if (child.exitCode != null) return; setImmediate(() => { live = Math.max(0, live - 1); child.exitCode = 1; exit?.(1); child._exit?.(1); }); } };
      return { child, args: [] };
    } },
  });
  await vm.runInNewContext("(async()=>{" + vram + "\n})()", {
    process: { argv: [], env: {} }, console: { log() {} },
    startServer, smi: () => ({ usedMiB: 100 + live * 500 }),
    chat: async () => ({ status: 200 }), lorem: () => "", sleep: async () => {},
    fs: { writeFileSync: (_, s) => { rows = JSON.parse(s); } }, M: {},
  });
  assert.equal(rows[0].loadMs != null, true);
  assert.equal(rows[0].exited, "timeout");
  assert.equal(overlap, 0);
  assert.ok(rows[0].vramAfterStopMiB < 500, "old model VRAM must be gone after timeout: " + rows[0].vramAfterStopMiB);
});

test("BUG-078/079: soak.mjs labels cloud-only fallback as remote and quotes direction", () => {
  const soak = read("scripts/soak/soak.mjs");
  const line = (s) => soak.split("\n").find((x) => x.trim().startsWith(s));
  const E = { DIR: "PC", LOCAL_LABEL: "local", REMOTE_LABEL: "remote", REMOTE_MODELS: "cloud-only", LOCAL_MODELS: "" };
  const lane = soak.slice(soak.indexOf("  const useRemote = remote"), soak.indexOf("  const w = Math.random()", soak.indexOf("function scenario(")));
  const select = [line("const REMOTE ="), line("const LOCAL ="), line("const pick ="), lane, "({model, remote: useRemote, direction: `${E.DIR}→${useRemote ? E.REMOTE_LABEL : E.LOCAL_LABEL}`})"].join("\n");
  const fallback = vm.runInNewContext(select, { E, remote: false, Math });
  assert.equal(fallback.model, "cloud-only");
  assert.equal(fallback.remote, true);
  assert.equal(fallback.direction, "PC→remote");
  assert.match(soak, /q\(direction\)/);
  const q = (s) => `"${String(s ?? "").replace(/"/g, "'").replace(/[\r\n]+/g, " ").slice(0, 200)}"`;
  const header = soak.match(/const HEAD = "([^"]+)"/)[1];
  assert.equal(header.split(",").length, 18);
  assert.equal(["ts", 1, "short", "PC→NY, US", "m"].join(",").split(",").length, 6, "unquoted comma label would shift columns");
  assert.equal(q("PC→NY, US"), '"PC→NY, US"');
  assert.match(soak, /q\(direction\)/);
});

test("BUG-051/064/065/066: judge-bench gen resume, default out dir, label mismatch, and negative limit", async () => {
  const dir = tmp();
  const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { completion_tokens: 1 } })); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + srv.address().port;
  const gen = path.join(ROOT, "node/scripts/judge-bench/gen.mjs");
  try {
    const out = path.join(dir, "pair.jsonl");
    fs.writeFileSync(out, '{"id":"qa-000","label":"A","text":"first"}'); // no trailing newline
    let r = await runNode([gen, "--url", url, "--label", "A", "--limit", "2", "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    const rows = fs.readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((x) => x.id), ["qa-000", "qa-001"]);

    const mixed = path.join(dir, "mixed.jsonl");
    fs.writeFileSync(mixed, '{"id":"qa-000","label":"A","text":"first"}\n');
    r = await runNode([gen, "--url", url, "--label", "B", "--limit", "2", "--out", mixed]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /label mismatch/);

    r = await runNode([gen, "--url", url, "--label", "sample", "--limit", "-1", "--out", path.join(dir, "neg.jsonl")]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /invalid --limit/);

    const genSrc = read("node/scripts/judge-bench/gen.mjs");
    assert.match(genSrc, /path\.join\(HERE, "out", label \+ "\.jsonl"\)/);
    const { load } = await import("../scripts/judge-bench/score.mjs");
    assert.equal(path.dirname(fileURLToPath(new URL("../scripts/judge-bench/score.mjs", import.meta.url))), path.join(ROOT, "node/scripts/judge-bench"));
    assert.ok(load("q15_cuda"));
  } finally {
    srv.close();
  }
});

test("BUG-052: score.mjs reports insufficient data instead of Infinity%", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "node/scripts/judge-bench/score.mjs"), "--min-n", "9999"], { encoding: "utf8", cwd: path.join(ROOT, "node/scripts/judge-bench") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /insufficient data/);
  assert.doesNotMatch(r.stdout, /Infinity%/);
});

test("BUG-067: run-one.sh defaults the optional count and does not shift past missing args", () => {
  const script = read("node/scripts/judge-bench/run-one.sh");
  assert.match(script, /LIMIT=\$\{4:-200\}/);
  const r = spawnSync("bash", ["-n", path.join(ROOT, "node/scripts/judge-bench/run-one.sh")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const dry = spawnSync("bash", ["-c", 'set -- /usr/bin/false model.gguf sample; BIN=$1; MODEL=$2; LABEL=$3; LIMIT=${4:-200}; if [ "$#" -ge 4 ]; then shift 4; else shift 3; fi; echo "$LIMIT $#"'], { encoding: "utf8" });
  assert.equal(dry.stdout.trim(), "200 0");
});

test("BUG-092/093: bench.sh quotes OUTDIR and exits non-zero when a matrix cell fails", () => {
  const home = tmp();
  const exe = path.join(home, "cod-gpu/llama.cpp/build-cuda/bin/llama-bench");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, `#!/bin/sh
echo called >> "$HOME/calls"
if [ "$FAIL" = 1 ] && [ "$(wc -l < "$HOME/calls")" -eq 1 ]; then
  echo 'first cell failed' >&2
  exit 42
fi
echo '{"done":true}'
`);
  fs.chmodSync(exe, 0o700);
  const script = path.join(ROOT, "scripts/gpu/bench.sh");
  const run = (dest, fail) => {
    fs.writeFileSync(path.join(home, "calls"), "");
    return spawnSync("bash", [script, dest], { cwd: home, encoding: "utf8", env: { ...process.env, HOME: home, PATH: "/usr/bin:/bin", FAIL: fail ? "1" : "0" } });
  };
  const control = run("control", false);
  assert.equal(control.status, 0, control.stderr);
  assert.equal(fs.readdirSync(path.join(home, "control")).filter((f) => f.endsWith(".json") && fs.statSync(path.join(home, "control", f)).size).length, 8);
  const spaced = run("day one", false);
  assert.equal(spaced.status, 0, spaced.stderr);
  assert.equal(fs.existsSync(path.join(home, "day")), false);
  assert.equal(fs.readdirSync(path.join(home, "day one")).filter((f) => f.endsWith(".json")).length, 8);
  const partial = run("partial", true);
  assert.notEqual(partial.status, 0);
  assert.equal(fs.readFileSync(path.join(home, "partial/gpu-qwen2.5-1.5b-q4km.err"), "utf8").trim(), "first cell failed");
});

test("BUG-094/095/096/097: scale-measure UTF-8 throughput, t=0 discovery, firstAt 0, missing stats", async () => {
  const m = read("node/scripts/launch/scale-measure.mjs");
  const part = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)));
  const payload = { name: "测".repeat(1024) };
  const bytes = {};
  vm.runInNewContext('bytes[t] = (bytes[t] || 0) + Buffer.byteLength(JSON.stringify(m));', { bytes, t: "topic", m: payload, Buffer });
  assert.equal(bytes.topic, Buffer.byteLength(JSON.stringify(payload)));
  assert.match(m, /Buffer\.byteLength\(JSON\.stringify\(m\)\)/);

  let t = 0;
  const clock = { Date: { now: () => t }, sleep: async (ms) => { t += ms; } };
  const out = {};
  const buyer = { offers: new Map([["A", {}], ["B", {}]]), pendingBids: new Map() };
  await vm.runInNewContext("(async()=>{\n" + part(m, "const tStart", "const td =") + "\n})()", { ...clock, t0: 0, N: 2, buyer, out });
  assert.equal(out.discovery.offers100pctMs, 0);

  const rec = vm.runInNewContext(part(m, "const rec", "const provStats") + "\nrec", { ...clock, buyer });
  const pb = { accepts: [] }; buyer.pendingBids.set("x", pb);
  pb.accepts.push("A"); t += 35; pb.accepts.push("B");
  assert.equal(rec.get("x").firstAt, 0);

  const statsSrc = part(m, "const provStats", "const s0");
  let reads = 0;
  const ctx = {
    DIR: ".", path: { join: () => "" }, sleep: async () => {},
    fs: { readdirSync: () => ["scale-prov-0.stats.json"], readFileSync: () => (++reads === 1 ? '{"accepted":7}' : "") },
  };
  const first = await vm.runInNewContext("(async()=>{" + statsSrc + " return await readProvStats(); })()", ctx);
  assert.equal(first._ok, true);
  assert.equal(first.accepted, 7);
  const second = await vm.runInNewContext("(async()=>{" + statsSrc + " return await readProvStats(); })()", ctx);
  assert.equal(second._ok, false);
});

test("BUG-098/099/100/101: load.mjs waits for expected peers, rejects bad path/levels, records every buyer", async () => {
  const l = read("node/scripts/launch/load.mjs");
  const n = read("node/scripts/launch/node.mjs");
  const part = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)));
  const line = (s, a) => s.split("\n").find((x) => x.trim().startsWith(a));
  let t = 0;
  const providers = () => [{ peerId: "A", relay: false }, { peerId: "B", relay: true }];
  const funcs = vm.runInNewContext(part(l, "async function ready", "const summarize") + "\n({ready,runOne})", {
    Date: { now: () => t }, sleep: async (ms) => { t += ms; }, providers, ARGS: { llm_chat: () => ({}) },
  });
  t = 0;
  await funcs.ready([{ buyer: { offers: new Map([["A", {}], ["unrelated", {}]]) } }]);
  assert.ok(t >= 60000, "must keep waiting for provider B, t=" + t);

  await assert.rejects(() => funcs.runOne({ buyer: { runJob: async () => ({}) } }, "llm_chat", "realy", 0), /unknown path selector/);

  const parseLevels = vm.runInNewContext(part(l, "const parseLevels", "const nBuyers") + "\nparseLevels");
  assert.throws(() => parseLevels("1.5"), /invalid --levels/);
  assert.equal(JSON.stringify(parseLevels("1,2,4")), JSON.stringify([1, 2, 4]));

  const metricsRow = vm.runInNewContext(part(n, "export function metricsRow", "function startMetrics").replace("export ", "") + "\nmetricsRow", {
    process: { pid: 2, cpuUsage: () => ({ user: 0, system: 0 }), memoryUsage: () => ({ rss: 0, heapUsed: 0 }) },
    fs: { readdirSync: () => [] },
  });
  let saved = "";
  vm.runInNewContext(line(l, "const mt ="), {
    metricsRow, DIR: ".", path: { join: () => "" }, setInterval: (f) => f(),
    buyers: [0, 3].map((k) => ({ p2p: { node: { getConnections: () => Array(k).fill({ streams: [{}] }) } } })),
    fs: { appendFileSync: (_, s) => { saved += s; } },
  });
  const rows = saved.trim().split("\n");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].split(",")[8], "0");
  assert.equal(rows[1].split(",")[8], "3");
});
