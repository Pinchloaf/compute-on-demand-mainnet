// Wave 3 Issue #9 regressions: wizard load/finish/completion, image catalog grouping, want.model length,
// soak rowlog short writes, CLI usage, README contract-test count, dashboard singular labels.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { modelCatalog, pickModel, normalizeWant } from "../src/models.js";
import { cleanOffer } from "../src/offer-shape.js";
import { StarterNode } from "../src/starter.js";
import { appendRow, writeAtomic } from "../../scripts/soak/rowlog.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-wave3-"));
const delay = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function wizardPage({ fetchImpl, search = "?t=tok" } = {}) {
  const html = read("node/src/easy/ui/wizard.html");
  const script = html.split("<script>")[1].split("</script>")[0];
  const elements = {};
  const element = (id) => elements[id] ??= {
    id, style: {}, value: "", disabled: false, checked: false, innerHTML: "", textContent: "", className: "",
    addEventListener(evt, cb) { this[evt] = cb; },
  };
  const document = {
    title: "",
    getElementById: element,
    querySelector: (sel) => (sel === "main" ? element("main") : element(sel)),
  };
  const ctx = {
    URLSearchParams, URL, JSON, Promise, Error, String, Number, Boolean, Object, Array, Math,
    location: { search },
    sessionStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = String(v); } },
    history: { replaceState() {} },
    document,
    setInterval() {},
    fetch: fetchImpl,
  };
  vm.runInNewContext(script, ctx);
  return { ctx, element, html };
}

const defaults = {
  configured: true, payoutSet: true, payoutAddress: "SAVED",
  buyerCaps: { dailySpendCapUsd: 2, maxJobUsd: 0.05, allowanceCapUsd: 1 },
  mode: { buy: true, sell: false },
  lmStudio: { detected: true, url: "http://127.0.0.1:1234", ok: true, models: ["model"] },
  sellerLimits: {},
};

async function waitFor(pred, label) {
  for (let i = 0; i < 50; i++) {
    if (pred()) return;
    await delay(10);
  }
  throw new Error("timeout waiting for " + label);
}

test("wizard keeps controls disabled until defaults load, and Retry recovers a failed first GET", async () => {
  let release, hold = new Promise((r) => (release = r)), mode = "wait", posts = 0;
  const fetchImpl = async (url) => {
    const pathName = String(url);
    if (pathName === "/api/defaults") {
      if (mode === "error") return { ok: false, status: 503, json: async () => ({ error: "Try again" }) };
      if (mode === "wait") await hold;
      return { ok: true, json: async () => defaults };
    }
    if (pathName === "/api/state") return { ok: true, json: async () => ({}) };
    if (pathName === "/api/confirm") { posts++; return { ok: true, json: async () => ({}) }; }
    throw new Error("unexpected " + pathName);
  };
  const page = wizardPage({ fetchImpl });
  await delay(20);
  assert.equal(page.element("confirm").disabled, true);
  assert.equal(page.element("lmsUrl").disabled, true);
  page.element("lmsUrl").value = "http://127.0.0.1:5000";
  page.element("lmsUrl").input();
  release();
  await waitFor(() => page.element("summary").innerHTML.includes("LM Studio"), "defaults");
  assert.equal(page.element("lmsUrl").value, "http://127.0.0.1:1234");
  assert.equal(page.element("confirm").disabled, false);

  mode = "error";
  const failed = wizardPage({ fetchImpl });
  await waitFor(() => failed.element("msg").textContent === "Try again", "load error");
  assert.equal(failed.element("detecting").textContent, "Could not load setup defaults.");
  assert.equal(failed.element("retry").style.display, "");
  assert.equal(failed.element("confirm").disabled, true);
  await failed.element("confirm").onclick();
  assert.equal(posts, 0);
  assert.equal(failed.element("msg").textContent.includes("payoutSet"), false);
  mode = "ok";
  await failed.element("retry").onclick();
  await waitFor(() => failed.element("summary").innerHTML.includes("LM Studio"), "retry");
  assert.equal(failed.element("confirm").disabled, false);
});

test("wizard associates Per day and sibling labels with their inputs", () => {
  const html = read("node/src/easy/ui/wizard.html");
  for (const id of ["capDay", "capJob", "capAllow", "lmsUrl", "lmsKey", "pass", "pass2", "existPass", "payout"]) {
    assert.match(html, new RegExp(`for="${id}"`));
  }
});

