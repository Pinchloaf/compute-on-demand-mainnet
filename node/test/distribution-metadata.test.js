// Phase 6 distribution metadata: package.json (npm), server.json (Official MCP Registry), glama.json and the README
// "Add to LM Studio" link must agree, and the npm tarball must hold only clean runtime files.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const json = (p) => JSON.parse(read(p));
const MCP_NAME = "io.github.Pinchloaf/compute-on-demand";

test("package.json: npm package for the easy MCP server", () => {
  const p = json("package.json");
  const node = json("node/package.json");
  assert.equal(p.name, "compute-on-demand");
  assert.equal(p.mcpName, MCP_NAME);
  assert.equal(p.version, node.version, "npm version follows the app version in node/package.json");
  assert.equal(p.bin["compute-on-demand"], "node/src/easy/cli.js");
  assert.ok(read("node/src/easy/cli.js").startsWith("#!/usr/bin/env node\n"), "bin has a node shebang");
  assert.match(read("node/src/easy/cli.js"), /case "mcp":/);
  assert.equal(node.type, "module", "the bin is ESM through node/package.json");
  assert.deepEqual(p.dependencies, node.dependencies, "runtime dependencies copied from node/package.json");
  assert.ok(p.engines && p.engines.node);
  assert.ok(p.repository && /github\.com\/Pinchloaf\/compute-on-demand/.test(p.repository.url));
  assert.ok(p.license, "license field present");
  for (const f of ["network.json", "networks/", "node/src/", "node/abi/", "node/package.json", "worker/lib/", "hub/lib/", "hub/pricing.json"]) assert.ok(p.files.includes(f), "files whitelist has " + f);
  for (const f of p.files.filter((x) => !x.startsWith("!"))) assert.doesNotMatch(f, /test|\.env|docs|scripts|contracts/, "whitelist entry " + f);
});

test("server.json: Official MCP Registry entry matches the npm package", () => {
  const s = json("server.json");
  const p = json("package.json");
  assert.equal(s.$schema, "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
  assert.equal(s.name, MCP_NAME);
  assert.equal(s.name, p.mcpName);
  assert.match(s.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.ok(s.description.length >= 1 && s.description.length <= 100);
  assert.equal(s.version, p.version);
  assert.equal(s.repository.source, "github");
  assert.equal(s.repository.url, "https://github.com/Pinchloaf/compute-on-demand-mainnet");
  assert.equal(s.packages.length, 1);
  const k = s.packages[0];
  assert.equal(k.registryType, "npm");
  assert.equal(k.identifier, p.name);
  assert.equal(k.version, p.version);
  assert.deepEqual(k.transport, { type: "stdio" });
  assert.deepEqual(k.packageArguments, [{ type: "positional", value: "mcp" }]);
});

test("glama.json", () => {
  const g = json("glama.json");
  assert.equal(g.$schema, "https://glama.ai/mcp/schemas/server.json");
  assert.deepEqual(g.maintainers, ["Pinchloaf"]);
});

test("README Add to LM Studio link decodes to npx -y <pkg> mcp", () => {
  const p = json("package.json");
  const m = read("README.md").match(/lmstudio:\/\/add_mcp\?name=([^&\s)]+)&config=([A-Za-z0-9+/=%]+)/);
  assert.ok(m, "README has an lmstudio://add_mcp link");
  assert.equal(decodeURIComponent(m[1]), "compute-on-demand");
  const cfg = JSON.parse(Buffer.from(decodeURIComponent(m[2]), "base64").toString("utf8"));
  assert.deepEqual(cfg, { command: "npx", args: ["-y", p.name, "mcp"] });
});

test("npm pack --dry-run: clean runtime-only tarball", () => {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
  const [pack] = JSON.parse(out);
  const files = pack.files.map((f) => f.path.replace(/\\/g, "/"));
  for (const must of ["package.json", "node/src/easy/cli.js", "node/src/easy/mcp-combined.js", "node/package.json", "network.json", "networks/base/chain.json", "networks/base-sepolia/chain.json", "worker/lib/config.cjs", "hub/pricing.json", "server.json"]) assert.ok(files.includes(must), "tarball has " + must);
  const bad = files.filter((f) => /(^|\/)(test|tests|node_modules|\.git|docs|contracts|scripts|demo-state|release)\//.test(f) || /\.test\.(c|m)?js$/.test(f) || /(^|\/)\.env/.test(f) || /wallet\.json$|\.pem$|\.key$|peer-key\.pb$|keystore|credentials\.json$|settings\.json$|consent.*\.json$|\.sqlite|\.db$|\.log$/.test(f));
  assert.deepEqual(bad, [], "no tests, secrets or junk in the tarball");
  const secret = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /private[_ ]?key["'\s:=]+0x[0-9a-fA-F]{64}\b/i];
  for (const f of files) {
    const t = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const re of secret) assert.ok(!re.test(t), f + " contains secret-like content");
  }
  assert.ok(files.length < 200, "tarball stays small: " + files.length);
});
