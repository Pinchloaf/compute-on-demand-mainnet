#!/usr/bin/env node
"use strict";
// Compute on Demand hub: agent HTTP API, MCP endpoint (/mcp), worker long-poll API,
// admin API. Binds to 127.0.0.1 by default; put it behind HTTPS before exposing it.
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const LoadEnv = require("./lib/load-env.cjs");
const { Hub } = require("./lib/market.cjs");
const Mcp = require("./lib/mcp.cjs");
const B = require("./lib/billing.cjs");
const RelayHealth = require("./lib/relay-health.cjs");

// Sec-2 #6: a body over the limit is refused from its Content-Length before anything is read, or as soon as the stream
// passes the limit; the rest is drained without buffering (and the socket closed after a short grace period).
function tooLarge(req) {
  req.removeAllListeners("data");
  req.resume();
  const t = setTimeout(() => req.destroy(), 3000);
  t.unref?.();
  return Object.assign(new Error("Request too large"), { status: 413 });
}
function readJson(req, limit = 12_000_000) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) return reject(tooLarge(req));
    let bytes = 0;
    let over = false;
    const parts = [];
    req.on("data", (b) => {
      if (over) return;
      bytes += b.length;
      if (bytes > limit) {
        over = true;
        parts.length = 0;
        reject(tooLarge(req));
      } else parts.push(b);
    });
    req.on("end", () => {
      if (over) return;
      try {
        const s = Buffer.concat(parts).toString("utf8");
        resolve(s ? JSON.parse(s) : {});
      } catch {
        reject(Object.assign(new Error("JSON body required"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}
function safeEq(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

// Audit t346 #7: .env.example shipped COD_ADMIN_TOKEN=change-me-..., so a hub started from an unedited copy had an admin
// password everyone can read. An empty token is fine: it turns the admin API off.
const PLACEHOLDER_MSG = 'Refusing to start: COD_ADMIN_TOKEN is still a placeholder. Set a long random value (for example: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"), or leave it empty to turn the admin API off.';
function isPlaceholderToken(t) {
  const s = String(t || "").trim().toLowerCase();
  return !!s && (/^(change|replace)[-_ ]?(me|this|it)/.test(s) || /^(your|example|placeholder|todo)([-_ ]|$)/.test(s) || /^<.*>$/.test(s) || ["admin", "password", "secret", "token", "test"].includes(s));
}
function createServer({ hub, env = process.env } = {}) {
  const adminToken = LoadEnv.read("COD_ADMIN_TOKEN", env).trim();
  if (isPlaceholderToken(adminToken)) throw Object.assign(new Error(PLACEHOLDER_MSG), { code: "placeholder_admin_token" });
  const trustProxy = LoadEnv.read("COD_TRUST_PROXY", env) === "true";
  // Sec-2 #5: behind N trusted proxies the client address is the Nth entry from the RIGHT of X-Forwarded-For (each proxy
  // appends the address it saw); everything left of that is whatever the client sent. Fewer entries than hops = the request
  // did not come through the proxies, so the socket address is used.
  const proxyHops = Math.max(1, Math.min(10, Number(LoadEnv.read("COD_TRUSTED_PROXY_HOPS", env)) || 1));
  // Sec-2 #6: unauthenticated requests (no valid API key, no x402 payment header) get a small body limit and per-IP rate limits
  const ANON_BODY = Number(LoadEnv.read("COD_ANON_BODY_BYTES", env)) || 3 * 1048576;
  const RATES = { quote: Number(LoadEnv.read("COD_RATE_QUOTE_PER_MIN", env)) || 60, job: Number(LoadEnv.read("COD_RATE_ANON_JOBS_PER_MIN", env)) || 60, mcp: Number(LoadEnv.read("COD_RATE_ANON_MCP_PER_MIN", env)) || 120 };
  const windows = new Map();
  const limited = (kind, ip, n = 1) => {
    const k = kind + "|" + ip;
    const t = Date.now();
    let w = windows.get(k);
    if (!w || t - w.start >= 60000) w = { start: t, n: 0 };
    w.n += n;
    windows.set(k, w);
    if (windows.size > 50000) for (const [kk, ww] of windows) if (t - ww.start >= 60000) windows.delete(kk);
    return w.n > RATES[kind];
  };
  const clientIp = (req) => {
    const sock = (req.socket.remoteAddress || "").replace("::ffff:", "");
    if (!trustProxy) return sock;
    const list = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
    return list.length >= proxyHops ? list[list.length - proxyHops].replace("::ffff:", "") : sock;
  };
  // The whole handler runs inside try/catch (and the returned promise is caught), so a malformed request
  // target such as "//[" answers 400 instead of throwing out of the async callback (unhandled rejection).
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Internal error" }));
      } catch {}
      console.error("[hub] request error:", e && e.message);
    });
  });
  server.on("clientError", (e, socket) => {
    try { socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n"); } catch {}
  });
  return server;
  async function handle(req, res) {
    const ip = clientIp(req);
    // Audit t346 #5: only a valid API key skips the per-IP rate limits. An x402 payment header is not verified yet at this point
    // (anyone can send one), so it only raises the body limit, which a paid image job needs.
    const keyed = () => { try { return !!hub.requireKey(req.headers); } catch { return false; } };
    const paying = () => !!(req.headers["payment-signature"] || req.headers["x-payment"]);
    const tooMany = (kind) => send(429, { error: "Too many requests from this address; slow down" }, { "retry-after": "60" });
    const send = (status, body, headers = {}) => {
      if (res.headersSent) return;
      if (status === 413) headers = { ...headers, connection: "close" };
      const expose = Object.keys(headers).join(", ");
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...(expose ? { "access-control-expose-headers": expose } : {}), ...headers });
      res.end(body == null ? "" : JSON.stringify(body));
    };
    const fail = (e) => send(e.status || 500, { error: e.status ? e.message : "Internal error" });
    let url;
    try {
      url = new URL(req.url, "http://hub");
      if (url.host !== "hub") throw new Error("absolute target");
    } catch {
      return send(400, { error: "Bad request target" });
    }
    const p = url.pathname;
    let m;
    try {
      if (p === "/health") return send(200, { ok: true, service: "compute-on-demand-hub", online: hub.onlineProviders().length });
      // Relay & Network Health Map (local dashboard): reads the snapshot the local node writes; GET only, no secrets
      if (p === "/api/v1/relay-health" && (req.method === "GET" || req.method === "HEAD")) return send(200, RelayHealth.readRelayHealth(env));
      if (p === "/relay-health" && (req.method === "GET" || req.method === "HEAD")) {
        if (res.headersSent) return;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'" });
        return res.end(req.method === "HEAD" ? "" : RelayHealth.PAGE);
      }
      if (p === "/mcp") {
        const anon = !keyed();
        if (anon && req.method === "POST" && limited("mcp", ip)) return tooMany("mcp");
        return Mcp.handleHttp(hub, req, res, { readJson, send, ip, bodyLimit: anon && !paying() ? ANON_BODY : 12_000_000, limited: anon ? (n) => limited("mcp", ip, n) : null });
      }
      if (p === "/.well-known/x402" && req.method === "GET") {
        return send(200, {
          x402Version: 2,
          resources: Object.keys(hub.pricing.tools).filter((t) => t !== "list_tools").map((t) => `/api/v1/jobs/${t}`),
          network: B.networkOf(hub.pricing, env),
          description: hub.pricing.resourceDescription,
        });
      }
      if (p === "/api/v1/tools" && req.method === "GET") return send(200, hub.catalog());
      if ((m = p.match(/^\/api\/v1\/quote\/([a-z_]+)$/)) && req.method === "POST") {
        if (limited("quote", ip)) return tooMany("quote");
        return send(200, hub.quoteFor(m[1], await readJson(req, ANON_BODY)));
      }
      if (p === "/api/v1/accounts" && req.method === "POST") {
        const b = await readJson(req, 10000);
        // Setup-code fix: never return the owner setup code to a plain create-account caller (an agent could claim owner).
        const { ownerSetupCode, ...acct } = hub.createAccount({ label: b.label, ip, ownerSetupHash: b.owner_setup_hash });
        return send(201, acct);
      }
      if (p === "/api/v1/account" && req.method === "GET") return send(200, hub.balance(hub.requireKey(req.headers)));
      if (p === "/api/v1/account/caps" && req.method === "POST") return send(200, hub.setCaps(hub.requireKey(req.headers), await readJson(req, 10000)));
      // Sec-2 #2/#3: owner setup (one-time owner setup code, or the current owner passphrase) and the payout wallet (owner passphrase)
      if (p === "/api/v1/account/owner" && req.method === "POST") return send(200, hub.claimOwner(hub.requireKey(req.headers), await readJson(req, 10000)));
      if (p === "/api/v1/account/payout" && req.method === "POST") return send(200, hub.setPayoutWallet(hub.requireKey(req.headers), await readJson(req, 10000)));
      if (p === "/api/v1/account/withdraw" && req.method === "POST") return send(200, hub.requestWithdrawal(hub.requireKey(req.headers), await readJson(req, 10000)));
      if ((m = p.match(/^\/api\/v1\/jobs\/([a-z_]+)$/)) && req.method === "POST") {
        const anon = !keyed();
        if (anon && limited("job", ip)) return tooMany("job");
        const body = await readJson(req, anon && !paying() ? ANON_BODY : 12_000_000);
        const { paymentPayload, wait_seconds, ...args } = body;
        const out = await hub.submit({ tool: m[1], args, headers: req.headers, ip, url: p, body: { paymentPayload }, waitSeconds: url.searchParams.get("wait") ?? wait_seconds });
        return send(out.status, out.body, out.headers || {});
      }
      // Agent hosting (renter side)
      if (p === "/api/v1/hosting/offers" && req.method === "POST") return send(200, hub.hosting.offers(await readJson(req, 20000)));
      if (p === "/api/v1/hosting/sessions" && req.method === "POST") return send(201, await hub.hosting.start(hub.requireKey(req.headers), await readJson(req, 20000)));
      if ((m = p.match(/^\/api\/v1\/hosting\/sessions\/(hs_[a-f0-9]+)$/)) && req.method === "GET") return send(200, hub.hosting.status(hub.requireKey(req.headers), m[1]));
      if ((m = p.match(/^\/api\/v1\/hosting\/sessions\/(hs_[a-f0-9]+)\/exec$/)) && req.method === "POST") return send(200, await hub.hosting.exec(hub.requireKey(req.headers), m[1], await readJson(req, 1_100_000)));
      if ((m = p.match(/^\/api\/v1\/hosting\/sessions\/(hs_[a-f0-9]+)\/stop$/)) && req.method === "POST") return send(200, await hub.hosting.stop(hub.requireKey(req.headers), m[1]));
      if (p === "/api/v1/account/topup" && req.method === "POST") {
        const out = await hub.topup(hub.requireKey(req.headers), await readJson(req, 10000), req.headers, p);
        return send(out.status, out.body, out.headers || {});
      }
      if ((m = p.match(/^\/api\/v1\/jobs\/((?:job)_[a-f0-9]+)$/)) && req.method === "GET") return send(200, hub.jobForCaller(m[1], req.headers, ip));

      // Provider registration / control (account key)
      if (p === "/api/provider/v1/register" && req.method === "POST") return send(201, hub.registerProvider(hub.requireKey(req.headers), await readJson(req, 100000)));
      if ((m = p.match(/^\/api\/provider\/v1\/(prv_[a-f0-9]+)\/(pause|resume)$/)) && req.method === "POST")
        return send(200, hub.setProviderPaused(hub.requireKey(req.headers), m[1], m[2] === "pause"));

      if ((m = p.match(/^\/api\/provider\/v1\/(prv_[a-f0-9]+)\/consent$/)) && req.method === "POST")
        return send(200, hub.updateConsent(hub.requireKey(req.headers), m[1], await readJson(req, 100000)));

      if ((m = p.match(/^\/api\/provider\/v1\/(prv_[a-f0-9]+)\/hosting$/)) && req.method === "POST")
        return send(200, hub.hosting.setHosting(hub.requireKey(req.headers), m[1], await readJson(req, 20000)));
      if ((m = p.match(/^\/api\/provider\/v1\/(prv_[a-f0-9]+)\/autonomy$/)) && req.method === "POST")
        return send(200, hub.hosting.setAutonomy(hub.requireKey(req.headers), m[1], await readJson(req, 20000)));

      // Worker API (provider token). Outbound long-poll only: workers never accept connections.
      if (p.startsWith("/api/worker/v1/")) {
        const prov = hub.providerByToken(B.bearer(req.headers));
        if (!prov) return send(401, { error: "Unknown provider token" });
        if (p === "/api/worker/v1/poll" && req.method === "POST") {
          const b = await readJson(req, 200000);
          return send(200, await hub.poll(prov, b.status || {}, Number(b.wait ?? 20)));
        }
        if ((m = p.match(/^\/api\/worker\/v1\/jobs\/((?:job|cny)_[a-f0-9]+)\/result$/)) && req.method === "POST")
          return send(200, hub.complete(prov, m[1], await readJson(req, hub.pricing.limits.maxResultBytes + 100000)));
        if ((m = p.match(/^\/api\/worker\/v1\/sessions\/(hs_[a-f0-9]+)\/state$/)) && req.method === "POST") return send(200, hub.hosting.sessionState(prov, m[1], await readJson(req, 200000)));
        if ((m = p.match(/^\/api\/worker\/v1\/commands\/(hc_[a-f0-9]+)\/result$/)) && req.method === "POST") return send(200, hub.hosting.commandResult(prov, m[1], await readJson(req, 1_000_000)));
        if (p === "/api/worker/v1/me" && req.method === "GET") return send(200, hub.providerStatus(prov.id));
        return send(404, { error: "Not found" });
      }

      // Admin API
      if (p.startsWith("/api/admin/v1/")) {
        if (!adminToken) return send(503, { error: "Admin API disabled: set COD_ADMIN_TOKEN" });
        const t = req.headers["x-cod-admin"] || B.bearer(req.headers);
        if (!safeEq(t, adminToken)) return send(401, { error: "Admin token required" });
        if (p === "/api/admin/v1/stats") return send(200, hub.stats());
        if (p === "/api/admin/v1/providers") return send(200, hub.db.prepare("SELECT id FROM providers").all().map((r) => hub.providerStatus(r.id)));
        if (p === "/api/admin/v1/grant" && req.method === "POST") {
          const b = await readJson(req, 10000);
          if (!hub.ledger.getKey(b.accountId)) return send(404, { error: "Unknown account" });
          return send(200, hub.ledger.grant(b.accountId, Number(b.usd), { detail: "admin grant" }));
        }
        if ((m = p.match(/^\/api\/admin\/v1\/accounts\/([\w-]+)\/owner-setup-code$/)) && req.method === "POST") {
          // Sec-2 #2: recovery for an account whose setup code was lost or went to an agent (MCP create_account): the operator
          // issues a new one-time code to the verified PC owner. Only works while the account has no owner yet.
          const k = hub.ledger.getKey(m[1]);
          if (!k) return send(404, { error: "Unknown account" });
          if (k.owner_secret) return send(409, { error: "This account already has an owner" });
          return send(200, { accountId: m[1], ownerSetupCode: hub.ledger.newOwnerSetupCode(m[1]) });
        }
        if (p === "/api/admin/v1/payouts/batch" && req.method === "POST") return send(200, hub.buildPayoutBatch());
        if ((m = p.match(/^\/api\/admin\/v1\/payouts\/([\w-]+)\/approve$/)) && req.method === "POST") return send(200, hub.approveBatch(m[1], (await readJson(req, 10000)).approvedBy));
        if ((m = p.match(/^\/api\/admin\/v1\/payouts\/([\w-]+)\/paid$/)) && req.method === "POST") return send(200, hub.markBatchPaid(m[1], (await readJson(req, 10000)).txHashes));
        if ((m = p.match(/^\/api\/admin\/v1\/providers\/(prv_[a-f0-9]+)\/revoke$/)) && req.method === "POST") {
          hub.db.prepare("UPDATE providers SET revoked=? WHERE id=?").run(Date.now(), m[1]);
          return send(200, { ok: true });
        }
      }
      return send(404, { error: "Not found" });
    } catch (e) {
      return fail(e);
    }
  }
}

