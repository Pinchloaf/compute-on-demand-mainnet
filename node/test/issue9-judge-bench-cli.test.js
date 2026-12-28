// Issue #9 judge-bench CLI regressions: BUG-161 health-check exhaustion abort, BUG-162 --max-tokens validation.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BENCH = path.join(ROOT, "node/scripts/judge-bench");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-jb-cli-"));
const writeExec = (file, body) => { fs.writeFileSync(file, body); fs.chmodSync(file, 0o755); };
const runNode = (args, opts = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { encoding: "utf8", ...opts });
  let stdout = "", stderr = "";
  p.stdout.on("data", (d) => { stdout += d; });
  p.stderr.on("data", (d) => { stderr += d; });
  p.on("close", (status) => resolve({ status, stdout, stderr }));
});

function stageBench(dir) {
  const bench = path.join(dir, "judge-bench");
  fs.mkdirSync(bench);
  for (const name of ["run-one.sh", "gen.mjs", "prompts.mjs"]) {
    fs.copyFileSync(path.join(BENCH, name), path.join(bench, name));
  }
  return bench;
}

function fakePath(dir, { curlExit, genMarker }) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  writeExec(path.join(bin, "curl"), `#!/bin/sh\necho curl >> "${path.join(dir, "curl.log")}"\nexit ${curlExit}\n`);
  writeExec(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  writeExec(path.join(bin, "node"), `#!/bin/sh\necho "$@" > "${genMarker}"\nexit 0\n`);
  writeExec(path.join(dir, "fake-server"), "#!/bin/sh\nexec /bin/sleep 30\n");
  return bin;
}

test("BUG-161: run-one.sh aborts after 300 failed health checks and does not start the generator", () => {
  const dir = tmp();
  const bench = stageBench(dir);
  const genMarker = path.join(dir, "gen-called");
  const bin = fakePath(dir, { curlExit: 1, genMarker });
  const r = spawnSync("bash", [path.join(bench, "run-one.sh"), path.join(dir, "fake-server"), "model.gguf", "trial", "2"], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, BENCH_PORT: "18461" },
    timeout: 15000,
  });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /health check failed after 300 attempts/);
  assert.equal(fs.existsSync(genMarker), false, "generator must not run against an unready server");
  assert.equal(fs.readFileSync(path.join(dir, "curl.log"), "utf8").trim().split("\n").length, 300);
});

test("BUG-161: run-one.sh still starts the generator after a successful health check", () => {
  const dir = tmp();
  const bench = stageBench(dir);
  const genMarker = path.join(dir, "gen-called");
  const bin = fakePath(dir, { curlExit: 0, genMarker });
  const r = spawnSync("bash", [path.join(bench, "run-one.sh"), path.join(dir, "fake-server"), "model.gguf", "trial", "2"], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, BENCH_PORT: "18462" },
    timeout: 15000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.existsSync(genMarker), true);
  assert.match(fs.readFileSync(genMarker, "utf8"), /--limit 2/);
});

test("BUG-162: gen.mjs rejects --max-tokens 8o before any completion request", async () => {
  const dir = tmp();
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + srv.address().port;
  const gen = path.join(BENCH, "gen.mjs");
  try {
    const bad = await runNode([gen, "--url", url, "--label", "typo", "--limit", "1", "--max-tokens", "8o", "--out", path.join(dir, "typo.jsonl")]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /invalid --max-tokens/);
    assert.equal(hits, 0, "invalid --max-tokens must fail before fetch");

    for (const value of ["0", "-1", "8.5", "NaN", ""]) {
      const r = await runNode([gen, "--url", url, "--label", "bad", "--limit", "1", "--max-tokens", value, "--out", path.join(dir, "bad.jsonl")]);
      assert.notEqual(r.status, 0, "expected rejection for --max-tokens " + JSON.stringify(value));
      assert.match(r.stderr, /invalid --max-tokens/);
    }
    assert.equal(hits, 0);

    const seed = await runNode([gen, "--url", url, "--label", "seed", "--limit", "1", "--seed", "4o", "--out", path.join(dir, "seed.jsonl")]);
    assert.notEqual(seed.status, 0);
    assert.match(seed.stderr, /invalid --seed/);
    assert.equal(hits, 0);
  } finally {
    srv.close();
  }
});

test("BUG-162: gen.mjs sends a valid --max-tokens value as a JSON integer", async () => {
  const dir = tmp();
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + srv.address().port;
  try {
    const r = await runNode([path.join(BENCH, "gen.mjs"), "--url", url, "--label", "ok", "--limit", "1", "--max-tokens", "8", "--out", path.join(dir, "ok.jsonl")]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].max_tokens, 8);
  } finally {
    srv.close();
  }
});
