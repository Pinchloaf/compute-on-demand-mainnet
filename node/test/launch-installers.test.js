// Launch L-15 (ops review): installers ran `npm ci` with lifecycle scripts enabled, so one compromised dependency release
// (Shai-Hulud style postinstall) would run on every provider PC at install/update. No locked package needs an install script.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const root = new URL("../../", import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), "utf8");

test("installers never run npm lifecycle scripts; the lockfile has no package that needs one", () => {
  for (const f of ["node/windows/start-node.ps1", "deploy/relay/install.sh"]) {
    const calls = read(f).split("\n").filter((l) => !/^\s*(#|\d+\.)/.test(l)).join("\n").match(/(&|\(cd [^&]*&&) npm (ci|install)\b[^\n;)}]*/g) || [];
    assert.ok(calls.length, f);
    for (const c of calls) assert.match(c, /--ignore-scripts/, `${f}: ${c}`);
  }
  assert.ok(!/"hasInstallScript": true/.test(read("node/package-lock.json")));
});
