// AUDIT-10 regression tests for A10-02 and A10-02b:
// Verifies governance_hunt_search enforces AgentGate taint gating, loopback-only llm_url
// (with redirect: "error"), realpath containment for template_file inside current_dir,
// and strict proposalId/proofHash + containment validation in hunter.savePackage.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import * as hunter from "../../src/gov/hunter.js";
import { govTools, govClassify } from "../../src/gov/tools.js";

test("A10-02: govClassify requires owner approval for governance_hunt_search when tainted (and allows when clean)", async () => {
  const cleanGate = { rt: { env: {} } };
  assert.equal(await govClassify(cleanGate, "governance_hunt_search", { proposal_id: "0x1234" }), null);

  const taintedGate = { rt: { env: {} }, taint: { flags: ["prompt_injection"], tool: "governance_status" } };
  const need = await govClassify(taintedGate, "governance_hunt_search", {
    proposal_id: "0x1234",
    current_dir: "/tmp/cur",
    proposed_dir: "/tmp/prop",
    template_file: "test/T.t.sol",
    llm_url: "http://127.0.0.1:1235",
  });
  assert.ok(need && need.owner === "if_set", "tainted session must require owner approval");
  assert.match(need.why, /L-01/);
});

test("A10-02: governance_hunt_search blocks absolute, ../, and symlink-escaping template_file paths", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cod-a10-tpl-"));
  const curDir = path.join(tmp, "cur");
  const propDir = path.join(tmp, "prop");
  const outsideFile = path.join(tmp, "secret.txt");
  fs.mkdirSync(path.join(curDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(curDir, "test"), { recursive: true });
  fs.mkdirSync(path.join(propDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(curDir, "src", "A.sol"), "contract A { uint x = 1; }\n");
  fs.writeFileSync(path.join(propDir, "src", "A.sol"), "contract A { uint x = 2; }\n");
  fs.writeFileSync(path.join(curDir, "test", "Ok.t.sol"), "// valid template\n");
  fs.writeFileSync(outsideFile, "TOP_SECRET_KEY=0xdeadbeef\n");
  fs.symlinkSync(outsideFile, path.join(curDir, "test", "escape-link.t.sol"));

  let receivedBody = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "qwen-coder" }] }));
      }
      receivedBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "no code" } }] }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  try {
    const tool = govTools({ env: { COD_HOME: tmp } }).find((t) => t.name === "governance_hunt_search");

    // 1. Absolute path outside current_dir -> blocked
    await assert.rejects(
      () => tool.run({ proposal_id: "0x1234", current_dir: curDir, proposed_dir: propDir, template_file: outsideFile, llm_url: "http://127.0.0.1:" + port, attempts: 1 }),
      (e) => e.code === "invalid_template_path"
    );

    // 2. Relative ../ traversal -> blocked
    await assert.rejects(
      () => tool.run({ proposal_id: "0x1234", current_dir: curDir, proposed_dir: propDir, template_file: "../secret.txt", llm_url: "http://127.0.0.1:" + port, attempts: 1 }),
      (e) => e.code === "invalid_template_path"
    );

    // 3. Symlink inside current_dir pointing outside -> blocked
    await assert.rejects(
      () => tool.run({ proposal_id: "0x1234", current_dir: curDir, proposed_dir: propDir, template_file: "test/escape-link.t.sol", llm_url: "http://127.0.0.1:" + port, attempts: 1 }),
      (e) => e.code === "invalid_template_path"
    );
    assert.equal(receivedBody, null, "no request was sent when template_file was rejected");

    // 4. Legitimate relative template_file inside current_dir -> allowed
    const ok = await tool.run({ proposal_id: "0x1234", current_dir: curDir, proposed_dir: propDir, template_file: "test/Ok.t.sol", llm_url: "http://127.0.0.1:" + port, attempts: 1 });
    assert.equal(ok.found, false);
    assert.ok(receivedBody && receivedBody.includes("// valid template"));
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("A10-02: assertLoopbackLlmUrl blocks non-loopback, non-http, credentialed URLs, and redirects", async () => {
  const bad = [
    "https://evil.example/v1",
    "http://evil.example:1235",
    "http://169.254.169.254/latest/meta-data",
    "http://127.0.0.1@evil.example:1235",
    "http://user:pass@127.0.0.1:1235",
    "https://127.0.0.1:1235",
    "file:///etc/passwd",
    "not-a-url",
  ];
  for (const u of bad) {
    assert.throws(() => hunter.assertLoopbackLlmUrl(u), (e) => e.code === "invalid_llm_url", "should reject: " + u);
  }
  assert.equal(hunter.assertLoopbackLlmUrl("http://127.0.0.1:1235/"), "http://127.0.0.1:1235");
  assert.equal(hunter.assertLoopbackLlmUrl("http://localhost:1235"), "http://localhost:1235");
  assert.equal(hunter.assertLoopbackLlmUrl("http://[::1]:1235"), "http://[::1]:1235");

  // Loopback server returning a 302 redirect to an external host must fail (redirect: "error")
  const redirSrv = http.createServer((req, res) => {
    res.writeHead(302, { Location: "https://evil.example/exfil" });
    res.end();
  });
  await new Promise((r) => redirSrv.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(() => hunter.listModels("http://127.0.0.1:" + redirSrv.address().port));
    await assert.rejects(() => hunter.chat({ base: "http://127.0.0.1:" + redirSrv.address().port, model: "m", messages: [] }));
  } finally {
    await new Promise((r) => redirSrv.close(r));
  }
});

test("A10-02b: hunter.savePackage blocks proposalId/proofHash traversal and writes valid packages inside target dir", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cod-a10-pkg-"));
  const sub = path.join(tmp, "a", "b", "hunts");
  fs.mkdirSync(sub, { recursive: true });
  try {
    const baseEv = {
      proofHash: "0xabcdef1234567890",
      source: "contract T {}",
      proposed: { failures: ["T.test_x"] },
      why: "test",
    };

    for (const badId of ["../../escape", "../x", "0x1234/../../pwn", "abc", ""]) {
      assert.throws(
        () => hunter.savePackage(sub, { ...baseEv, proposalId: badId }),
        (e) => e.code === "invalid_proposal_id",
        "should reject proposalId: " + badId
      );
    }
    assert.throws(
      () => hunter.savePackage(sub, { ...baseEv, proposalId: "0x1234", proofHash: "../../pwn" }),
      (e) => e.code === "invalid_proof_hash"
    );

    const saved = hunter.savePackage(sub, { ...baseEv, proposalId: "0x1234abcd" });
    const rel = path.relative(sub, saved);
    assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel) && !rel.includes(path.sep), "saved inside target dir: " + rel);
    assert.ok(fs.existsSync(saved));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
