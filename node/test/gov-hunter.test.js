// G-10 hunter (node side): advisory model loop, forge judging, reviewer re-run, approval gate, installed-models-only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { ethers } from "ethers";
import * as H from "../src/gov/hunter.js";
import { ALL_PASS, BIT } from "../src/gov/reviewer.js";
import { govClassify } from "../src/gov/tools.js";
import { DEFAULT_FORGE, DEFAULT_SOLC, PINNED, toolchainVersions } from "../src/gov/sandbox.js";

const HUNTER_SANDBOX = (() => {
  try {
    execFileSync("bwrap", ["--version"]);
    if (!existsSync(DEFAULT_FORGE) || !existsSync(DEFAULT_SOLC)) return "pinned forge/solc not installed";
    const v = toolchainVersions();
    if (v.forge !== PINNED.forge || v.solc !== PINNED.solc) return "toolchain not pinned: forge " + v.forge + " / solc " + v.solc;
    return false;
  } catch { return "bwrap / pinned forge not installed"; }
})();
const BUGGY = "pragma solidity ^0.8.24;\ncontract Vault { mapping(address=>uint) public bal; uint public total; function put() external payable { bal[msg.sender]+=msg.value; total+=msg.value; }\n function out() external { uint a=bal[msg.sender]; bal[msg.sender]=0; total-=a; (bool ok,)=msg.sender.call{value:a + a/1000}(\"\"); require(ok); } }\n";
const GOOD = BUGGY.replace("a + a/1000", "a");
const TEST = "pragma solidity ^0.8.24;\nimport {Vault} from \"../../src/Vault.sol\";\ncontract HunterProof { receive() external payable {}\n function test_vaultStaysSolvent() public { Vault v = new Vault(); Vault w = new Vault(); w; v.put{value: 1000 ether}(); v.out(); assert(address(v).balance >= v.total()); }\n}\n";
function tree(src) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hunt-"));
  fs.mkdirSync(path.join(d, "src")); fs.mkdirSync(path.join(d, "test"));
  fs.writeFileSync(path.join(d, "foundry.toml"), "[profile.default]\nsrc='src'\ntest='test'\nout='out'\nsolc='0.8.28'\noffline=true\n");
  fs.writeFileSync(path.join(d, "src/Vault.sol"), src);
  return d;
}

test("pickModel: only installed models, no download path", () => {
  assert.equal(H.pickModel(["a-base", "qwen-coder-7b"], undefined), "qwen-coder-7b");
  assert.equal(H.pickModel(["x", "qwen3-4b"], "qwen3"), "qwen3-4b");
  assert.throws(() => H.pickModel(["x"], "big-model"), (e) => e.code === "model_not_installed");
  assert.throws(() => H.pickModel([]), (e) => e.code === "no_model");
});

test("listModels reads /v1/models only and drops embedding models", async () => {
  const seen = [];
  const srv = http.createServer((q, s) => { seen.push(q.method + " " + q.url); s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ data: [{ id: "qwen3-4b-instruct" }, { id: "text-embedding-nomic" }] })); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try { assert.deepEqual(await H.listModels("http://127.0.0.1:" + srv.address().port), ["qwen3-4b-instruct"]); assert.deepEqual(seen, ["GET /v1/models"]); } finally { srv.close(); }
});

test("test hygiene: ffi / file / fork cheatcodes are refused, solidity is extracted from a fenced reply", () => {
  assert.match(H.unsafeTest("vm.ffi(cmd)"), /ffi/);
  assert.match(H.unsafeTest("vm.createFork(url)"), /createFork/);
  assert.equal(H.unsafeTest("assert(1 == 1);"), null);
  assert.equal(H.extractSolidity("here\n```solidity\ncontract T {}\n```\nthanks"), "contract T {}");
  assert.equal(H.extractSolidity("no code at all"), "");
});

test("judge: valid only when it fails on proposed AND passes on current", () => {
  const pass = { ok: true, failures: [], passes: ["T.a"], compileError: false }, fail = { ok: false, failures: ["T.a"], passes: [], compileError: false }, cerr = { ok: false, failures: [], passes: [], compileError: true };
  assert.equal(H.judge(pass, fail).valid, true);
  assert.equal(H.judge(fail, fail).valid, false); // broken test: fails on the current code too
  assert.equal(H.judge(pass, pass).valid, false); // shows no bug
  assert.equal(H.judge(cerr, fail).valid, false);
  assert.equal(H.judge(pass, cerr).valid, false);
});

