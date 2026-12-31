"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../hub/lib/safety.cjs");
const J = require("../worker/lib/jobs.cjs");

test("json_canonicalize marker does not collide with user strings (issue #9)", () => {
  const input = '{"a":"\\u0000INT0\\u0000","b":9007199254740993}';
  const expected = '{"a":"\\u0000INT0\\u0000","b":9007199254740993}';
  assert.equal(S.cpuTask("json_canonicalize", input).json, expected);
  assert.equal(J.cpuTask("json_canonicalize", input).json, expected);
});
