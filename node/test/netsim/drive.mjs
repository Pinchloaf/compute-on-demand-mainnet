// Drives node.mjs processes inside the netsim namespaces (used by test/relaynet-ns.test.js).
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
export class SimNode {
  constructor(ns, cfg, { nsDir, env = {} }) {
    this.ns = ns; this.cfg = { name: ns, ...cfg }; this.id = 0; this.wait = new Map(); this.stderr = [];
    const pid = String(Number(require_fs().readFileSync(path.join(nsDir, "ns", `${ns}.pid`), "utf8")));
    this.p = spawn("nsenter", ["-t", pid, "-U", "-n", "--preserve-credentials", process.execPath, path.join(here, "node.mjs"), JSON.stringify(this.cfg)], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    this.p.stderr.on("data", (d) => { this.stderr.push(String(d)); if (process.env.NETSIM_VERBOSE) process.stderr.write(d); });
    this.ready = new Promise((res, rej) => {
      readline.createInterface({ input: this.p.stdout }).on("line", (l) => {
        let m; try { m = JSON.parse(l); } catch { return; }
        if (m.ready) { this.peerId = m.peerId; res(this); return; }
        const w = this.wait.get(m.id); if (w) { this.wait.delete(m.id); m.error ? w.rej(new Error(m.error)) : w.res(m.ok); }
      });
      this.p.on("exit", (c) => rej(new Error(`${ns} exited ${c}: ${this.stderr.join("").slice(-2000)}`)));
    });
  }
  call(cmd, args) { const id = ++this.id; this.p.stdin.write(JSON.stringify({ id, cmd, args }) + "\n"); return new Promise((res, rej) => { this.wait.set(id, { res, rej }); setTimeout(() => rej(new Error(`${this.ns} ${cmd} timeout`)), 60000).unref(); }); }
  status() { return this.call("status"); }
  kill() { try { this.p.kill("SIGKILL"); } catch {} }
}
import { createRequire } from "node:module";
function require_fs() { return createRequire(import.meta.url)("node:fs"); }
export const until = async (fn, ms = 30000, step = 500) => { for (const end = Date.now() + ms; Date.now() < end; ) { try { const v = await fn(); if (v) return v; } catch {} await new Promise((r) => setTimeout(r, step)); } return false; };
