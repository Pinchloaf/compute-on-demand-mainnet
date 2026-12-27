#!/usr/bin/env node
// Cluster front supervisor: starts `llama-server --rpc ...` ONLY when every rpc worker accepts connections, restarts it
// when it dies or hangs (a lost shard makes the front hang or crash), and writes a status file the operator can read.
// Cross-platform (Windows / Linux / macOS), no dependencies.   usage: node scripts/cluster/supervisor.mjs cluster.json
//
// cluster.json:
// { "llamaServer": "G:/cod-cluster/llama-b13004/llama-server.exe", "model": "G:/models/x.gguf", "alias": "cluster-model",
//   "host": "127.0.0.1", "port": 8082, "ctx": 8192, "parallel": 1,
//   "rpc": ["192.168.137.248:50052"],  // private LAN IPs or Tailscale CGNAT IPs (100.64.0.0/10) only
//   "tensorSplit": { "rpc": [1], "gpus": [4, 4] },        // weights; the RPC devices come FIRST in llama.cpp's order
//   "quiet": true (default: privacy flags, no /slots, no front log), "apiKey": "optional, passed as LLAMA_API_KEY",
//   "extraArgs": [], "env": {}, "statusFile": "logs/cluster-status.json", "logFile": "logs/front.log",
//   "healthEveryMs": 5000, "healthFailures": 3, "stallSec": 90, "loadStallSec": 120, "startTimeoutSec": 900, "helloTimeoutMs": 2500 }
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const CL = req("../../worker/lib/cluster.cjs");
const PRIV = req("../../worker/lib/privacy.cjs");

const RESERVED = new Set([1235, 8081, 8787, 4001, 4120, 4121]); // LM Studio, cod-llama, trading bot, cod p2p

/** Pure: validates the config and builds llama-server's argv. Throws on anything unsafe. */
export function buildArgs(c) {
  const need = (cond, msg) => { if (!cond) throw new Error("cluster config: " + msg); };
  need(c && c.llamaServer && c.model, "llamaServer and model are required");
  const host = c.host || "127.0.0.1";
  need(host !== "0.0.0.0" && host !== "::", "refusing to bind the front to all interfaces (/slots and /props are unauthenticated); use 127.0.0.1");
  const port = Number(c.port || 8082);
  need(Number.isInteger(port) && port > 1023 && port < 65536, "bad port");
  need(!RESERVED.has(port), `port ${port} is reserved (LM Studio / cod-llama / trading bot / COD)`);
  const rpc = c.rpc || [];
  need(Array.isArray(rpc) && rpc.length > 0, "rpc must list at least one worker host:port");
  for (const w of rpc) {
    const m = /^(.+):(\d+)$/.exec(String(w));
    need(m, `bad rpc worker "${w}" (host:port)`);
    need(m[1] !== "0.0.0.0" && CL.isAllowedWorkerHost(m[1]), `rpc worker host "${m[1]}" must be a private LAN IP (10.x, 172.16-31.x, 192.168.x) or Tailscale IP (100.64.x-100.127.x): rpc-server is unauthenticated and must never be reachable from the internet`);
  }
  const ts = c.tensorSplit || {};
  const rw = ts.rpc || rpc.map(() => 1), gw = ts.gpus || [];
  need(rw.length === rpc.length, "tensorSplit.rpc needs one weight per rpc worker");
  need(gw.length > 0 || rpc.length > 0, "tensorSplit.gpus needs the local GPU weights");
  need([...rw, ...gw].every((x) => Number(x) >= 0) && [...rw, ...gw].some((x) => Number(x) > 0), "tensor split weights must be >= 0 and not all zero");
  const split = [...rw, ...gw].join(",");
  const split_flags = ["--alias", c.alias || "cluster-model", "--rpc", rpc.join(","), "-ts", split, "-fit", "off", ...(c.extraArgs || []).map(String)];
  // Hardened by default (docs/privacy.md): worker/lib/privacy.cjs llamaServerArgs adds --log-disable --no-slots --no-cache-prompt
  // --cache-ram 0 --no-webui and refuses extraArgs that bring logging / persistence back. The API key is NOT an argument (ps shows
  // argv): supervise() hands it over as LLAMA_API_KEY. quiet:false restores the old verbose front for debugging, never for private jobs.
  if (c.quiet !== false) return PRIV.llamaServerArgs({ model: c.model, host, port, ctx: Number(c.ctx || 8192), parallel: Number(c.parallel || 1), gpuLayers: 99, extra: split_flags });
  return ["-m", c.model, "--host", host, "--port", String(port), "-c", String(c.ctx || 8192), "-np", String(c.parallel || 1), "-ngl", "99", ...split_flags];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A frozen shard keeps /health at 200 but the busy slot stops producing tokens. Returns ms since the last new token (0 = fine).
async function stallOf(base, mem, now = Date.now()) {
  try {
    const slots = await (await fetch(base + "/slots", { signal: AbortSignal.timeout(3000) })).json();
    let worst = 0;
    for (const s of slots) {
      const n = s?.next_token?.[0]?.n_decoded;
      if (!s.is_processing || typeof n !== "number") { mem.delete(s.id); continue; }
      const p = mem.get(s.id);
      if (!p || p.n !== n) { mem.set(s.id, { n, at: now }); continue; }
      if (n > 0) worst = Math.max(worst, now - p.at);
    }
    return worst;
  } catch { return 0; }
}
async function httpOk(url, ms) {
  try { return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok; } catch { return false; }
}
function killTree(pid) {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
  } catch { /* already gone */ }
}

