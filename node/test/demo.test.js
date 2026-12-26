import test from "node:test";
import assert from "node:assert";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
test("decentralized e2e demo passes (anvil + libp2p, no hub)", { timeout: 200000, skip: NEEDS_CHAIN }, () => {
  const out = execFileSync(process.execPath, [path.join(here, "..", "scripts", "demo.js")], { encoding: "utf8", timeout: 180000, env: { ...process.env, FOUNDRY_BIN: path.dirname(ANVIL) } });
  assert.match(out, /P2P DEMO PASSED/);
});
