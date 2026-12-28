"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-wave3-"));

test("rowlog loops on short writes and does not replace a good summary with a truncated file", async () => {
  const { appendRow, writeAtomic } = await import("../scripts/soak/rowlog.mjs");
  const d = tmp();
  const j = path.join(d, "status.json"), c = path.join(d, "rows.csv");
  const prev = '{"ok":true}';
  const next = JSON.stringify({ done: true, samples: 30, minutes: 10 });
  fs.writeFileSync(j, prev);
  const orig = fs.writeSync;
  try {
    fs.writeSync = (fd, buf, offset, length) => orig.call(fs, fd, buf, offset, Math.min(length ?? (Buffer.isBuffer(buf) ? buf.length : Buffer.byteLength(String(buf))), 7));
    writeAtomic(j, next);
    appendRow(c, "2026-12-28T12:00:00Z,2,done,completed");
    assert.equal(fs.readFileSync(j, "utf8"), next);
    assert.equal(fs.readFileSync(c, "utf8"), "2026-12-28T12:00:00Z,2,done,completed\n");
    fs.writeSync = () => 0;
    assert.throws(() => writeAtomic(j, JSON.stringify({ replaced: true })));
    assert.equal(fs.readFileSync(j, "utf8"), next);
    assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    fs.writeSync = orig;
  }
});

test("CLI usage lists enable and README contract-test count matches the 149-test suite", () => {
  const cli = spawnSync(process.execPath, [path.join(ROOT, "node/src/easy/cli.js")], { encoding: "utf8" });
  assert.match(cli.stdout, /enable/);
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /149 contract tests/);
  assert.doesNotMatch(readme, /18 contract tests/);
});
