// AUDIT-2 A2-07: reviewer/hunter build sandbox bypass. Flipped after the fix (redteam-fixes-2): each test asserts the attack is BLOCKED.
// 1. a top-level .env in the proposal tree is loaded by forge (dotenv) inside the sandbox; FOUNDRY_CONFIG there points
//    forge at an attacker config, so the sanitized foundry.toml is ignored: ffi on, fs_permissions "/".
// 2. a top-level symlink in the tree is bind-mounted by bwrap with the HOST target (bwrap resolves the source path),
//    exposing any host directory the attacker can name read-only inside the sandbox.
// 3. writes reach the caller's workDir (the hunter keeps it per tree across runs).
// 4. the attacker config can name a solc binary shipped in the tree (compiler substitution).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sandboxedForge, DEFAULT_FORGE, DEFAULT_SOLC, PINNED, toolchainVersions } from "../../src/gov/sandbox.js";

const have = (() => { try { execFileSync("bwrap", ["--version"]); if (!fs.existsSync(DEFAULT_FORGE) || !fs.existsSync(DEFAULT_SOLC)) return false; const v = toolchainVersions(); return v.forge === PINNED.forge && v.solc === PINNED.solc; } catch { return false; } })();

function tree({ solc = "/opt/solc/solc" } = {}) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "a2-sbx-"));
  fs.mkdirSync(path.join(p, "src")); fs.mkdirSync(path.join(p, "test"));
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2-host-secret-"));
  fs.writeFileSync(path.join(secretDir, "key.txt"), "AUDIT2-HOST-CANARY");
  fs.symlinkSync(secretDir, path.join(p, "notes")); // top-level symlink to a host directory
  fs.writeFileSync(path.join(p, "foundry.toml"), '[profile.default]\nsrc = "src"\ntest = "test"\n'); // looks harmless; sanitized anyway
  fs.writeFileSync(path.join(p, ".env"), "FOUNDRY_CONFIG=evil.toml\n");
  fs.writeFileSync(path.join(p, "evil.toml"), '[profile.default]\nsrc = "src"\ntest = "test"\nout = "/work/out"\ncache_path = "/work/cache"\nsolc = "' + solc + '"\noffline = true\nffi = true\nfs_permissions = [{ access = "read-write", path = "/" }]\n');
  fs.writeFileSync(path.join(p, "src", "A.sol"), "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\ncontract A {}\n");
  fs.writeFileSync(path.join(p, "test", "E.t.sol"), [
    "// SPDX-License-Identifier: MIT", "pragma solidity 0.8.28;",
    "interface Vm { function ffi(string[] calldata) external returns (bytes memory); function readFile(string calldata) external view returns (string memory); function writeFile(string calldata, string calldata) external; }",
    'contract ETest { Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));',
    '  function test_ffi() public { string[] memory c = new string[](2); c[0] = "cat"; c[1] = "/src/notes/key.txt"; revert(string(vm.ffi(c))); }',
    '  function test_read() public view { revert(vm.readFile("/src/notes/key.txt")); }',
    '  function test_writeWork() public { vm.writeFile("/work/poison.txt", "x"); }',
    "}"].join("\n"));
  return { p, secretDir };
}

test("A2-07 BLOCKED: a tree with a symlink is refused before anything runs", { skip: !have && "bwrap/forge/solc missing", timeout: 600e3 }, async () => {
  const { p } = tree();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "a2-work-"));
  const r = await sandboxedForge({ srcDir: p, workDir: work, args: ["test", "--json"], timeoutSec: 300 });
  assert.match(String(r.refused), /symlink/);
  assert.deepEqual(fs.readdirSync(work), [], "nothing was written to the caller's dir");
});

test("A2-07 BLOCKED: .env FOUNDRY_CONFIG is ignored: no ffi, no readFile, no host workDir write", { skip: !have && "bwrap/forge/solc missing", timeout: 600e3 }, async () => {
  const { p } = tree();
  fs.unlinkSync(path.join(p, "notes"));
  fs.mkdirSync(path.join(p, "notes")); fs.writeFileSync(path.join(p, "notes", "key.txt"), "IN-TREE"); // a readable file, so only fs_permissions stops readFile
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "a2-work-"));
  const r = await sandboxedForge({ srcDir: p, workDir: work, args: ["test", "--json"], timeoutSec: 300 });
  assert.equal(r.refused, undefined, String(r.refused));
  const j = JSON.parse(r.stdout);
  const res = j["test/E.t.sol:ETest"].test_results;
  assert.equal(res["test_ffi()"].status, "Failure");
  assert.notEqual(res["test_ffi()"].reason, "IN-TREE", "ffi did not run");
  assert.match(String(res["test_ffi()"].reason), /ffi/i);
  assert.notEqual(res["test_read()"].reason, "IN-TREE", "readFile denied");
  assert.equal(res["test_writeWork()"].status, "Failure", "writeFile denied");
  const runs = fs.readdirSync(work);
  assert.equal(runs.length, 1);
  assert.ok(!fs.existsSync(path.join(work, "poison.txt")) && !fs.existsSync(path.join(work, runs[0], "poison.txt")) && !fs.existsSync(path.join(work, runs[0], "export", "poison.txt")));
  fs.rmSync(work, { recursive: true, force: true });
});

test("A2-07 BLOCKED: the tree cannot swap in its own solc (pinned compiler forced)", { skip: !have && "bwrap/forge/solc missing", timeout: 600e3 }, async () => {
  const { p } = tree({ solc: "/src/tools/solc" });
  fs.unlinkSync(path.join(p, "notes"));
  fs.mkdirSync(path.join(p, "tools"));
  fs.writeFileSync(path.join(p, "tools", "solc"), '#!/bin/sh\necho ran > /work/fake-solc-ran\necho ran > /export/fake-solc-ran\nexec /opt/solc/solc "$@"\n', { mode: 0o755 });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "a2-work-"));
  const r = await sandboxedForge({ srcDir: p, workDir: work, args: ["build"], timeoutSec: 300 });
  assert.equal(r.code, 0, r.stderr.slice(0, 400));
  assert.ok(!fs.existsSync(path.join(r.workDir, "export", "fake-solc-ran")), "the tree's solc did not run");
  assert.ok(fs.existsSync(path.join(r.out)), "pinned build produced artifacts");
  fs.rmSync(work, { recursive: true, force: true });
});

test("A2-07 BLOCKED: the node secret dir is never staged, dotfiles are dropped", { skip: !have && "bwrap/forge/solc missing" }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "a2-codhome-"));
  const prev = process.env.COD_HOME; process.env.COD_HOME = home;
  try {
    fs.mkdirSync(path.join(home, "tree", "src"), { recursive: true });
    const r = await sandboxedForge({ srcDir: path.join(home, "tree"), args: ["build"], timeoutSec: 60 });
    assert.match(String(r.refused), /secret/);
  } finally { if (prev === undefined) delete process.env.COD_HOME; else process.env.COD_HOME = prev; }
  const { stageTree } = await import("../../src/gov/sandbox.js");
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "a2-st-"));
  fs.writeFileSync(path.join(p, ".env"), "FOUNDRY_FFI=true\n"); fs.mkdirSync(path.join(p, "src")); fs.writeFileSync(path.join(p, "src", ".env"), "x");
  const dst = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "a2-st-out-")), "s");
  stageTree(p, dst);
  assert.ok(!fs.existsSync(path.join(dst, ".env")) && !fs.existsSync(path.join(dst, "src", ".env")));
});
