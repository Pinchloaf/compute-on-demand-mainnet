"use strict";
// Regression (issue #9): a user object {"__rawInt":"..."} was mistaken for
// canonicalizeJson's internal big-int sentinel, so its value was emitted raw
// (unquoted) and sibling keys were dropped. Sentinels are now WeakMap keys
// that parsed JSON can never forge.
const test = require("node:test");
const assert = require("node:assert/strict");
const { cpuTask } = require("../worker/lib/jobs.cjs");
const S = require("../hub/lib/safety.cjs");

const canonicalize = [
  ["worker", (input) => cpuTask("json_canonicalize", input).json],
  ["hub", (input) => S.cpuTask("json_canonicalize", input).json],
];

for (const [name, canon] of canonicalize) {
  test(name + ": user __rawInt object is data, not a raw-int sentinel", () => {
    assert.equal(canon('{"__rawInt":"123","a":1}'), '{"__rawInt":"123","a":1}');
    assert.equal(canon('{"__rawInt":"1,\\"x\\":2"}'), '{"__rawInt":"1,\\"x\\":2"}');
  });
  test(name + ": big integers still survive canonicalization", () => {
    assert.equal(canon('{"b":9007199254740993,"a":1}'), '{"a":1,"b":9007199254740993}');
  });
}
