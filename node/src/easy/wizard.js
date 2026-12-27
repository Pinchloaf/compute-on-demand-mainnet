// Setup wizard: a local web page (127.0.0.1 only) the installer opens in the browser.
// Hardening: random port, a per-run token required on every API call (X-COD-Token header), Host must be the
// loopback address we bound (DNS rebinding), cross-site Origins refused, JSON only, small bodies, no CORS headers.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as SU from "./setup.js";
import * as SC from "./seller-control.js";
import { layout, settings, saveSettings } from "./paths.js";
import * as UPD from "./updates.js";

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui", "wizard.html");
const MAX_BODY = 32 * 1024;

/** Windows: Startup-folder shortcuts for the hidden seller + tray (installer/windows/autostart.ps1). Elsewhere: not supported. */
export function defaultAutostart(L, enable) {
  if (process.platform !== "win32") return Promise.resolve({ supported: false, note: "Start at login is set up by the Windows installer only." });
  const ps1 = path.join(L.appRoot, "installer", "windows", "autostart.ps1");
  return new Promise((resolve, reject) =>
    execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, enable ? "-Enable" : "-Disable", "-AppDir", L.appRoot, "-DataDir", L.data], { windowsHide: true, timeout: 60000 }, (e, out, errOut) => (e ? reject(new Error((errOut || e.message).trim())) : resolve({ supported: true, enabled: enable, output: String(out).trim() })))
  );
}