export async function supervise(c, log = console.log) {
  const args = buildArgs(c);
  const host = c.host || "127.0.0.1", port = Number(c.port || 8082);
  const base = `http://${host}:${port}`;
  const status = { state: "init", pid: null, restarts: 0, reason: null, since: new Date().toISOString(), workers: c.rpc, port };
  const write = (state, reason, quiet = false) => {
    const norm = (r) => (r == null ? null : String(r).replace(/\d+ (s|ms)\b/g, "N $1")); // an elapsing counter in the text is not a new state
    const same = status.state === state && norm(status.reason) === norm(reason);
    Object.assign(status, { state, reason: reason ?? null, ...(same ? {} : { since: new Date().toISOString() }) });
    if (c.statusFile) try { fs.mkdirSync(path.dirname(c.statusFile), { recursive: true }); fs.writeFileSync(c.statusFile, JSON.stringify(status, null, 1)); } catch { /* ignore */ }
    if (!same && !quiet) log(`[cluster] ${state}${reason ? ": " + reason : ""}`);
  };
  let stopping = false, child = null, unbindChild = null, backoff = 2000;
  // GPU-1: tie each launched llama-server's lifetime to this process via bindChildLifetime (forwards SIGINT/SIGTERM/SIGHUP
  // and kills the child on process exit so no orphaned server keeps VRAM), without calling process.exit() directly so
  // in-process callers and tests can shut down cleanly.
  const lifeProc = {
    on: (ev, fn) => process.on(ev, fn),
    removeListener: (ev, fn) => process.removeListener(ev, fn),
    exit: () => { stopping = true; },
  };
  const stop = () => {
    stopping = true;
    if (unbindChild) { unbindChild(); unbindChild = null; }
    if (child) killTree(child.pid);
  };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try {
    while (!stopping) {
      // 1. every worker must ANSWER an rpc hello BEFORE the front starts: a front started first dies during load with no clear
      // error, and a frozen worker still accepts TCP (a plain connect passes) but would hang the front in load for minutes.
      // This is the only time rpc-server is probed: it serves ONE client, so probing while the front is attached would queue.
      write("waiting-for-workers");
      for (;;) {
        if (stopping) return;
        const pr = await CL.probeWorkers(c.rpc, c.helloTimeoutMs || 2500);
        if (pr.ok) break;
        write("waiting-for-workers", "no rpc hello from: " + pr.down.map((d) => `${d.worker} (${d.reason})`).join("; ").slice(0, 300));
        await sleep(3000);
      }
      // a quiet front writes nothing to disk: its output is only counted (load watchdog), never stored
      const quiet = c.quiet !== false;
      const logStream = c.logFile && !quiet ? fs.createWriteStream(c.logFile, { flags: "a" }) : null;
      let lastOutputAt = Date.now(), outBytes = 0;
      child = spawn(c.llamaServer, args, { stdio: ["ignore", "pipe", "pipe"], env: quiet ? PRIV.minimalEnv(process.env, { ...(c.env || {}), ...(c.apiKey ? { LLAMA_API_KEY: String(c.apiKey) } : {}) }, { gpu: true }) : { ...process.env, ...(c.env || {}), ...(c.apiKey ? { LLAMA_API_KEY: String(c.apiKey) } : {}) }, windowsHide: true });
      unbindChild = PRIV.bindChildLifetime(child, { proc: lifeProc });
      for (const st of [child.stdout, child.stderr]) st.on("data", (d) => { lastOutputAt = Date.now(); outBytes += d.length; if (logStream) logStream.write(d); });
      child.once("close", () => { if (unbindChild) { unbindChild(); unbindChild = null; } if (logStream) logStream.end(); });
      status.pid = child.pid;
      let exited = null;
      child.once("exit", (code, sig) => { exited = `exit code=${code} signal=${sig}`; });
      write("loading");
      const t0 = Date.now();
      let ready = false;
      // Load-progress watchdog: while loading, llama-server keeps printing (progress dots / tensor lines). Nothing printed for
      // loadStallSec = the load is stuck (typically a worker that froze after the hello): kill and start over from the hello probe.
      let stuck = null;
      while (!stopping && !exited && Date.now() - t0 < (c.startTimeoutSec || 900) * 1000) {
        if (await httpOk(base + "/health", 2000)) { ready = true; break; }
        // a quiet front (--log-disable) prints nothing while loading, so there is nothing to watch: only startTimeoutSec applies
        if ((!quiet || outBytes > 0) && Date.now() - lastOutputAt > (c.loadStallSec || 120) * 1000) { stuck = `load stalled: no output for ${c.loadStallSec || 120} s (${outBytes} bytes so far; a worker probably froze)`; break; }
        await sleep(1000);
      }
      if (stuck) { exited = stuck; killTree(child.pid); }
      if (ready) {
        write("ready");
        backoff = 2000;
        let fails = 0;
        const mem = new Map();
        while (!stopping && !exited) {
          await sleep(c.healthEveryMs || 5000);
          if (exited || stopping) break;
          fails = (await httpOk(base + "/health", 3000)) ? 0 : fails + 1;
          if (fails >= (c.healthFailures || 3)) { exited = `front hung: /health failed ${fails} times (a shard was probably lost)`; killTree(child.pid); break; }
          const stall = fails ? 0 : await stallOf(base, mem);
          if (stall >= (c.stallSec || 90) * 1000) { exited = `front stalled: no token for ${Math.round(stall / 1000)} s while decoding (a shard is frozen or unreachable)`; killTree(child.pid); }
        }
      } else if (!exited && !stopping) {
        exited = `not ready after ${c.startTimeoutSec || 900} s`;
        killTree(child.pid);
      }
      if (unbindChild) { unbindChild(); unbindChild = null; }
      if (stopping) { killTree(child.pid); write("stopped"); return; }
      status.restarts++;
      write("restarting", exited);
      await sleep(backoff);
      backoff = Math.min(60000, backoff * 2);
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    if (unbindChild) { unbindChild(); unbindChild = null; }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const f = process.argv[2];
  if (!f) { console.error("usage: node supervisor.mjs cluster.json"); process.exit(2); }
  const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
  supervise(cfg).catch((e) => { console.error(e.message); process.exit(1); });
}