/** Last-resort guards for the hub process: log instead of exiting on a stray rejection/exception. */
function installProcessGuards(log = console.error) {
  process.on("unhandledRejection", (e) => log("[hub] unhandled rejection (kept running):", e && e.message ? e.message : e));
  process.on("uncaughtException", (e) => log("[hub] uncaught exception (kept running):", e && e.message ? e.message : e));
}

if (require.main === module) {
  installProcessGuards();
  LoadEnv.loadEnv(path.join(__dirname, "..", ".env"));
  const dir = process.env.COD_DATA_DIR || path.join(__dirname, "..", ".cod-state");
  if (isPlaceholderToken(LoadEnv.read("COD_ADMIN_TOKEN"))) {
    console.error(PLACEHOLDER_MSG);
    process.exit(1);
  }
  const hub = new Hub({ dir, env: process.env });
  const host = process.env.COD_HOST || "127.0.0.1";
  const port = Number(process.env.COD_PORT || 8790);
  const net = B.networkOf(hub.pricing, process.env);
  if (B.isMainnet(net) && !B.mainnetAllowed(process.env)) {
    console.error("Refusing to start: COD_X402_NETWORK is Base mainnet but COD_X402_ALLOW_MAINNET is not true.");
    process.exit(1);
  }
  createServer({ hub, env: process.env }).listen(port, host, () => {
    console.log(`[hub] listening on http://${host}:${port}  (MCP: /mcp, x402 network ${net}, facilitator ${hub.facilitator.kind}, tip ${hub.pricing.tipPercent}% -> ${hub.pricing.tipAddress})`);
  });
}

module.exports = { createServer, isPlaceholderToken, readJson, installProcessGuards };
