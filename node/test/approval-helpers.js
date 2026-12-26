// Test helpers for the local owner-approval page (lane A, D3) and a stdio MCP client.
import { spawn } from "node:child_process";
import readline from "node:readline";

/** Approve (or deny) on the local page the way a browser would: GET, read the form token, POST. */
export async function approveOnPage(url, passphrase, { decision = "approve", grant = false, origin } = {}) {
  const page = await (await fetch(url)).text();
  const m = /name="form" value="([0-9a-f]+)"/.exec(page);
  if (!m) return { ok: false, status: 0, html: page };
  const body = new URLSearchParams({ form: m[1], decision, ...(passphrase != null ? { passphrase } : {}), ...(grant ? { grant: "1" } : {}) });
  const u = new URL(url);
  const res = await fetch(url, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", origin: origin || u.origin } });
  const html = await res.text();
  return { ok: /Approved and done/.test(html), status: res.status, html, form: m[1], page };
}

/** Spawn "cod-node mcp" (or any stdio MCP command) and talk JSON-RPC to it. */
export function stdioMcp(cmd, argv, env) {
  const p = spawn(cmd, argv, { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  p.stderr.on("data", (d) => (stderr += d));
  const rl = readline.createInterface({ input: p.stdout });
  const waiting = new Map();
  rl.on("line", (l) => {
    let m;
    try { m = JSON.parse(l); } catch { return; }
    waiting.get(m.id)?.(m);
  });
  let id = 0;
  const rpc = (method, params) => new Promise((r) => {
    waiting.set(++id, r);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  const close = async () => { p.stdin.end(); await new Promise((r) => (p.exitCode != null ? r() : p.on("exit", r))); };
  return { rpc, call, close, stderr: () => stderr, proc: p };
}
