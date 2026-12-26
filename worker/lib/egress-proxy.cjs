"use strict";
// Per-session egress proxy. Sessions never get a direct route to the internet: with network
// "allowlist" or "internet" their only way out is this proxy (HTTP CONNECT for TLS, absolute-URI
// for plain HTTP). It enforces: allowed ports (80/443), allowlisted domains (allowlist mode),
// no private / loopback / link-local / CGNAT / multicast destinations (checked AFTER DNS
// resolution and the connection is pinned to the checked IP, so DNS rebinding cannot bypass it),
// a connections-per-minute rate limit and a per-session byte budget. It logs metadata only
// (host, port, bytes, allowed/denied), never payloads.
const http = require("node:http");
const net = require("node:net");
const dns = require("node:dns").promises;

function ipv4ToInt(ip) {
  return ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
}
const V4_BLOCK = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
].map(([b, m]) => [ipv4ToInt(b), m]);
/** Parse any IPv6 spelling (::, leading zeros, embedded dotted IPv4, upper case) to 16 bytes, or null. */
function ipv6Bytes(ip) {
  let x = String(ip).toLowerCase();
  if (x.includes("%")) return null; // zone ids (fe80::1%eth0) are link-local by definition
  const v4 = x.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    if (!net.isIPv4(v4[2])) return null;
    const n = ipv4ToInt(v4[2]);
    x = v4[1] + ((n >>> 16) & 0xffff).toString(16) + ":" + (n & 0xffff).toString(16);
  }
  const halves = x.split("::");
  if (halves.length > 2) return null;
  const part = (h) => (h === "" ? [] : h.split(":"));
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    out.push(v >> 8, v & 0xff);
  }
  return out.length === 16 ? out : null;
}
const v4From = (b, i) => `${b[i]}.${b[i + 1]}.${b[i + 2]}.${b[i + 3]}`;
/**
 * True for anything that is not a plain public unicast address. IPv6 is decoded to bytes first, so
 * no spelling (0:0:0:0:0:0:0:1, ::ffff:7f00:1, ::127.0.0.1, 6to4/NAT64/Teredo wrapping a LAN or
 * loopback IPv4, ...) can sneak past a string prefix check.
 */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return V4_BLOCK.some(([b, m]) => (n >>> (32 - m)) === (b >>> (32 - m)));
  }
  if (!net.isIPv6(String(ip).split("%")[0])) return true;
  const b = ipv6Bytes(ip);
  if (!b) return true;
  const zero = (from, to) => b.slice(from, to).every((v) => v === 0);
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateIp(v4From(b, 12)); // ::ffff:a.b.c.d (mapped)
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) return true; // ::ffff:0:a.b.c.d (SIIT)
  if (zero(0, 12)) return true; // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return true; // NAT64 64:ff9b::/96 and 64:ff9b:1::/48 (reach v4 through a gateway)
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIp(v4From(b, 2)); // 6to4 2002:a.b.c.d::/48
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // Teredo 2001::/32 (tunnels to an XOR-obfuscated IPv4; never needed by a sandbox)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 8)) return true; // discard-only 100::/64
  if ((b[0] & 0xfe) === 0xfc) return true; // unique local fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // link-local fe80::/10
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // site-local fec0::/10 (deprecated, still routed on some LANs)
  if (b[0] === 0xff) return true; // multicast
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] < 0x02) return true; // 2001::/23 IETF special purpose
  return (b[0] & 0xe0) !== 0x20; // only global unicast 2000::/3 is public
}
function domainAllowed(host, allowlist) {
  host = String(host).toLowerCase().replace(/\.$/, "");
  return allowlist.some((d) => {
    d = d.toLowerCase();
    return d.startsWith("*.") ? host.endsWith(d.slice(1)) && host.length > d.length - 1 : host === d;
  });
}

