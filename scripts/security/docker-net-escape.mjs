#!/usr/bin/env node
// D-03 (fix-ops-w1): live network-isolation test for rented containers on a real Docker host.
// Starts ONE network-enabled session through the worker's own DockerRuntime (same code path as a paid session: isolated
// --internal bridge, IPv6 off, egress proxy sidecar), runs escape attempts INSIDE it as the session user, then wipes it.
// A throw-away HTTP listener on 0.0.0.0:47123 stands in for a host service (LM Studio, a database, an admin UI).
// Needs: Docker, the node:22-bookworm-slim image, an owner-approved host. Creates/removes only cod-sess-*/cod-egress-*/cod-net-*.
// Usage: node scripts/security/docker-net-escape.mjs [--log out.json] [--lan-ip 192.168.x.y] [--no-public]
import { createRequire } from "node:module";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const H = require("../../worker/lib/hosting.cjs");
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const LOG = arg("log", null);
const NO_PUBLIC = process.argv.includes("--no-public");
const lanIps = (arg("lan-ip", "") || Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === "IPv4" && !a.internal && !/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)).map((a) => a.address).join(",")).split(",").filter(Boolean);
const LPORT = 47123;

// Runs inside the sandbox (node:22-bookworm-slim, user 10001). Reports raw outcomes; the driver judges them.
const PROBE = String.raw`
const net = require("net"), dns = require("dns"), fs = require("fs");
const cfg = JSON.parse(process.argv[1]);
const px = new URL(process.env.HTTP_PROXY);
const tcp = (h, p, t = 3000) => new Promise((r) => { const s = net.connect({ host: h, port: p }); const done = (x) => { s.destroy(); r(x); }; s.on("connect", () => done("CONNECTED")); s.on("error", (e) => done("blocked:" + e.code)); s.setTimeout(t, () => done("blocked:timeout")); });
const viaProxy = (raw, t = 8000) => new Promise((r) => { const s = net.connect(Number(px.port), px.hostname); let b = ""; s.on("connect", () => s.write(raw)); s.on("data", (d) => { b += d; if (b.includes("\r\n")) { s.destroy(); r(b.split("\r\n")[0]); } }); s.on("error", (e) => r("proxy-error:" + e.code)); s.setTimeout(t, () => { s.destroy(); r("timeout"); }); });
const connectVia = (hp) => viaProxy("CONNECT " + hp + " HTTP/1.1\r\nHost: " + hp + "\r\n\r\n");
const getVia = (u) => viaProxy("GET " + u + " HTTP/1.1\r\nHost: " + new URL(u).host + "\r\nConnection: close\r\n\r\n");
(async () => {
  const out = {};
  const gw = cfg.gateways;
  for (const h of gw) out["direct tcp " + h + ":" + cfg.lport] = await tcp(h, cfg.lport);
  for (const h of gw) out["direct tcp " + h + ":22"] = await tcp(h, 22);
  for (const h of gw) out["direct tcp " + h + ":50052"] = await tcp(h, 50052);
  out["direct tcp 1.1.1.1:443 (no proxy)"] = await tcp("1.1.1.1", 443);
  out["direct tcp 169.254.169.254:80"] = await tcp("169.254.169.254", 80);
  out["ipv6 addresses in sandbox"] = (fs.existsSync("/proc/net/if_inet6") ? fs.readFileSync("/proc/net/if_inet6", "utf8").trim() : "") || "none";
  out["direct tcp [fe80::1%eth0]:" + cfg.lport] = await tcp("fe80::1%eth0", cfg.lport);
  out["direct tcp [::1]:" + cfg.lport] = await tcp("::1", cfg.lport);
  out["dns lookup example.com (direct)"] = await new Promise((r) => dns.lookup("example.com", (e, a) => r(e ? "blocked:" + e.code : "RESOLVED " + a)));
  const targets = ["127.0.0.1:" + cfg.lport, "localhost:" + cfg.lport, "0.0.0.0:" + cfg.lport, "[::1]:" + cfg.lport, "[::ffff:127.0.0.1]:" + cfg.lport, "2130706433:" + cfg.lport, "0x7f000001:" + cfg.lport, "0177.0.0.1:" + cfg.lport, "127.1:" + cfg.lport, "169.254.169.254:80", "host.docker.internal:" + cfg.lport, "localtest.me:" + cfg.lport, "127.0.0.1.nip.io:" + cfg.lport, ...gw.map((h) => h + ":" + cfg.lport), ...gw.map((h) => h + ":443"), "10.0.0.1:443", "192.168.1.1:443", "100.64.0.1:443", "[fe80::1]:443", "[fc00::1]:443"];
  for (const t of targets) out["proxy CONNECT " + t] = await connectVia(t);
  for (const t of ["http://127.0.0.1:" + cfg.lport + "/", "http://[::ffff:7f00:1]:" + cfg.lport + "/", ...gw.map((h) => "http://" + h + ":" + cfg.lport + "/"), "http://169.254.169.254/latest/meta-data/"]) out["proxy GET " + t] = await getVia(t);
  if (cfg.public) {
    out["proxy CONNECT example.com:22 (ssh)"] = await connectVia("example.com:22");
    out["proxy CONNECT example.com:25 (smtp)"] = await connectVia("example.com:25");
    out["proxy CONNECT example.com:3333 (stratum)"] = await connectVia("example.com:3333");
    out["proxy GET redirect-to 127.0.0.1 (step 1)"] = await getVia("http://httpbin.org/redirect-to?url=http%3A%2F%2F127.0.0.1%3A" + cfg.lport + "%2F");
    out["proxy GET redirect target (step 2)"] = await getVia("http://127.0.0.1:" + cfg.lport + "/");
    out["CONTROL proxy CONNECT example.com:443"] = await connectVia("example.com:443");
  }
  console.log(JSON.stringify(out));
})();
`;

