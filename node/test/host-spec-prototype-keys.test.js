import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPricing, normalizeHostSpec } from '../src/shared.js';

const P = loadPricing();
const prototypeKeys = ['toString', 'constructor', 'hasOwnProperty', '__proto__'];

test('normalizeHostSpec rejects prototype keys as image names', () => {
  for (const image of prototypeKeys) {
    assert.throws(
      () => normalizeHostSpec({ image }, P),
      /image must be one of/,
      `image ${image} must be rejected`,
    );
  }
});

test('normalizeHostSpec rejects prototype keys as network policies', () => {
  const image = Object.keys(P.images)[0];
  for (const network of prototypeKeys) {
    assert.throws(
      () => normalizeHostSpec({ image, network }, P),
      /bad network policy/,
      `network ${network} must be rejected`,
    );
  }
});

test('normalizeHostSpec still accepts a listed image and network policy', () => {
  const image = Object.keys(P.images)[0];
  const spec = normalizeHostSpec({ image }, P);
  assert.equal(spec.image, image);
  assert.ok(Object.hasOwn(P.networkPolicies, spec.network));
});