// Audit #8: every denied request used to print one log line, so a renter looping on denied requests grew the sidecar's
// container log (outside the rented disk quota) without bound. Denials are now logged individually only up to
// maxDeniedLogsPerMinute; the rest are counted and written as ONE aggregate line per minute. (Allowed connections are
// already capped by maxConnectionsPerMinute; the sidecar's Docker log is also size-capped by the runtime.)
function createEgressProxy({ policy = "none", allowlist = [], ports = [80, 443], maxConnectionsPerMinute = 60, maxMbPerSession = 2048, maxDeniedLogsPerMinute = 10, lookup = (h) => dns.lookup(h, { all: true }), log = () => {}, now = () => Date.now() } = {}) {
  const stats = { connections: 0, denied: 0, bytesOut: 0, bytesIn: 0, hosts: {}, recent: [] };
  const maxBytes = maxMbPerSession * 1024 * 1024;
  let win = 0;
  let inWin = 0;
  const den = { win: 0, logged: 0, suppressed: 0, reasons: {} };
  const flushDenials = (force = false) => {
    const w = Math.floor(now() / 60000);
    if (!den.suppressed || (!force && w === den.win)) return false;
    log({ deniedSuppressed: den.suppressed, reasons: den.reasons, minute: new Date(den.win * 60000).toISOString() });
    den.suppressed = 0;
    den.reasons = {};
    return true;
  };
  const note = (e) => {
    stats.recent.push({ ...e, at: new Date().toISOString() });
    if (stats.recent.length > 50) stats.recent.shift();
    if (e.allowed) return log(e);
    stats.denied += 1;
    const w = Math.floor(now() / 60000);
    if (w !== den.win) {
      flushDenials(true);
      [den.win, den.logged] = [w, 0];
    }
    if (den.logged < maxDeniedLogsPerMinute) {
      den.logged += 1;
      return log(e);
    }
    den.suppressed += 1;
    const k = String(e.reason || "denied").slice(0, 80);
    if (den.reasons[k] !== undefined || Object.keys(den.reasons).length < 20) den.reasons[k] = (den.reasons[k] || 0) + 1;
  };
  async function decide(host, port) {
    if (policy === "none") return { ok: false, reason: "network disabled for this session" };
    if (!ports.includes(Number(port))) return { ok: false, reason: `port ${port} not allowed` };
    if (policy === "allowlist" && !domainAllowed(host, allowlist)) return { ok: false, reason: "host not in allowlist" };
    const w = Math.floor(Date.now() / 60000);
    if (w !== win) [win, inWin] = [w, 0];
    if (++inWin > maxConnectionsPerMinute) return { ok: false, reason: "rate limit (connections per minute)" };
    if (stats.bytesIn + stats.bytesOut > maxBytes) return { ok: false, reason: "session egress budget used up" };
    let addrs;
    if (net.isIP(host)) addrs = [{ address: host }];
    else {
      try {
        addrs = await lookup(host);
      } catch {
        return { ok: false, reason: "DNS lookup failed" };
      }
    }
    const good = addrs.map((a) => a.address).filter((a) => !isPrivateIp(a));
    if (!good.length || good.length < addrs.length) return { ok: false, reason: "destination resolves to a private/LAN/loopback address" };
    return { ok: true, ip: good[0] };
  }
  const over = () => stats.bytesIn + stats.bytesOut > maxBytes;
  // the byte budget is enforced mid-connection too (one long-lived tunnel cannot stream past it)
  const count = (sock, dir, peer) =>
    sock.on("data", (b) => {
      stats[dir] += b.length;
      if (over()) sock.destroy(), peer && peer.destroy();
    });
  const server = http.createServer(async (req, res) => {
    let u;
    try {
      u = new URL(req.url);
    } catch {
      res.writeHead(400).end("absolute URL required");
      return;
    }
    if (u.protocol !== "http:") return res.writeHead(400).end("use CONNECT for https");
    const port = Number(u.port || 80);
    const d = await decide(u.hostname, port);
    note({ host: u.hostname, port, method: req.method, allowed: d.ok, reason: d.reason });
    if (!d.ok) return res.writeHead(403, { "content-type": "text/plain" }).end("egress denied: " + d.reason);
    stats.connections += 1;
    stats.hosts[u.hostname] = (stats.hosts[u.hostname] || 0) + 1;
    const up = http.request({ host: d.ip, port, method: req.method, path: u.pathname + u.search, headers: { ...req.headers, host: u.host }, setHost: false }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      count(r, "bytesIn", res.socket);
      r.pipe(res);
    });
    up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end("upstream error")));
    count(req, "bytesOut", up);
    req.pipe(up);
  });
  server.on("connect", async (req, sock, head) => {
    const m = String(req.url).match(/^\[?([^\]]+?)\]?:(\d+)$/);
    if (!m) return sock.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    const [, host, port] = m;
    const d = await decide(host, Number(port));
    note({ host, port: Number(port), method: "CONNECT", allowed: d.ok, reason: d.reason });
    if (!d.ok) return sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\negress denied: ${d.reason}`);
    stats.connections += 1;
    stats.hosts[host] = (stats.hosts[host] || 0) + 1;
    const up = net.connect(Number(port), d.ip, () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) up.write(head);
      count(sock, "bytesOut", up);
      count(up, "bytesIn", sock);
      sock.pipe(up).pipe(sock);
    });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  return {
    server,
    stats,
    decide,
    flushDenials,
    summary: () => ({ policy, connections: stats.connections, denied: stats.denied, mbOut: +(stats.bytesOut / 1048576).toFixed(3), mbIn: +(stats.bytesIn / 1048576).toFixed(3), topHosts: Object.entries(stats.hosts).sort((a, b) => b[1] - a[1]).slice(0, 10) }),
    listen: (port = 0, host = "127.0.0.1") => new Promise((r) => server.listen(port, host, () => r(server.address().port))),
    close: () => new Promise((r) => server.close(() => r())),
  };
}

// Run standalone as the sidecar inside a session's egress container:
//   node egress-proxy.cjs  (config from COD_EGRESS_JSON)
if (require.main === module) {
  const cfg = JSON.parse(process.env.COD_EGRESS_JSON || "{}");
  const p = createEgressProxy({ ...cfg, log: (e) => console.log(JSON.stringify(e)) });
  p.listen(Number(process.env.PORT || 3128), "0.0.0.0").then((port) => console.log(`egress proxy on ${port} policy=${cfg.policy}`));
  setInterval(() => (p.flushDenials(), console.log(JSON.stringify({ summary: p.summary() }))), 30000).unref();
}

module.exports = { createEgressProxy, isPrivateIp, domainAllowed };