test("clearing an edited daily cap previews the buyerCaps fallback that Confirm submits", async () => {
  const fetchImpl = async (url) => {
    if (url === "/api/defaults") return { ok: true, json: async () => defaults };
    if (url === "/api/state") return { ok: true, json: async () => ({}) };
    throw new Error("unexpected " + url);
  };
  const page = wizardPage({ fetchImpl });
  await waitFor(() => page.element("capDay").value === 2 || page.element("capDay").value === "2", "caps filled");
  page.element("capDay").value = "";
  page.element("capDay").input();
  assert.match(page.element("summary").innerHTML, /up to \$1 per day/);
  assert.doesNotMatch(page.element("summary").innerHTML, /up to \$2 per day/);
});

test("Finish 503 is shown outside collapsed Owner settings, and Change setup clears it", async () => {
  let selling = false;
  const fetchImpl = async (url, opts = {}) => {
    if (url === "/api/defaults") return { ok: true, json: async () => (selling ? { ...defaults, mode: { buy: false, sell: true }, autostartSupported: true } : defaults) };
    if (url === "/api/state") return { ok: true, json: async () => (selling ? { network: { mainnet: true, softLaunchCaps: {} } } : {}) };
    if (url === "/api/confirm") {
      const body = JSON.parse(opts.body);
      const result = { mode: { buy: body.buy, sell: body.sell }, wallets: selling ? { seller: "TEST", buyer: null } : { buyer: "TEST" }, payoutAddress: "SAVED", buyerCaps: defaults.buyerCaps, mcp: { file: "mcp.json" }, ownerPassphraseSet: true };
      return { ok: true, json: async () => result };
    }
    if (url === "/api/finish") return { ok: false, status: 503, json: async () => ({ error: "Try later" }) };
    throw new Error("unexpected " + url);
  };
  const page = wizardPage({ fetchImpl });
  await waitFor(() => page.element("confirm").disabled === false, "ready");
  await page.element("confirm").onclick();
  await waitFor(() => page.element("doneBox").style.display === "", "done");
  await page.element("finish").onclick();
  assert.equal(page.element("finishMsg").textContent, "Try later");
  assert.match(page.element("finishMsg").className, /err/);
  assert.equal(page.element("oMsg").textContent, "");
  await page.element("again").onclick();
  await waitFor(() => page.element("confirm").disabled === false, "reload");
  await page.element("confirm").onclick();
  await waitFor(() => page.element("doneBox").style.display === "", "done again");
  assert.equal(page.element("finishMsg").textContent, "");
  assert.equal(page.element("oMsg").textContent, "");
});

test("failed autostart or seller start is not reported as All set, and sell-only funding omits the buyer wallet", async () => {
  const fetchImpl = async (url, opts = {}) => {
    if (url === "/api/defaults") return { ok: true, json: async () => ({ ...defaults, mode: { buy: false, sell: true }, autostartSupported: true }) };
    if (url === "/api/state") return { ok: true, json: async () => ({ network: { mainnet: true, softLaunchCaps: {} } }) };
    if (url === "/api/confirm") {
      return { ok: true, json: async () => ({ mode: { buy: false, sell: true }, wallets: { seller: "TEST", buyer: null }, payoutAddress: "SAVED", mcp: { file: "mcp.json" }, ownerPassphraseSet: true, autostart: { error: "StartAtLogin failed" }, seller: { error: "StartSeller failed" } }) };
    }
    throw new Error("unexpected " + url);
  };
  const page = wizardPage({ fetchImpl });
  await waitFor(() => page.element("confirm").disabled === false, "ready");
  await page.element("confirm").onclick();
  await waitFor(() => page.element("doneTitle").textContent !== "All set" || page.element("doneWarn").textContent, "partial");
  assert.equal(page.element("doneTitle").textContent, "Setup saved, but selling did not start");
  assert.match(page.element("doneWarn").textContent, /StartAtLogin failed/);
  assert.match(page.element("doneWarn").textContent, /StartSeller failed/);
  assert.equal(page.element("fundNote").textContent.includes("your buyer wallet"), false);
  assert.match(page.element("fundNote").textContent, /seller wallet/);
});

