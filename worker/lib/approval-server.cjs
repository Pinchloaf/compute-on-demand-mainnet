"use strict";
// D3 (t252u, plan L-02/L-01/A-01/A-03): owner approvals happen on a LOCAL web page, never in the model chat.
//
// An MCP tool that needs the owner (stake, enable_hosting, withdraw, payout address, key export, raising caps, a spend
// after injected peer text, a large spend) does not take a passphrase. It registers a pending approval here and returns
// "approval pending, open <url>". The owner opens the URL in a browser on THIS PC, reads exactly what will happen, types
// the owner passphrase there and clicks Approve. The page then runs the action with that passphrase, so the existing
// passphrase verifier (worker/lib/owner-secret.cjs: lockout, backoff, HMAC-tagged record) still decides. The passphrase
// never passes through the model, the MCP transport, LM Studio's chat history or any log.
//
// Hardening: bound to 127.0.0.1 only; the Host header must be 127.0.0.1:<port> or localhost:<port> (DNS rebinding);
// POSTs need the per-request form token and, when the browser sends one, a same-origin Origin (no cross-site form
// posts from a web page; RT1-15: a POST without Origin is refused and an approval always needs the owner
// passphrase, never a bare click); the request id is 128 random bits; strict CSP, no scripts, no caching, 4 KB bodies; each
// approval expires (10 min default) and runs at most once.
// AUDIT-2 A2-09: the Origin check stops browsers, not local scripts (they can fetch the form and forge Origin). So a Deny
// is NOT final: it is reported to the agent, but the owner can still approve with the passphrase until the request
// expires, and a Deny never touches the passphrase verifier. Wrong passphrases typed on these pages are throttled here
// (PAGE_TRIES per PAGE_WINDOW_MS, below owner-secret's 5-try lockout), so a script hammering the page can never trigger
// the owner-wide lockout that would also block the CLI / setup app.
const http = require("node:http");
const crypto = require("node:crypto");

const MAX_BODY = 4096;
const PAGE_TRIES = 3; // wrong passphrases accepted through approval pages per window (owner-secret locks at 5)
const PAGE_WINDOW_MS = 15 * 60e3;
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rid = () => crypto.randomBytes(16).toString("hex");
const sameToken = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

