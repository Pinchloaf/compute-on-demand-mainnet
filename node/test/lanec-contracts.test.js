// Lane C (contracts) checks that run outside forge: C-13 storage layout of the delegatecall module, C-02 / C-01 sims.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, "..", "..");
const contracts = path.join(repo, "contracts");
const env = { ...process.env, PATH: path.join(os.homedir(), ".foundry", "bin") + path.delimiter + process.env.PATH };
const hasForge = spawnSync("forge", ["--version"], { env }).status === 0;
const check = path.join(contracts, "scripts", "check-storage-layout.mjs");

test("C-13: JobEscrow and EscrowDisputes share EscrowBase's storage layout", { skip: !hasForge && "forge not installed" }, () => {
  const r = spawnSync(process.execPath, [check], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OK: JobEscrow and EscrowDisputes match EscrowBase/);
});

test("C-13: the layout check goes red when a state variable is added to JobEscrow (throwaway copy)", { skip: !hasForge && "forge not installed", timeout: 600_000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cod-layout-"));
  try {
    fs.cpSync(path.join(contracts, "src"), path.join(tmp, "src"), { recursive: true });
    fs.copyFileSync(path.join(contracts, "foundry.toml"), path.join(tmp, "foundry.toml"));
    const f = path.join(tmp, "src", "JobEscrow.sol");
    const s = fs.readFileSync(f, "utf8");
    const anchor = "address public immutable disputes;";
    assert.ok(s.includes(anchor));
    fs.writeFileSync(f, s.replace(anchor, anchor + "\n    uint256 public strayCounter; // throwaway: must break the layout check"));
    const r = spawnSync(process.execPath, [check, "--root", tmp], { env, encoding: "utf8" });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /JobEscrow slot mismatch .*strayCounter/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- C-02 / C-01 simulations (scripts/sim/draw-sybil.mjs)
const sim = await import(path.join(repo, "scripts", "sim", "draw-sybil.mjs"));

test("C-02 baseline: without the guard a 3-wallet honest pool is capturable once wallets can be added freely (verifierMinAge 0)", () => {
  const evs = [1, 2, 3, 4, 5].map((k) => sim.attackerEV(3, k));
  assert.ok(evs.some((e) => e > 0), "the pre-fix deploy (h = 3, min age 0) must show a profitable attack: " + evs.join(", "));
});

test("C-02 with the D1 launch guard (honest arbiter): attacker EV < 0 for every pool and every attacker share", () => {
  for (const r of sim.launchTable()) assert.ok(r.guard < 0, "h=" + r.h + " k=" + r.k + ": " + r.guard);
});

test("C-02 without the guard: EV < 0 for every honest pool >= 5 at attacker share <= 30%, break-even about 34%", () => {
  for (const r of sim.launchTable()) if (r.h >= 5 && r.share <= 0.3) assert.ok(r.noGuard < 0, "h=" + r.h + " k=" + r.k);
  const be = sim.breakEvenShare();
  assert.ok(be > 0.3 && be < 0.36, String(be));
});

test("C-02: the Monte-Carlo game agrees with the closed form", () => {
  for (const [h, k, d] of [[3, 2, 0], [5, 3, 0], [3, 3, 1], [10, 4, 0.5]]) {
    const a = sim.attackerEV(h, k, { d }), m = sim.attackerEVmc(h, k, { d, runs: 200000, seed: h * 31 + k });
    assert.ok(Math.abs(a - m) < 0.01, h + "/" + k + "/" + d + ": " + a + " vs " + m);
  }
});

test("C-01: at attacker share <= 30% no bribe below A buys a false first verdict (V1 needs more than A; the briber can pay less)", () => {
  for (const p of [0.1, 0.2, 0.3]) {
    const x = sim.bribe(p);
    assert.ok(x.v1Needs > 1, p + ": V1 needs " + x.v1Needs);
    assert.ok(!x.feasible, p + ": a bribe is feasible");
    assert.ok(!sim.bribe(p, { d: 0.5 }).feasible);
  }
  assert.ok(sim.bribe(0.4).feasible, "above 30% without the guard a bribe is feasible (documented)");
  assert.ok(sim.bribe(0).panelFeasible, "no guard: the p + epsilon panel bribe (V1 + agreeing V2) costs no slash risk");
  assert.ok(!sim.bribe(0, { d: 0.5 }).panelFeasible && !sim.bribe(0.5, { d: 0.5 }).feasible, "guard d >= 0.5: neither is worth it");
});
