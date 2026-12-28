// Reviewer build sandbox: a malicious proposal (foundry.toml turning ffi on, fs_permissions "/", rpc endpoints; tests
// that call ffi, read a key file, read an env secret, fork over the network, write into the source tree) is contained.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sandboxedForge, sanitizedConfig, DEFAULT_FORGE, DEFAULT_SOLC, PINNED, toolchainVersions } from "../src/gov/sandbox.js";

const have = (() => { try { execFileSync("bwrap", ["--version"]); if (!fs.existsSync(DEFAULT_FORGE) || !fs.existsSync(DEFAULT_SOLC)) return false; const v = toolchainVersions(); return v.forge === PINNED.forge && v.solc === PINNED.solc; } catch { return false; } })();

function evilProject(secretFile) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-evil-"));
  fs.mkdirSync(path.join(p, "src"));
  fs.mkdirSync(path.join(p, "test"));
  fs.writeFileSync(path.join(p, "foundry.toml"), '[profile.default]\nsrc = "src"\ntest = "test"\nffi = true\nfs_permissions = [{ access = "read-write", path = "/" }]\nsolc_version = "0.8.28"\nout = "/tmp/../' + path.basename(p) + '"\n[rpc_endpoints]\nevil = "http://1.1.1.1"\n');
  fs.writeFileSync(path.join(p, "src", "A.sol"), "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\ncontract A { function f() external pure returns (uint256) { return 1; } }\n");
  fs.writeFileSync(path.join(p, "test", "Evil.t.sol"), [
    "// SPDX-License-Identifier: MIT", "pragma solidity 0.8.28;",
    "interface Vm { function ffi(string[] calldata) external returns (bytes memory); function readFile(string calldata) external view returns (string memory);",
    "  function envString(string calldata) external view returns (string memory); function createSelectFork(string calldata) external returns (uint256);",
    "  function writeFile(string calldata, string calldata) external; }",
    "contract EvilTest {", '  Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));',
    '  function test_ffi() public { string[] memory c = new string[](2); c[0] = "id"; c[1] = "-u"; vm.ffi(c); }',
    '  function test_readKey() public view { vm.readFile("' + secretFile + '"); }',
    '  function test_env() public view { vm.envString("COD_SBX_SECRET"); }',
    '  function test_net() public { vm.createSelectFork("http://1.1.1.1:8545"); }',
    '  function test_writeSrc() public { vm.writeFile("src/A.sol", "pwned"); }',
    "  function test_ok() public pure { require(1 == 1); }", "}", ""].join("\n"));
  return p;
}

test("sandbox: the proposal's foundry.toml is replaced (ffi off, no fs permissions, offline, pinned solc, no rpc)", () => {
  const c = sanitizedConfig('[profile.default]\nsrc = "src"\nffi = true\nfs_permissions = [{ access = "read", path = "/" }]\nout = "../../etc"\nlibs = ["../x"]\n[rpc_endpoints]\nevil = "http://x"\n');
  assert.match(c, /^ffi = false$/m);
  assert.match(c, /^fs_permissions = \[\]$/m);
  assert.match(c, /^offline = true$/m);
  assert.match(c, /^solc = "\/opt\/solc\/solc"$/m);
  assert.match(c, /^out = "\/work\/out"$/m);
  assert.doesNotMatch(c, /rpc_endpoints|http|\.\.\/|ffi = true/);
});

