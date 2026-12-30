'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const hub = require('../hub/lib/safety.cjs');
const worker = require('../worker/lib/jobs.cjs');

function canon(mod, json) {
  return mod.cpuTask('json_canonicalize', { json }).json;
}

test('hub preserves overflow exponent instead of null', () => {
  assert.equal(canon(hub, '{"x":1e400}'), '{"x":1e400}');
});

test('worker preserves overflow exponent instead of null', () => {
  assert.equal(canon(worker, '{"x":1e400}'), '{"x":1e400}');
});

test('negative and nested overflow numbers are preserved', () => {
  assert.equal(canon(hub, '{"b":[-1e400,2],"a":1}'), '{"a":1,"b":[-1e400,2]}');
  assert.equal(canon(worker, '{"b":[-1e400,2],"a":1}'), '{"a":1,"b":[-1e400,2]}');
});

test('ordinary and big integers are unchanged', () => {
  assert.equal(canon(hub, '{"x":12345678901234567890,"y":1.5}'), '{"x":12345678901234567890,"y":1.5}');
  assert.equal(canon(worker, '{"x":12345678901234567890,"y":1.5}'), '{"x":12345678901234567890,"y":1.5}');
});
