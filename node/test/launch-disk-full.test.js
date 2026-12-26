// Launch L-13 (chaos C9, provider state dir on a full tmpfs): libp2p could not store a new peer (ENOSPC), so every accept
// failed to send while offers kept going out and buyers kept wasting bids on it. Offers now pause until the disk has room.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProviderNode } from "../src/provider.js";

test("provider pauses offers while its disk is full and resumes when space is back", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-l13-"));
  const logs = [];
  let published = 0;
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, { name: "t", log: (l) => logs.push(l), workerEnv: { COD_WORKER_HOME: home }, p2p: { publish: async () => { published++; } }, caps: async () => { throw new Error("announce went past the disk check"); } });
  const enospc = Object.assign(new Error("PutFailedError"), { cause: Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }) });
  assert.equal(p.diskFull(new Error("ECONNRESET")), false);
  assert.equal(p.diskFull(enospc), true);
  assert.ok(logs.some((l) => /disk .* is full .*offers are paused/.test(l)));
  const orig = fs.writeFileSync;
  fs.writeFileSync = () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };
  try { await p.announce(); } finally { fs.writeFileSync = orig; }
  assert.equal(published, 0, "no offer while the disk is full");
  await assert.rejects(p.announce(), /went past the disk check/); // room again -> normal announce path
  assert.ok(logs.some((l) => /offers resumed/.test(l)));
  assert.equal(p.diskFullAt, 0);
  fs.rmSync(home, { recursive: true, force: true });
});
