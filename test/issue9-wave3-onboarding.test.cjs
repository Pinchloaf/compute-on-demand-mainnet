"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const RELAY = "/dns4/ark-workstation.tail635da0.ts.net/tcp/8443/wss/p2p/12D3KooWM2dGCJi6s7XqL1fkHi3hynprp92EpqYwQH7oC7auZ6XP";

test("Base mainnet chain.json includes the live WSS bootstrap relay", () => {
  const chain = JSON.parse(fs.readFileSync(path.join(ROOT, "networks/base/chain.json"), "utf8"));
  assert.ok(Array.isArray(chain.bootstrap) && chain.bootstrap.length > 0);
  assert.ok(chain.bootstrap.includes(RELAY));
});

test("buyer payment flow approves the escrow before a gasless-to-self-pay fallback", () => {
  const buyer = fs.readFileSync(path.join(ROOT, "node/src/buyer.js"), "utf8");
  const gas = fs.readFileSync(path.join(ROOT, "node/src/gas.js"), "utf8");
  assert.match(buyer, /maySelfPayGas/);
  assert.match(buyer, /if \(await this\.maySelfPayGas\(\)\) \{\s*await this\.wallet\.ensureAllowance/);
  assert.match(gas, /relayOrSelf\("createJobWithSig"/);
  assert.match(gas, /relayOrSelf\("openSessionWithSig"/);
});

test("docs scroll offset is not doubled and dashboard zero-provider bars have no minimum width", () => {
  const docs = fs.readFileSync(path.join(ROOT, "docs/index.html"), "utf8");
  assert.match(docs, /scroll-padding-top/);
  assert.doesNotMatch(docs, /scroll-margin-top/);
  const css = fs.readFileSync(path.join(ROOT, "node/src/dashboard/style.css"), "utf8");
  assert.match(css, /min-width:0/);
  assert.match(css, /has-providers/);
});