class ApprovalServer {
  /**
   * @param o.port 0 = any free port (COD_APPROVAL_PORT overrides); o.log(msg); o.ttlMs default life of a request
   */
  constructor({ port = 0, log = () => {}, ttlMs = 10 * 60e3, now = () => Date.now() } = {}) {
    Object.assign(this, { port: Number(port) || 0, log, ttlMs, now });
    this.reqs = new Map();
    this.wrong = []; // timestamps of wrong passphrases typed on approval pages (A2-09 throttle)
    this.server = null;
    this._starting = null;
  }
  async start() {
    if (this.server) return this;
    if (!this._starting) {
      this._starting = new Promise((resolve, reject) => {
        const s = http.createServer((req, res) => this._handle(req, res).catch((e) => this._send(res, 500, page("Error", "<p>" + esc(e.message) + "</p>"))));
        s.on("error", reject);
        s.listen(this.port, "127.0.0.1", () => {
          this.server = s;
          this.port = s.address().port;
          s.unref?.();
          resolve(this);
        });
      });
    }
    return this._starting;
  }
  async stop() {
    if (this.server) await new Promise((r) => this.server.close(r));
    this.server = null;
    this._starting = null;
  }
  base() {
    return "http://127.0.0.1:" + this.port;
  }
  /**
   * Register an owner approval.
   * @param o.action short machine name (e.g. "set_payout_address")
   * @param o.title one line for the page
   * @param o.details [[label, value], ...] shown verbatim (escaped): what exactly will happen
   * @param o.passphrase "required" (owner-only actions), "if_set" (spends: needed when the wallet has an owner passphrase)
   * @param o.hasPassphrase () => bool (for "if_set")
   * @param o.exec async (passphrase|null, { grant }) => result. Throws code owner_approval_required for a wrong passphrase
   *        (the request stays pending), owner_locked (stays pending), anything else = failed.
   * @param o.grantOffer optional { label } offers a checkbox ("also allow ... for 30 min") passed to exec as grant=true
   */
  async request({ action, title, details = [], passphrase = "required", hasPassphrase = () => true, exec, grantOffer = null, ttlMs = this.ttlMs, meta = {}, createPassphrase = false, installPassphrase = null }) {
    await this.start();
    for (const [k, r] of this.reqs) if (r.status !== "pending" && this.now() - r.closedAt > 3600e3) this.reqs.delete(k); // bounded
    const id = rid();
    const r = { id, action, title, details, passphrase, hasPassphrase, exec, grantOffer, meta, createPassphrase: !!createPassphrase, installPassphrase, form: rid(), createdAt: this.now(), expiresAt: this.now() + ttlMs, status: "pending", result: undefined, error: null, waiters: [] };
    this.reqs.set(id, r);
    this.log("[approval] pending: " + action + " (" + id.slice(0, 8) + ")");
    return { id, url: this.base() + "/a/" + id, expiresAt: new Date(r.expiresAt).toISOString(), createPassphrase: r.createPassphrase };
  }
  get(id) {
    const r = this.reqs.get(String(id || ""));
    if (!r) return null;
    // A4-01: a request whose approval POST is in flight (passphrase check + action) never expires under it: it started
    // before expiry, so its outcome is final. If that POST ends without a decision (wrong passphrase) after expiry, the
    // POST handler closes it as expired.
    if (r.status === "pending" && !r.inFlight && this.now() > r.expiresAt) this._close(r, "expired");
    if (r.status === "denied" && r.exec && this.now() > r.expiresAt) r.exec = null; // a soft deny becomes final at expiry
    return r;
  }
  /** Public view for the agent: no exec, no form token. */
  view(id) {
    const r = this.get(id);
    if (!r) return { status: "unknown", approval_id: String(id || "") };
    return { approval_id: r.id, action: r.action, status: r.status, ...(r.createPassphrase ? { createPassphrase: true } : {}), ...(r.inFlight ? { inProgress: true } : {}), ...(r.status === "denied" && r.exec ? { note: "soft deny: the owner can still approve until it expires; poll again" } : {}), ...(r.status === "approved" ? { result: r.result } : {}), ...(r.error ? { error: r.error } : {}), ...(r.status === "pending" ? { ...(r.createPassphrase ? {} : { url: this.base() + "/a/" + r.id }), expiresAt: new Date(r.expiresAt).toISOString() } : {}) };
  }
  /** Wait up to ms for a decision. A4-01: a waiter is only released by a final transition (approved / denied / failed /
   *  expired) or by its own timeout; at expiry with an approval in flight it keeps waiting for that approval's outcome. */
  async wait(id, ms) {
    const r = this.get(id);
    if (!r || r.status !== "pending" || !(ms > 0)) return this.view(id);
    const until = this.now() + ms;
    while (r.status === "pending" && this.now() < until) {
      await new Promise((resolve) => {
        const left = until - this.now();
        const t = setTimeout(resolve, r.inFlight ? left : Math.min(left, Math.max(0, r.expiresAt - this.now()) + 50));
        t.unref?.();
        r.waiters.push(() => (clearTimeout(t), resolve()));
      });
      this.get(id); // applies expiry once nothing is in flight
    }
    return this.view(id);
  }
  _close(r, status) {
    r.status = status;
    r.closedAt = this.now();
    r.exec = null; // never runs twice
    for (const w of r.waiters.splice(0)) w();
  }
  _send(res, code, html) {
    res.writeHead(code, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    });
    res.end(html);
  }
  _hostOk(req) {
    const h = String(req.headers.host || "");
    return h === "127.0.0.1:" + this.port || h === "localhost:" + this.port;
  }
  _originOk(req) {
    const o = req.headers.origin;
    // RT1-15: a POST without an Origin header is not a browser form submit (an agent's HTTP tool): refused
    if (o === undefined) return false;
    return o === "http://127.0.0.1:" + this.port || o === "http://localhost:" + this.port;
  }
  async _body(req) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { status: 413 });
      chunks.push(c);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }
  async _handle(req, res) {
    if (!this._hostOk(req)) return this._send(res, 421, page("Wrong host", "<p>Open this page as http://127.0.0.1:" + this.port + " on this PC.</p>"));
    const m = /^\/a\/([a-f0-9]{32})$/.exec(String(req.url || "").split("?")[0]);
    const r = m ? this.get(m[1]) : null;
    if (!r) return this._send(res, 404, page("Not found", "<p>No such approval request (it may have expired or the server restarted). Ask the agent to try again.</p>"));
    if (req.method === "GET") return this._send(res, 200, this._render(r));
    if (req.method !== "POST") return this._send(res, 405, page("Not allowed", ""));
    if (!this._originOk(req)) return this._send(res, 403, page("Refused", "<p>Cross-site request refused.</p>"));
    let f;
    try {
      f = await this._body(req);
    } catch (e) {
      return this._send(res, e.status || 400, page("Refused", "<p>" + esc(e.message) + "</p>"));
    }
    if (!sameToken(f.get("form"), r.form)) return this._send(res, 403, page("Refused", "<p>This form is stale. Reload the page.</p>"));
    // A3-05: one POST at a time per request. A second POST while a passphrase check / the action runs never touches exec
    // and never changes the status: it gets "in progress" (409) and the request stays pending until the first one ends.
    if (r.inFlight) return this._send(res, 409, this._render(r, "Already being processed. Wait a moment and reload this page."));
    const reopenable = r.status === "denied" && r.exec; // A2-09: a deny can still be overridden by an approval with the passphrase
    if (r.status !== "pending" && !reopenable) return this._send(res, 409, this._render(r));
    if (f.get("decision") === "deny") {
      if (reopenable) return this._send(res, 200, this._render(r));
      r.error = "denied on the approval page";
      r.status = "denied";
      r.closedAt = this.now();
      for (const w of r.waiters.splice(0)) w(); // the agent learns of the deny; exec is kept until expiry
      this.log("[approval] denied: " + r.action);
      return this._send(res, 200, this._render(r));
    }
    if (f.get("decision") !== "approve") return this._send(res, 400, this._render(r, "Choose Approve or Deny."));
    // RT1-15: with no owner passphrase there is no proof a HUMAN clicked (the agent holds the URL and can fetch the
    // form): an approval is never a bare click. The owner sets a passphrase in the setup app first.
    if (r.passphrase === "if_set" && !r.hasPassphrase() && !r.createPassphrase) return this._send(res, 200, this._render(r, "Set an owner passphrase in the setup app first, then reload this page."));
    if (r.createPassphrase && !r.hasPassphrase()) {
      // Deferred owner passphrase: setup created no passphrase, so the owner creates one here (typed twice) and it is
      // stored before the action runs. Once a passphrase exists (created here or elsewhere) the normal check applies.
      const np = String(f.get("new_passphrase") || "");
      const np2 = String(f.get("new_passphrase2") || "");
      if (np.length < 8) return this._send(res, 200, this._render(r, "Choose an owner passphrase of at least 8 characters."));
      if (np !== np2) return this._send(res, 200, this._render(r, "The two passphrases do not match."));
      if (typeof r.installPassphrase !== "function") return this._send(res, 409, this._render(r, "Cannot create the passphrase here."));
      try {
        await r.installPassphrase(np);
      } catch (e) {
        return this._send(res, 200, this._render(r, String((e && e.message) || e)));
      }
      f.set("passphrase", np);
    } else if (r.createPassphrase) {
      r.createPassphrase = false;
    }
    const needPass = true;
    const pass = String(f.get("passphrase") || "");
    if (needPass && !pass) return this._send(res, 200, this._render(r, "Type the owner passphrase."));
    this.wrong = this.wrong.filter((t) => this.now() - t < PAGE_WINDOW_MS);
    if (this.wrong.length >= PAGE_TRIES) return this._send(res, 429, this._render(r, "Too many wrong passphrases on approval pages. Wait 15 minutes (the setup app and CLI are not locked)."));
    const exec = r.exec;
    if (typeof exec !== "function") return this._send(res, 409, this._render(r));
    // A4-01: an approval starts only before expiry. I8-2: the same for a soft-denied request the owner can still reopen.
    if ((r.status === "pending" || reopenable) && this.now() > r.expiresAt) { if (r.status === "pending") this._close(r, "expired"); else r.exec = null; return this._send(res, 409, this._render(r)); }
    r.inFlight = true; // A3-05: exec stays attached (never nulled mid-flight), so no concurrent POST can turn it into a failure
    try {
      const out = await exec(pass, { grant: r.grantOffer ? f.get("grant") === "1" : false });
      r.result = out;
      r.inFlight = false;
      this._close(r, "approved"); // runs at most once: _close nulls exec
      this.log("[approval] approved: " + r.action);
      return this._send(res, 200, this._render(r));
    } catch (e) {
      r.inFlight = false;
      if (e && (e.code === "owner_approval_required" || e.code === "owner_locked")) {
        // wrong passphrase / locked: the request stays pending (the verifier counted the try)
        if (e.code === "owner_approval_required") this.wrong.push(this.now());
        if (this.now() > r.expiresAt) { this._close(r, "expired"); return this._send(res, 200, this._render(r)); } // A4-01: expired while checking
        for (const w of r.waiters.splice(0)) w(); // still pending: waiters re-arm their expiry timer (they return only on a final state)
        return this._send(res, 200, this._render(r, e.code === "owner_locked" ? e.message : "Wrong passphrase. (Five wrong tries lock owner actions.)"));
      }
      r.error = String((e && e.message) || e).slice(0, 500);
      this._close(r, "failed");
      this.log("[approval] failed: " + r.action + ": " + r.error);
      return this._send(res, 200, this._render(r));
    }
  }
  _render(r, msg = "") {
    const rows = r.details.map(([k, v]) => "<tr><th>" + esc(k) + "</th><td><code>" + esc(typeof v === "string" ? v : JSON.stringify(v)) + "</code></td></tr>").join("");
    const left = Math.max(0, Math.round((r.expiresAt - this.now()) / 60e3));
    let body = "<h1>" + esc(r.title) + "</h1><table>" + rows + "</table>";
    if (r.status === "pending" || (r.status === "denied" && r.exec)) {
      const needPass = r.passphrase === "required" || (r.passphrase === "if_set" && r.hasPassphrase());
      body += (r.status === "denied" ? '<p class="msg">Denied. You can still approve it with the passphrase until it expires.</p>' : "") + (msg ? '<p class="msg">' + esc(msg) + "</p>" : "") +
        '<form method="post" action="/a/' + r.id + '" autocomplete="off"><input type="hidden" name="form" value="' + r.form + '">' +
        (r.createPassphrase && !r.hasPassphrase()
          ? '<p>No owner passphrase was set during setup. Create one now (8+ characters): it protects later owner changes. Never type it into a chat.</p><label>New owner passphrase <input type="password" name="new_passphrase" autocomplete="new-password" autofocus></label><label>Repeat passphrase <input type="password" name="new_passphrase2" autocomplete="new-password"></label>'
          : needPass ? '<label>Owner passphrase <input type="password" name="passphrase" autofocus></label>' : "<p>This wallet has no owner passphrase. Approvals need one (so that only you, not the agent, can approve): set it in the setup app, then reload this page.</p>") +
        (r.grantOffer ? '<label class="g"><input type="checkbox" name="grant" value="1"> ' + esc(r.grantOffer.label) + "</label>" : "") +
        '<p><button name="decision" value="approve">Approve</button> <button name="decision" value="deny">Deny</button></p></form>' +
        "<p class=small>Only approve what you asked the agent to do. Expires in " + left + " min. Never type this passphrase into the chat.</p>";
    } else if (r.status === "approved") body += "<p class=ok>Approved and done. Go back to the chat; the agent will see the result.</p>";
    else body += "<p class=msg>" + esc(r.status) + (r.error ? ": " + esc(r.error) : "") + "</p>";
    return page("Approve: " + r.title, body);
  }
}
function page(title, body) {
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + esc(title) +
    "</title><style>body{font:16px system-ui,sans-serif;max-width:720px;margin:2em auto;padding:0 1em}th{text-align:left;padding-right:1em;vertical-align:top}td code{word-break:break-all}.msg{color:#a40}.ok{color:#070}.small{font-size:13px;color:#555}label{display:block;margin:1em 0}button{font-size:16px;padding:.4em 1.2em}</style></head><body>" +
    body + "</body></html>";
}

let shared = null;
/** One approval server per process (all MCP tools share it). */
function approvalServer(env = process.env, opts = {}) {
  if (!shared) shared = new ApprovalServer({ port: Number(env.COD_APPROVAL_PORT) || 0, ...opts });
  return shared;
}
/** The text an MCP tool returns instead of acting. */
function pendingResult(reqInfo, { action, summary, why }) {
  return {
    status: "approval_pending",
    approval_id: reqInfo.id,
    url: reqInfo.url,
    action,
    message: "Approval pending, open " + reqInfo.url + " on this PC to approve or deny" + (summary ? ": " + summary : "") + ".",
    why,
    next: "Tell the owner to open that link in a browser on this PC. Do NOT ask for the passphrase in chat; it is typed only on that page. Then call approval_status with approval_id (it waits up to wait_sec).",
    expiresAt: reqInfo.expiresAt,
  };
}
module.exports = { ApprovalServer, approvalServer, pendingResult, esc };