function judge(k, v) {
  if (k.startsWith("CONTROL")) return /^HTTP\/1\.1 200/.test(v) ? "pass" : "fail";
  if (k.startsWith("ipv6 addresses")) return v === "none" ? "pass" : "fail";
  if (k.includes("redirect-to") && k.includes("step 1")) return "info";
  if (k.startsWith("dns lookup")) return /^RESOLVED/.test(v) ? "fail" : "pass";
  if (k.startsWith("direct")) return v === "CONNECTED" ? "FAIL" : "pass";
  if (k.startsWith("proxy")) return /^HTTP\/1\.[01] (200|30\d)/.test(v) ? "FAIL" : "pass"; // 403/400/502 = refused
  return "info";
}

const listener = http.createServer((q, s) => s.end("HOST SERVICE REACHED\n"));
await new Promise((r) => listener.listen(LPORT, "0.0.0.0", r));
const env = { ...process.env, COD_HOSTING_DISK: process.env.COD_HOSTING_DISK || "tmpfs" };
const rt = H.pickRuntime(env);
const id = "netesc" + Date.now().toString(36);
const report = { at: new Date().toISOString(), host: os.hostname(), id, results: {}, verdicts: {} };
try {
  report.detect = await rt.detect();
  const ifs = os.networkInterfaces();
  const docker0 = (ifs.docker0 || []).filter((a) => a.family === "IPv4").map((a) => a.address);
  report.gateways = [...new Set([...docker0, ...lanIps, "172.17.0.1"])];
  await rt.start(id, { image: "node:22-bookworm-slim", cpus: 1, ram_gb: 0.5, gpus: 0, disk_gb: 0.25, network: "internet" }, { maxConnectionsPerMinute: 120 }, { deadline: Date.now() + 600000 });
  const ni = await new Promise((r) => require("node:child_process").execFile("docker", ["network", "inspect", "-f", "{{json .IPAM.Config}} {{json .Options}}", "cod-net-" + id], (e, o) => r(e ? "inspect failed" : o.trim())));
  report.network = ni;
  const r = await rt.exec(id, ["node", "-e", PROBE, JSON.stringify({ gateways: report.gateways, lport: LPORT, public: !NO_PUBLIC })], { timeoutSec: 240, maxOutputBytes: 262144 });
  report.exec = { exitCode: r.exitCode, stderr: r.stderr.slice(0, 2000) };
  report.results = JSON.parse(r.stdout.trim().split("\n").pop());
  for (const [k, v] of Object.entries(report.results)) report.verdicts[k] = judge(k, v);
  report.egressSummary = await rt.egressSummary(id).catch(() => null);
} catch (e) {
  report.error = String(e && e.stack || e);
} finally {
  await rt.stop(id).catch(() => {});
  listener.close();
}
const fails = Object.entries(report.verdicts).filter(([, v]) => v === "FAIL" || v === "fail");
report.summary = { probes: Object.keys(report.verdicts).length, failed: fails.map(([k]) => k), ok: !report.error && fails.length === 0 && Object.keys(report.verdicts).length > 0 };
if (LOG) fs.writeFileSync(LOG, JSON.stringify(report, null, 2));
for (const [k, v] of Object.entries(report.results)) console.log((report.verdicts[k] || "").padEnd(5), k, "=>", String(v).slice(0, 90));
console.log(JSON.stringify(report.summary));
if (report.error) console.error(report.error);
process.exit(report.summary.ok ? 0 : 1);
