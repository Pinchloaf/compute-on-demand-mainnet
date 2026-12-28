import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StarterNode } from "../src/starter.js";
import { loadPricing } from "../src/shared.js";

const RH = createRequire(import.meta.url)("../../hub/lib/relay-health.cjs");
const DASH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "dashboard");
const A = "12D3KooWNo78qkLcuTMrtD3TzfG8ueMHtwuPaKKiXPEvy37fbEzN";
const B = "12D3KooWM2dGCJi6s7XqL1fkHi3hynprp92EpqYwQH7oC7auZ6XP";
const C = "12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEp";

function snapshot(self = A) {
  return {
    v: 1,
    generatedAt: new Date().toISOString(),
    owner: "private-owner-name",
    self: { peerId: self, autonat: "public", reachableAddrs: [], autoRelay: "active", relayActive: true, reservations: { active: 3, role: "server", cap: 32, reservedOn: [] }, caps: {}, connectedPeers: 4, email: "private@example.invalid" },
    relays: [{ peerId: B, addrs: ["/ip4/34.120.0.20/tcp/4001/p2p/" + B], sources: ["onchain"], connected: true, reservedHere: true, latencyMs: 42, lastSeen: Date.now(), health: "reachable" }],
    resilience: { level: "single-relay", message: "Single-relay warning", reachable: 1, discoveredReachable: 1, known: 1 },
  };
}

