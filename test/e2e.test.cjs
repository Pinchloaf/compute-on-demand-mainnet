"use strict";
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

test("end-to-end demo passes (mock backends, mock x402, two workers)", { timeout: 120000 }, () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "demo.cjs")], { encoding: "utf8", timeout: 110000 });
  assert.match(out, /DEMO PASSED/);
});

test("agent hosting demo passes (HTTP + MCP + worker daemon, mock container runtime)", { timeout: 90000 }, () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "hosting-demo.cjs")], { encoding: "utf8", timeout: 80000 });
  assert.match(out, /HOSTING DEMO PASSED/);
});
