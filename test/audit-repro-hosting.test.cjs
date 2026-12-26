"use strict";
// External-audit reproductions #8 (log growth) and #2 (argv/network layout, static part). audit-repro scratch branch.
// Docker is NOT available on the box, so only what can be shown without a daemon is asserted here; the live checks are in
// extaudit/docker-repro.sh (not run: needs a Docker host and the owner's approval). Tests assert the SAFE behaviour -> fail on 5e6d1ed.
const test = require("node:test");
const assert = require("node:assert");
const H = require("../worker/lib/hosting.cjs");
const { createEgressProxy } = require("../worker/lib/egress-proxy.cjs");

const spec = { image: Object.keys(H.APPROVED_IMAGES)[0], cpus: 1, ram_gb: 1, disk_gb: 1, gpus: 0, network: "allowlist" };

test("audit#8a: sandbox container argv bounds its docker log (--log-driver none/local or --log-opt max-size)", () => {
  const a = H.buildRunArgs("abc123", spec, { egressHost: "cod-egress-abc123" });
  const bounded = a.includes("--log-opt") || (a.includes("--log-driver") && /^(none|local)$/.test(a[a.indexOf("--log-driver") + 1]));
  assert.ok(bounded, "UNBOUNDED: sandbox container has no log cap (a renter can write to /proc/1/fd/1; json-file default = unlimited, outside the /work quota)");
});

test("audit#8b: egress sidecar argv bounds its docker log", () => {
  const a = H.buildEgressArgs("abc123", { policy: "allowlist", allowlist: ["example.com"] }, "/x/egress-proxy.cjs");
  const bounded = a.includes("--log-opt") || (a.includes("--log-driver") && /^(none|local)$/.test(a[a.indexOf("--log-driver") + 1]));
  assert.ok(bounded, "UNBOUNDED: egress sidecar has no log cap");
});

test("audit#8c: the egress proxy must not emit one log line per denied request without bound", async () => {
  const http = require("node:http");
  let lines = 0;
  const p = createEgressProxy({ policy: "allowlist", allowlist: ["example.com"], log: () => { lines++; } });
  const port = await p.listen(0, "127.0.0.1");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  const one = () => new Promise((res) => { const r = http.request({ host: "127.0.0.1", port, method: "GET", path: "http://evil.test:22/", agent, headers: { host: "evil.test" } }, (x) => { x.resume(); x.on("end", res); }); r.on("error", res); r.end(); });
  const t0 = Date.now();
  for (let i = 0; i < 2000; i += 32) await Promise.all(Array.from({ length: 32 }, one));
  const ms = Date.now() - t0;
  p.server.close(); agent.destroy();
  console.log(`# ${lines} log lines for 2000 denied requests in ${ms} ms (~${Math.round(lines / ms * 1000)}/s)`);
  assert.ok(lines < 200, `UNBOUNDED LOG: ${lines} log lines for 2000 denied requests (no aggregation / sampling / rate limit on denials)`);
});

test("audit#2: session networks are created so the host owns no address on them (isolated gateway / inhibit_ipv4)", () => {
  const src = require("node:fs").readFileSync(require.resolve("../worker/lib/hosting.cjs"), "utf8");
  assert.ok(!/"network", "create", "--internal", "--label"/.test(src), "plain --internal bridge still created somewhere");
  const n28 = H.buildNetworkArgs("abc123", { engineVersion: "28.0.4" });
  assert.ok(n28.includes("--internal") && n28.includes("com.docker.network.bridge.gateway_mode_ipv4=isolated"), "Docker >= 28: --internal + isolated gateway: " + n28.join(" "));
  const n27 = H.buildNetworkArgs("abc123", { engineVersion: "27.5.1" });
  assert.ok(n27.includes("--internal") && n27.includes("com.docker.network.bridge.inhibit_ipv4=true"), "older Docker: --internal + inhibit_ipv4: " + n27.join(" "));
  const br = n28.find((x) => x.startsWith("com.docker.network.bridge.name="));
  assert.ok(br && /^com\.docker\.network\.bridge\.name=codsb[0-9a-f]{10}$/.test(br), "predictable bridge name for host firewall rules (<= 15 chars)");
});

