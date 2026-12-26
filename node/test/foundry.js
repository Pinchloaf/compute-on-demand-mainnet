// Locate Foundry (anvil / forge) for tests that need a local chain. On a machine without Foundry those
// tests are skipped (with the reason) instead of failing or hanging. FOUNDRY_BIN, ~/.foundry/bin or PATH.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTRACTS_DIR } from "../src/chain.js";

export function foundryBin(name) {
  const dirs = [process.env.FOUNDRY_BIN, path.join(os.homedir(), ".foundry", "bin"), ...String(process.env.PATH || "").split(path.delimiter)].filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const d of dirs) for (const e of exts) {
    const f = path.join(d, name + e);
    try {
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}
export const ANVIL = foundryBin("anvil");
export const FORGE = foundryBin("forge");
const built = ["JobEscrow", "QualityRatings"].every((n) => fs.existsSync(path.join(CONTRACTS_DIR, "artifacts", `${n}.sol`, `${n}.json`)));
/** node:test `skip` value: false when anvil is available, else the reason. */
export const NEEDS_ANVIL = ANVIL ? false : "anvil (Foundry) not found: install Foundry or set FOUNDRY_BIN";
/** Deploying needs anvil and compiled contracts (or forge to build them). */
export const NEEDS_CHAIN = NEEDS_ANVIL || (built || FORGE ? false : "contracts not built and forge not found: install Foundry or set FOUNDRY_BIN");