test("image Models online groups by LoRA set and counts each peer once", async () => {
  const node = { services: {}, getPeers: () => ["A", "B", "C"], getConnections: () => [] };
  const d = new StarterNode({ p2p: { node, gossipLog: [], addrs: () => [] } });
  d.ratings = [];
  const ts = Date.now();
  const image = (id, loras) => ({ image: [{ id: "summer.safetensors", family: "sd1.5", maxResolution: 768, loras }] });
  d.offers.set("A", { peerId: "A", ts, capabilities: ["/cod/image"], models: image("A", ["ink"]) });
  d.offers.set("B", { peerId: "B", ts, capabilities: ["/cod/image"], models: image("B", ["chalk"]) });
  let rows = (await d.state()).modelsOnline.filter((m) => m.kind === "image");
  assert.equal(rows.length, 2, JSON.stringify(rows));
  const ink = rows.find((r) => (r.loras || []).includes("ink"));
  const chalk = rows.find((r) => (r.loras || []).includes("chalk"));
  assert.equal(ink.providers, 1);
  assert.equal(chalk.providers, 1);

  d.offers.clear();
  d.offers.set("C", { peerId: "C", ts, capabilities: ["/cod/image"], models: { image: [
    { id: "summer.safetensors", family: "sd1.5", maxResolution: 768, loras: ["ink"] },
    { id: "summer.safetensors", family: "sd1.5", maxResolution: 768, loras: ["ink"] },
  ] } });
  rows = (await d.state()).modelsOnline.filter((m) => m.kind === "image");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].providers, 1);
});

test("normalizeWant keeps 201- and 300-character model ids used by offers", () => {
  const name = "summer.safetensors";
  for (const n of [200, 201, 300]) {
    const model = name.padStart(n, "s");
    const models = modelCatalog({ comfyui: { ok: true, features: ["txt2img"], models: [model], loras: [] } });
    const offer = cleanOffer({ peerId: "D", wallet: "local", ts: 1, kind: "offer", models });
    assert.equal(offer.models.image[0].id.length, n);
    assert.equal(normalizeWant({ model }).model.length, n);
    assert.equal(pickModel(offer.models, "generate_image", { model })?.id, model);
    assert.equal(pickModel(offer.models, "generate_image", {}, { model })?.id, model);
  }
  assert.equal(normalizeWant({ model: "x".repeat(301) }).model.length, 300);
});

test("rowlog writeFully loops on short writes and writeAtomic keeps the last good file", () => {
  const d = tmp();
  const j = path.join(d, "status.json"), c = path.join(d, "rows.csv");
  const prev = '{"ok":true}';
  const next = JSON.stringify({ done: true, samples: 30, minutes: 10 });
  fs.writeFileSync(j, prev);
  const orig = fs.writeSync;
  try {
    fs.writeSync = (fd, buf, offset, length) => orig.call(fs, fd, buf, offset, Math.min(length ?? buf.length, 7));
    writeAtomic(j, next);
    appendRow(c, "2026-12-28T12:00:00Z,2,done,completed");
    assert.equal(fs.readFileSync(j, "utf8"), next);
    assert.equal(fs.readFileSync(c, "utf8"), "2026-12-28T12:00:00Z,2,done,completed\n");

    fs.writeSync = () => 0;
    assert.throws(() => writeAtomic(j, JSON.stringify({ replaced: true })), /short write|0 bytes/);
    assert.equal(fs.readFileSync(j, "utf8"), next);
    assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    fs.writeSync = orig;
  }
});

test("CLI usage lists enable, README records 149 contract tests, dashboard uses singular labels", () => {
  const cli = spawnSync(process.execPath, [path.join(ROOT, "node/src/easy/cli.js")], { encoding: "utf8" });
  assert.match(cli.stdout, /\benable\b/);
  assert.match(read("README.md"), /149 contract tests/);
  assert.doesNotMatch(read("README.md"), /18 contract tests/);
  const app = read("node/src/dashboard/app.js");
  const bytes = vm.runInNewContext(app.split("\n").find((x) => x.startsWith("const bytes")) + "\nbytes");
  const nLabel = vm.runInNewContext(app.split("\n").find((x) => x.startsWith("const nLabel")) + "\nnLabel");
  const net = app.split("\n").find((x) => x.includes('dl("net"'));
  for (const n of [1, 2]) {
    const s = { relay: { enabled: true, reservations: n, activeCircuits: n, circuitsTotal: n, relayedBytes: 0, relayBps: 0 }, bandwidth: { totalIn: 0, totalOut: 0, inBps: 0, outBps: 0 }, dht: { routingTableSize: n }, gossip: { byTopic: {} } };
    let rows;
    vm.runInNewContext(net, { s, bytes, nLabel, dl: (_, pairs) => { rows = pairs; } });
    const relay = rows.find((p) => p[0] === "relay")[1];
    const dht = rows.find((p) => p[0] === "DHT routing table")[1];
    if (n === 1) {
      assert.match(relay, /1 reservation · 1 active circuit/);
      assert.equal(dht, "1 peer");
    } else {
      assert.match(relay, /2 reservations · 2 active circuits/);
      assert.equal(dht, "2 peers");
    }
  }
});