test("audit#2: fail-closed exposure check refuses when this machine owns the gateway or an address in the subnet", () => {
  const net = { gateway: "172.30.0.1", subnet: "172.30.0.0/16", bridge: H.bridgeName("abc123") };
  assert.match(H.hostExposure(net, { eth9: [{ family: "IPv4", address: "172.30.0.1" }] }), /gateway/);
  assert.match(H.hostExposure(net, { eth9: [{ family: "IPv4", address: "172.30.5.9" }] }), /inside the session subnet/);
  assert.match(H.hostExposure(net, { [net.bridge]: [{ family: "IPv6", address: "fd00::1" }] }), /bridge/);
  assert.match(H.hostExposure(net, { [net.bridge]: [{ family: "IPv4", address: "10.9.9.1" }] }), /bridge/);
  assert.equal(H.hostExposure(net, { [net.bridge]: [{ family: "IPv6", address: "fe80::907e:63ff:fe15:448c" }] }), null, "link-local on the bridge is expected (sandbox IPv6 is off)");
  assert.equal(H.hostExposure(net, { eth0: [{ family: "IPv4", address: "192.168.1.5" }], lo: [{ family: "IPv4", address: "127.0.0.1" }] }), null);
});

test("audit#2: network-enabled sandboxes run with IPv6 disabled (no link-local path to the host); network none unchanged", () => {
  const a = H.buildRunArgs("abc123", spec, { egressHost: "cod-egress-abc123" });
  assert.ok(a.join(" ").includes("--sysctl net.ipv6.conf.all.disable_ipv6=1"), a.join(" "));
  const b = H.buildRunArgs("abc123", { ...spec, network: "none" });
  assert.ok(b.includes("none") && !b.includes("--sysctl"));
  assert.ok(!H.buildRunArgs("abc123", spec, { egressHost: "x", ipv6Off: false }).includes("--sysctl"), "kernel without IPv6: no sysctl (docker run would fail)");
});

test("audit#2: DockerRuntime.start refuses a network session when the host owns the gateway (fake docker)", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-a2-"));
  const lo = Object.values(os.networkInterfaces()).flat().find((x) => x && x.family === "IPv4");
  const log = path.join(dir, "calls.log");
  const fake = path.join(dir, "docker");
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\ncase "$1" in version) case "$*" in *json*) echo '{"Version":"28.0.4","Components":[{"Name":"runc","Version":"1.3.3"}]}';; *) echo 28.0.4;; esac;; network) if [ "$2" = inspect ]; then echo '[{"Subnet":"${lo.address}/32","Gateway":"${lo.address}"}]'; fi;; esac\nexit 0\n`, { mode: 0o755 });
  if (process.platform === "win32") return; // POSIX shell fake
  const rt = new H.DockerRuntime({ docker: fake, disk: "tmpfs", diskExplicit: true });
  await assert.rejects(rt.start("abc123", spec, { policy: "allowlist" }), /not isolated from this host/);
  const calls = fs.readFileSync(log, "utf8");
  assert.ok(!/^run -d --name cod-sess-/m.test(calls), "sandbox must not be started");
  assert.ok(/network rm cod-net-abc123/.test(calls), "network cleaned up");
});

test("audit#8c: suppressed denials are reported as one aggregate line per minute (counts by reason)", async () => {
  let t = 60000 * 1000;
  const lines = [];
  const p = createEgressProxy({ policy: "allowlist", allowlist: ["example.com"], maxDeniedLogsPerMinute: 3, now: () => t, log: (e) => lines.push(e), lookup: async () => [{ address: "93.184.216.34" }] });
  const http = require("node:http");
  const port = await p.listen(0, "127.0.0.1");
  const one = () => new Promise((res) => { const r = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: "evil.test:443" }); r.on("connect", (x, s) => { s.destroy(); res(); }); r.on("response", (x) => { x.resume(); res(); }); r.on("error", res); r.end(); });
  for (let i = 0; i < 20; i++) await one();
  assert.equal(lines.length, 3, "first 3 denials logged individually");
  t += 60000;
  assert.equal(p.flushDenials(), true);
  const agg = lines[3];
  assert.equal(agg.deniedSuppressed, 17);
  assert.equal(agg.reasons["host not in allowlist"], 17);
  assert.equal(p.flushDenials(), false, "nothing more to report");
  p.server.close();
});