async function withDashboard(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-dash-rh-"));
  const home = path.join(dir, "node");
  fs.mkdirSync(home);
  const p2p = {
    peerId: A, opts: { home, bootstrap: ["/ip4/34.120.0.30/tcp/4001/p2p/" + C] },
    addrs: () => [], gossipLog: [], subscribe: () => {}, handle: async () => {}, provide: async () => {},
    node: { services: {}, getPeers: () => [], getConnections: () => [], dial: async () => { throw new Error("dashboard must not dial"); } },
  };
  const s = new StarterNode({ p2p, pricing: loadPricing() });
  // Port 0 only replaces the default port; the default bind host is kept.
  const base = await s.listen({ port: 0 });
  try { await fn({ s, base, dir, home, file: path.join(home, "relay-health.json"), p2p }); }
  finally {
    s.server.closeAllConnections();
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function rawGet(s, url, { method = "GET", host = "127.0.0.1:" + s.server.address().port } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.server.address().port, path: url, method, headers: { host } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("node dashboard shows Relay & Network Health with navigation, without the Hub", async () => {
  await withDashboard(async ({ base }) => {
    const home = await (await fetch(base + "/")).text();
    assert.match(home, /<nav[^>]*>[\s\S]*<a href="#relay-health">Relay &amp; Network Health<\/a>/);
    assert.match(home, /id="relay-health"/);
    assert.match(home, /id="rh-map"/);
    assert.match(home, /Open job requests/);
    const full = await fetch(base + "/relay-health");
    assert.equal(full.status, 200);
    assert.match(await full.text(), /<a href="\/">Back to dashboard<\/a>/);
    for (const p of ["/", "/relay-health", "/relay-health.js", "/style.css", "/api/v1/relay-health"]) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
      assert.equal(r.headers.get("x-frame-options"), "DENY");
      const body = await r.text();
      assert.doesNotMatch(body, /tips?\b/i, p);
      assert.doesNotMatch(body.replaceAll("http://www.w3.org/2000/svg", ""), /https?:\/\//, p);
    }
    for (const f of ["index.html", "relay-health.html"]) {
      const html = fs.readFileSync(path.join(DASH, f), "utf8");
      assert.doesNotMatch(html, /<script>|<style|\sstyle=/, "CSP-compatible " + f);
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      assert.equal(new Set(ids).size, ids.length, "unique ids in " + f);
    }
    assert.match(RH.PAGE, /id="nodeDash"/);
  });
});

test("node dashboard serves only its own sanitized snapshot and ignores request file paths", async () => {
  await withDashboard(async ({ base, dir, file }) => {
    fs.writeFileSync(file, JSON.stringify(snapshot()));
    const other = path.join(dir, "other.json");
    fs.writeFileSync(other, JSON.stringify(snapshot(C)));
    const before = fs.readFileSync(file, "utf8");
    const saved = process.env.COD_RELAY_HEALTH_FILE;
    process.env.COD_RELAY_HEALTH_FILE = other;
    let h, text;
    try {
      const r = await fetch(base + "/api/v1/relay-health?file=" + encodeURIComponent(other));
      text = await r.text();
      h = JSON.parse(text);
    } finally {
      if (saved === undefined) delete process.env.COD_RELAY_HEALTH_FILE; else process.env.COD_RELAY_HEALTH_FILE = saved;
    }
    assert.equal(h.available, true);
    assert.equal(h.self.peerId, A);
    assert.equal(h.self.reservations.active, 3);
    assert.equal(h.relays[0].peerId, B);
    assert.equal(h.relays[0].latencyMs, 42);
    assert.deepEqual(h, RH.readRelayHealth({ COD_RELAY_HEALTH_FILE: file }));
    assert.doesNotMatch(text, /private-owner-name|private@example/);
    assert.equal(fs.readFileSync(file, "utf8"), before, "reading does not change the snapshot");
  });
});

test("node dashboard falls back to its in-memory state without dialing peers", async () => {
  await withDashboard(async ({ base, dir, file }) => {
    const get = async () => (await fetch(base + "/api/v1/relay-health")).json();
    const check = (h) => {
      assert.equal(h.available, true);
      assert.equal(h.stale, false);
      assert.equal(h.self.peerId, A);
      assert.deepEqual(h.relays.map((r) => r.peerId), [C]);
    };
    check(await get());
    fs.writeFileSync(file, "{bad");
    check(await get());
    fs.writeFileSync(file, JSON.stringify(snapshot(B)));
    check(await get());
    const old = snapshot();
    old.generatedAt = new Date(Date.now() - 3600e3).toISOString();
    fs.writeFileSync(file, JSON.stringify(old));
    check(await get());
    fs.rmSync(file);
    if (process.platform !== "win32") {
      const other = path.join(dir, "other.json");
      fs.writeFileSync(other, JSON.stringify(snapshot()));
      fs.symlinkSync(other, file);
      check(await get());
    }
  });
});

test("node dashboard relay health is localhost-only and read-only", async () => {
  await withDashboard(async ({ s, file }) => {
    fs.writeFileSync(file, JSON.stringify(snapshot()));
    assert.equal(s.server.address().address, "127.0.0.1");
    const before = fs.readFileSync(file, "utf8");
    for (const p of ["/relay-health", "/relay-health.js", "/api/v1/relay-health"]) {
      assert.equal((await rawGet(s, p, { host: "evil.example:" + s.server.address().port })).status, 421);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal((await rawGet(s, p, { method })).status, 405);
    }
    assert.equal((await rawGet(s, "/relay-health.json")).status, 404);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("node dashboard renders the relay map and table as text", async () => {
  const els = {};
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.className = ""; this._text = ""; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    appendChild(c) { this.children.push(c); return c; }
  }
  const link = new El("a");
  const document = {
    getElementById: (id) => (els[id] ||= new El(id)),
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelectorAll: () => [link],
  };
  const h = RH.shape(snapshot());
  h.resilience.message = "<img src=x onerror=alert(1)>";
  const calls = [];
  const context = {
    document, URL, location: { href: "http://127.0.0.1:8787/" },
    fetch: async (u) => { calls.push(u); return { ok: true, json: async () => h }; },
    setInterval: () => 0,
  };
  const src = fs.readFileSync(path.join(DASH, "relay-health.js"), "utf8");
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  vm.runInNewContext(src, context);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["/api/v1/relay-health"]);
  assert.equal(els["rh-map"].children.filter((c) => c.tag === "circle").length, 2);
  assert.match(els["rh-self"].textContent, new RegExp(A));
  assert.match(els["rh-list"].textContent, /42 ms/);
  assert.equal(els["rh-msg"].textContent, "<img src=x onerror=alert(1)>");
  assert.equal(link.attrs.href, "http://127.0.0.1:8790/relay-health");
});