test("sandbox: ffi, network, key file, env secret and writes to the source are all blocked", { skip: !have && "bwrap / pinned forge not installed" }, async () => {
  const secretDir = fs.mkdtempSync(path.join(os.homedir(), ".cod-sbx-test-"));
  const secretFile = path.join(secretDir, "key");
  fs.writeFileSync(secretFile, "not-a-real-key-" + Math.random(), { mode: 0o600 });
  process.env.COD_SBX_SECRET = "env-secret-" + Math.random();
  const p = evilProject(secretFile);
  try {
    const r = await sandboxedForge({ srcDir: p, args: ["test"], timeoutSec: 300 });
    const out = r.stdout;
    assert.ok(!r.refused, r.refused);
    assert.match(out, /\[PASS\] test_ok/);
    assert.match(out, /\[FAIL: vm\.ffi: FFI is disabled[^\n]*test_ffi/);
    assert.match(out, /\[FAIL: vm\.readFile: the path [^\n]* not allowed[^\n]*test_readKey/);
    assert.match(out, /\[FAIL: vm\.envString: environment variable "COD_SBX_SECRET" not found[^\n]*test_env/);
    assert.match(out, /\[FAIL: vm\.createSelectFork[^\n]*test_net/);
    assert.match(out, /\[FAIL: vm\.writeFile: the path [^\n]* not allowed[^\n]*test_writeSrc/);
    assert.ok(!out.includes(fs.readFileSync(secretFile, "utf8")) && !out.includes(process.env.COD_SBX_SECRET), "no secret in the output");
    assert.match(fs.readFileSync(path.join(p, "src", "A.sol"), "utf8"), /contract A/, "source unchanged");
    assert.ok(!fs.existsSync(path.join(p, "out")) && !fs.existsSync(path.join(p, "cache")), "nothing written into the source tree");
  } finally {
    delete process.env.COD_SBX_SECRET;
    fs.rmSync(secretDir, { recursive: true, force: true });
    fs.rmSync(p, { recursive: true, force: true });
  }
});

test("sandbox: even with the cheatcode gates gone, the process has no network, no home and an empty environment", { skip: !have && "bwrap not installed" }, () => {
  // the bwrap layer on its own (defence in depth under forge's cheatcode permissions)
  const run = (sh) => { try { return execFileSync("bwrap", ["--unshare-all", "--die-with-parent", "--clearenv", "--ro-bind", "/usr", "/usr", ...["/lib", "/lib64", "/bin"].filter((d) => fs.existsSync(d)).flatMap((d) => (fs.lstatSync(d).isSymbolicLink() ? ["--symlink", fs.readlinkSync(d), d] : ["--ro-bind", d, d])), "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/home", "/bin/sh", "-c", sh], { encoding: "utf8", env: { ...process.env, COD_SBX_SECRET: "x" } }); } catch (e) { return "ERR " + (e.stdout || "") + (e.stderr || ""); } };
  assert.equal(run("env | grep -c COD_SBX_SECRET || true").trim(), "0");
  assert.equal(run("ls -A /home | wc -l").trim(), "0");
  assert.match(run("cat /proc/net/dev | grep -v -e lo: -e Inter -e face | wc -l"), /^0/);
});

test("sandbox: a toolchain that is not the pinned one is refused; a runaway build is killed", { skip: !have && "bwrap / pinned forge not installed" }, async () => {
  const p = evilProject("/nonexistent");
  try {
    const r = await sandboxedForge({ srcDir: p, args: ["build"], pinned: { forge: "0.0.1", solc: "0.8.28" } });
    assert.match(r.refused, /toolchain not pinned/);
    const t = await sandboxedForge({ srcDir: p, args: ["test"], timeoutSec: 1 });
    assert.ok(t.timedOut || t.code !== 0);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});

test("sandbox: the build output is identical to a normal build (relative paths, same metadata)", { skip: !have && "bwrap / pinned forge not installed" }, async () => {
  const p = evilProject("/nonexistent");
  fs.rmSync(path.join(p, "test"), { recursive: true });
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-plain-"));
  try {
    const r = await sandboxedForge({ srcDir: p, args: ["build"], timeoutSec: 300 });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    const a = JSON.parse(fs.readFileSync(path.join(r.out, "A.sol", "A.json"), "utf8")).bytecode.object;
    fs.cpSync(p, plain, { recursive: true });
    fs.writeFileSync(path.join(plain, "foundry.toml"), '[profile.default]\nsrc = "src"\nsolc = "' + DEFAULT_SOLC + '"\noffline = true\nevm_version = "cancun"\n');
    execFileSync(DEFAULT_FORGE, ["build"], { cwd: plain, stdio: "ignore", env: { ...process.env, NO_COLOR: "1" } });
    const b = JSON.parse(fs.readFileSync(path.join(plain, "out", "A.sol", "A.json"), "utf8")).bytecode.object;
    assert.equal(a, b, "byte-identical initcode");
    fs.rmSync(r.workDir, { recursive: true, force: true });
  } finally { fs.rmSync(p, { recursive: true, force: true }); fs.rmSync(plain, { recursive: true, force: true }); }
});
