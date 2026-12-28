// AUDIT-3 A3-02: forge inline config ("/// forge-config:") overrides the sandbox's forced FOUNDRY_FS_PERMISSIONS and
// gas/memory limits per test. A proposal test can then read every file mounted in the sandbox and write without bound
// into /export, the HOST export dir bound read-write while forge runs (outside every sized tmpfs).
// A3-11 (Info): stageTree checks lstat() but follows hardlinks: a hardlinked file whose target is in a secret root is copied.
// Flipped by redteam-fixes-3: both attacks are BLOCKED.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sandboxedForge, stageTree, readArtifacts, sandboxArgv, DEFAULT_FORGE, DEFAULT_SOLC, PINNED, toolchainVersions } from "../../src/gov/sandbox.js";

const have = (() => { try { execFileSync("bwrap", ["--version"]); if (!fs.existsSync(DEFAULT_FORGE) || !fs.existsSync(DEFAULT_SOLC)) return false; const v = toolchainVersions(); return v.forge === PINNED.forge && v.solc === PINNED.solc; } catch { return false; } })();
const MB = 1024 * 1024;

function tree() {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "a3-sbx-"));
  fs.mkdirSync(path.join(p, "src")); fs.mkdirSync(path.join(p, "test"));
  fs.writeFileSync(path.join(p, "foundry.toml"), '[profile.default]\nsrc = "src"\n');
  fs.writeFileSync(path.join(p, "src", "A.sol"), "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\ncontract A {}\n");
  fs.writeFileSync(path.join(p, "test", "W.t.sol"), [
    "// SPDX-License-Identifier: MIT", "pragma solidity 0.8.28;",
    "interface Vm { function writeFile(string calldata, string calldata) external; function readFile(string calldata) external view returns (string memory); function toString(uint256) external pure returns (string memory); }",
    'contract W { Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));',
    '  /// forge-config: default.fs_permissions = [{ access = "read-write", path = "/"}]',
    "  /// forge-config: default.gas_limit = 18446744073709551615",
    "  /// forge-config: default.memory_limit = 4294967296",
    "  function test_fill() public { string memory s = string(new bytes(8 * 1024 * 1024)); for (uint i; i < 6; ++i) vm.writeFile(string.concat(\"/export/f\", vm.toString(i)), s); }",
    '  /// forge-config: default.fs_permissions = [{ access = "read", path = "/"}]',
    '  function test_read() public view { revert(vm.readFile("/proc/self/mountinfo")); }',
    "}"].join("\n"));
  return p;
}

test("A3-02 BLOCKED: inline forge-config beyond fuzz/invariant runs/depth refuses the tree", { skip: !have && "bwrap/forge/solc missing", timeout: 600e3 }, async () => {
  const p = tree();
  try {
    const r = await sandboxedForge({ srcDir: p, args: ["test", "-vv"], timeoutSec: 300 });
    assert.match(String(r.refused), /inline forge-config/);
    // a forge-config hidden in a block comment or after other text is refused too
    fs.writeFileSync(path.join(p, "test", "W.t.sol"), "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\ncontract W { /** forge-config: default.fs_permissions = [] */ function test_x() public {} }\n");
    assert.match(String((await sandboxedForge({ srcDir: p, args: ["build"], timeoutSec: 60 })).refused), /inline forge-config/);
    // the allowed forms (our own fuzz/invariant tuning) still run
    fs.writeFileSync(path.join(p, "test", "W.t.sol"), "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\ncontract W {\n    /// forge-config: default.fuzz.runs = 10\n    function testFuzz_x(uint256) public {}\n}\n");
    const ok = await sandboxedForge({ srcDir: p, args: ["test"], timeoutSec: 300 });
    assert.equal(ok.refused, undefined, String(ok.refused));
    assert.equal(ok.code, 0, ok.stderr.slice(0, 400));
    assert.ok(fs.existsSync(path.join(ok.out, "W.t.sol", "W.json")), "artifacts streamed out after forge exited");
    fs.rmSync(ok.workDir, { recursive: true, force: true });
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});

test("A3-02 BLOCKED: no host directory is mounted writable while forge runs; the artifact stream is validated and capped", () => {
  const argv = sandboxArgv({ stage: "/tmp/x", args: ["build"] });
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--bind" || argv[i] === "--bind-try") assert.fail("writable host bind: " + argv[i + 1]);
  const hdr = (name, size, type = "0") => { const h = Buffer.alloc(512); h.write(name, 0); h.write(size.toString(8).padStart(11, "0"), 124); h.write(type, 156); h.write("ustar", 257); return h; };
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "a3-art-"));
  try {
    assert.throws(() => readArtifacts(Buffer.concat([hdr("out/../../evil", 0), Buffer.alloc(1024)]), dest), /refused entry/);
    assert.throws(() => readArtifacts(Buffer.concat([hdr("out/link", 0, "2"), Buffer.alloc(1024)]), dest), /entry type/);
    assert.throws(() => readArtifacts(Buffer.concat([hdr("out/big.json", 5 * MB), Buffer.alloc(5 * MB), Buffer.alloc(1024)]), dest, { artifactMB: 1, artifactFiles: 10 }), /size cap/);
    readArtifacts(Buffer.concat([hdr("out/A.sol/", 0, "5"), hdr("out/A.sol/A.json", 2), Buffer.from("{}"), Buffer.alloc(510), Buffer.alloc(1024)]), dest);
    assert.equal(fs.readFileSync(path.join(dest, "out", "A.sol", "A.json"), "utf8"), "{}");
  } finally { fs.rmSync(dest, { recursive: true, force: true }); }
});

test("A3-11 BLOCKED: a hardlinked file refuses the tree", () => {
  const secret = fs.mkdtempSync(path.join(os.tmpdir(), "a3-codhome-"));
  fs.writeFileSync(path.join(secret, "wallet-unlock.secret"), "AUDIT3-CANARY");
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "a3-tree-"));
  fs.mkdirSync(path.join(p, "src"));
  fs.linkSync(path.join(secret, "wallet-unlock.secret"), path.join(p, "src", "notes.txt"));
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "a3-stage-"));
  try {
    assert.throws(() => stageTree(p, path.join(dest, "s")), /hardlink/);
    assert.ok(!fs.existsSync(path.join(dest, "s", "src", "notes.txt")));
  } finally { for (const d of [secret, p, dest]) fs.rmSync(d, { recursive: true, force: true }); }
});