test("search: model output is advisory; the first candidate that passes the judge wins, the rest are fed the reason", async () => {
  const cur = fs.mkdtempSync(path.join(os.tmpdir(), "c-")), prop = fs.mkdtempSync(path.join(os.tmpdir(), "p-"));
  for (const [d, t] of [[cur, "a"], [prop, "b"]]) { fs.mkdirSync(path.join(d, "src")); fs.writeFileSync(path.join(d, "src/X.sol"), t); }
  const prompts = [];
  const replies = ["```solidity\ncontract T1 {}\n```", "I think it is buggy.", "```solidity\ncontract T3 {}\n```"];
  const llm = async ({ messages }) => { prompts.push(messages[1].content); return replies[prompts.length - 1]; };
  const run = async ({ dir, source }) => (source.includes("T1") ? { ok: true, failures: [], passes: ["T1.t"], compileError: false } : dir === cur ? { ok: true, failures: [], passes: ["T3.t"], compileError: false } : { ok: false, failures: ["T3.t"], passes: [], compileError: false });
  const r = await H.search({ proposalId: "0xabc", currentDir: cur, proposedDir: prop, template: "", model: "m", attempts: 4, llm, run });
  assert.equal(r.found, true);
  assert.equal(r.tried.length, 3);
  assert.match(prompts[1], /passes on the proposed code/);
  assert.match(r.proof.proofHash, /^0x[0-9a-f]{64}$/);
  // a model that only talks (never a passing test) finds nothing
  const none = await H.search({ proposalId: "0xabc", currentDir: cur, proposedDir: prop, template: "", model: "m", attempts: 2, llm: async () => "all looks fine to me", run });
  assert.equal(none.found, false);
});

test("reviewWithProof: a confirmed proof clears the TESTS bit with evidence = proofHash; a tampered package confirms nothing", async () => {
  const cur = fs.mkdtempSync(path.join(os.tmpdir(), "c-")), prop = fs.mkdtempSync(path.join(os.tmpdir(), "p-"));
  const run = async ({ dir }) => (dir === cur ? { ok: true, failures: [], passes: ["T.t"], compileError: false } : { ok: false, failures: ["T.t"], passes: [], compileError: false });
  const ev = await H.evaluate({ proposalId: "0xAB", source: "contract T {}", currentDir: cur, proposedDir: prop, run });
  const pkg = { proposalId: "0xAB", proofHash: ev.proofHash, source: "contract T {}" };
  const base = { bits: ALL_PASS, pass: true, evidence: [], evidenceHash: ethers.ZeroHash };
  const ok = await H.reviewWithProof(base, pkg, { currentDir: cur, proposedDir: prop, run });
  assert.equal(ok.confirmed, true);
  assert.equal(ok.bits, ALL_PASS & ~(1 << BIT.TESTS));
  assert.equal(ok.evidenceHash, ev.proofHash);
  const bad = await H.reviewWithProof(base, { ...pkg, source: "contract T { /* edited */ }" }, { currentDir: cur, proposedDir: prop, run });
  assert.equal(bad.confirmed, false);
  assert.equal(bad.bits, ALL_PASS);
});

test("approval gate: hunt_submit always asks the owner page, hunt_search is local-only", async () => {
  const gate = { rt: { env: {}, chain: async () => { throw new Error("offline"); } } };
  const s = await govClassify(gate, "governance_hunt_submit", { proposal_id: "0xabc", package: "/nope.json" });
  assert.equal(s.owner, "if_set");
  assert.match(s.title, /bounty-hunter proof/);
  assert.equal(await govClassify(gate, "governance_hunt_search", { proposal_id: "0xabc" }), null);
});

test("real forge: a subtle leak (a/1000 extra on withdraw) is a proof; the current code passes it", { skip: HUNTER_SANDBOX, timeout: 600000 }, async () => {
  const cur = tree(GOOD), prop = tree(BUGGY);
  assert.match(H.sourceDiff(cur, prop), /a\/1000/);
  const ev = await H.evaluate({ proposalId: "0xfeed", source: TEST, currentDir: cur, proposedDir: prop });
  assert.equal(ev.valid, true, ev.why);
  assert.equal(ev.current.ok, true);
  assert.deepEqual(ev.proposed.failures, ["HunterProof.test_vaultStaysSolvent()"]);
  // never leaves the candidate behind in either tree
  assert.equal(fs.existsSync(path.join(cur, "test/hunt/HunterProof.t.sol")), false);
});
