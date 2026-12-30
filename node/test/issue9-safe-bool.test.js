import test from "node:test";
import assert from "node:assert/strict";
import { encodeOp } from "../scripts/safe.mjs";

// Issue #9: encodeOp mapped any bool arg other than exactly "true" to false,
// so a typo like "ture" or "yes" silently encoded the opposite of the
// intended Safe owner operation (e.g. setPaused).
test("encodeOp encodes exact true/false bool args", () => {
  const on = encodeOp("registry", "setPaused", "true");
  const off = encodeOp("registry", "setPaused", "false");
  assert.notEqual(on, off);
  assert.ok(on.endsWith("01"));
  assert.ok(off.endsWith("00"));
});

test("encodeOp rejects invalid bool args instead of encoding false", () => {
  for (const bad of ["yes", "1", "True", "TRUE", "ture", "on"]) {
    assert.throws(
      () => encodeOp("registry", "setPaused", bad),
      /must be true or false/,
      bad,
    );
  }
});
