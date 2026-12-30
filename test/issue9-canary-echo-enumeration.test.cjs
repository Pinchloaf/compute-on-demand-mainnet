"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { checkCanary } = require("../hub/lib/canary.cjs");

const expect = { kind: "echo", code: "amber-1234" };

test("llm_chat echo canary accepts a short exact echo", () => {
  assert.equal(checkCanary("llm_chat", expect, { text: "amber-1234" }).ok, true);
});

test("llm_chat echo canary rejects replies enumerating code tokens", () => {
  const text = "amber-1234 basil-1234 cedar-1234 delta-1234";
  assert.equal(checkCanary("llm_chat", expect, { text }).ok, false);
});

test("llm_chat echo canary rejects over-long replies", () => {
  const text = "amber-1234 " + "x".repeat(300);
  assert.equal(checkCanary("llm_chat", expect, { text }).ok, false);
});