export function createWizard({ env = process.env, deps = {} } = {}) {
  const L = deps.layout || layout(env);
  const token = deps.token || crypto.randomBytes(24).toString("hex");
  const autostart = deps.autostart || defaultAutostart;
  let port = 0, lastHit = Date.now(), onDone = () => {};
  const routes = {
    "GET /api/state": () => SU.state(L),
    "POST /api/lmstudio/detect": (b) => SU.detectLmStudio(L, { url: b.url, apiKey: b.apiKey, probeFn: deps.probeFn }),
    "POST /api/lmstudio/save": (b) => SU.saveLmStudio(L, { url: b.url, apiKey: b.apiKey, probeFn: deps.probeFn }),
    "POST /api/mode": (b) => SU.saveMode(L, { buy: !!b.buy, sell: !!b.sell }),
    "POST /api/payout": (b) => ({ payoutAddress: SU.savePayout(L, { address: b.address, confirmTipWallet: !!b.confirmTipWallet }) }),
    "POST /api/consent": (b) => SU.consentAndCreate(L, b),
    "GET /api/balances": () => SU.balances(L, { rpcBalance: deps.rpcBalance }),
    "POST /api/connect": async (b) => {
      const mcp = SU.connectLmStudio(L, { file: deps.mcpFile, nodePath: deps.nodePath });
      let auto = null;
      if ((settings(L).mode || {}).sell && b.autostart !== false) {
        auto = await autostart(L, true).catch((e) => ({ supported: true, enabled: false, error: e.message }));
        if (auto && auto.enabled) saveSettings(L, { autostart: true });
      }
      return { mcp, autostart: auto };
    },
    "POST /api/seller/start": () => SC.start(L, deps.spawnFn ? { spawnFn: deps.spawnFn } : {}),
    "GET /api/seller/status": () => SC.status(L),
    "GET /api/gaming": () => SC.gamingStatus(L),
    "POST /api/gaming": (b) => SC.setGaming(L, b || {}),
    "POST /api/owner/payout": (b) => SU.ownerSetPayout(L, { address: b.address, passphrase: b.passphrase }),
    "POST /api/owner/caps": (b) => SU.ownerSetBuyerCaps(L, b),
    "GET /api/defaults": () => SU.setupDefaults(L, { probeFn: deps.probeFn, ports: deps.ports }),
    "POST /api/confirm": (b) => SU.confirmSetup(L, b, { probeFn: deps.probeFn, ports: deps.ports, mcpFile: deps.mcpFile, nodePath: deps.nodePath, spawnFn: deps.spawnFn, faucetFn: deps.faucetFn, fund: deps.fund, autostart: (l, on) => autostart(l, on) }),
    "POST /api/owner/passphrase": (b) => SU.installOwnerPassphrase(L, b.passphrase, b.passphrase2),
    "GET /api/cluster": () => SU.getClusterSetup(L),
    "POST /api/cluster": (b) => SU.saveClusterSetup(L, b),
    "GET /api/updates": () => UPD.updateStatus(L),
    "POST /api/updates/decide": (b) => SU.decideUpdate(L, { version: b.version, decision: b.decision, passphrase: b.passphrase }),
    "POST /api/finish": () => {
      const r = SU.finish(L);
      setTimeout(() => onDone(), 500).unref?.();
      return { done: true, completedAt: r.completedAt };
    },
  };

  const server = http.createServer(async (req, res) => {
    const send = (code, body, type = "application/json; charset=utf-8") => {
      res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", ...(type.startsWith("text/html") ? { "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'" } : {}) });
      res.end(typeof body === "string" ? body : JSON.stringify(body, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
    };
    try {
      const host = String(req.headers.host || "");
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(421, { error: "wrong host" });
      const origin = req.headers.origin;
      const sameOrigin = origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
      if (origin && !sameOrigin) return send(403, { error: "cross-site request refused" });
      // Mutations must come from this page itself: a POST without an Origin header is not a browser fetch from it.
      if (req.method === "POST" && !sameOrigin) return send(403, { error: "cross-site request refused (missing origin)" });
      const url = new URL(req.url, `http://${host}`);
      lastHit = Date.now();
      // Secrets and the payout address are never taken from the URL.
      for (const k of url.searchParams.keys()) if (/payout|withdraw|address|pass/i.test(k) && k !== "t") return send(400, { error: "not accepted in the URL" }, "application/json; charset=utf-8");
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        if (url.searchParams.get("t") !== token) return send(403, "<p>Open the setup from the Start menu (Compute on Demand Setup).</p>", "text/html; charset=utf-8");
        return send(200, fs.readFileSync(UI, "utf8"), "text/html; charset=utf-8");
      }
      const key = `${req.method} ${url.pathname}`;
      const fn = routes[key];
      if (!fn) return send(404, { error: "not found" });
      const t = String(req.headers["x-cod-token"] || "");
      if (t.length !== token.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(token))) return send(403, { error: "bad token" });
      let body = {};
      if (req.method === "POST") {
        if (!String(req.headers["content-type"] || "").startsWith("application/json")) return send(415, { error: "JSON only" });
        let raw = "";
        for await (const c of req) {
          raw += c;
          if (raw.length > MAX_BODY) return send(413, { error: "too large" });
        }
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          return send(400, { error: "bad JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(400, { error: "JSON object expected" });
      }
      return send(200, await fn(body));
    } catch (e) {
      return send(400, { error: e.message, code: e.code || null });
    }
  });

  return {
    L,
    token,
    server,
    get port() { return port; },
    get url() { return `http://127.0.0.1:${port}/?t=${token}`; },
    listen(p = 0) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(p, "127.0.0.1", () => {
          port = server.address().port;
          resolve(this.url);
        });
      });
    },
    /** resolves when the user clicks Finish, or after idleMs without any request */
    untilDone(idleMs = 60 * 60e3) {
      return new Promise((resolve) => {
        onDone = resolve;
        const t = setInterval(() => { if (Date.now() - lastHit > idleMs) (clearInterval(t), resolve("idle")); }, 30000);
        t.unref?.();
      });
    },
    close() {
      return new Promise((r) => server.close(() => r()));
    },
  };
}

export function openBrowser(url) {
  // Resolves true if the opener started, false if it could not (e.g. no xdg-open). Never logs the URL.
  return new Promise((resolve) => {
    try {
      const child =
        process.platform === "win32" ? spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true })
        : process.platform === "darwin" ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      let done = false;
      const fin = (v) => { if (!done) { done = true; resolve(v); } };
      child.on("error", () => fin(false));
      child.on("spawn", () => setTimeout(() => fin(true), 300).unref?.());
      child.unref();
      setTimeout(() => fin(true), 1500).unref?.();
    } catch {
      resolve(false);
    }
  });
}
