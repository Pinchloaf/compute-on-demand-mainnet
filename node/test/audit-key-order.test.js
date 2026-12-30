import test from "node:test";
import assert from "node:assert/strict";
import { deepCheck } from "../src/audit.js";

// text_stats("a b") recomputes to { chars: 3, words: 2, lines: 1 }. JSON object key
// order is not significant, so the same value in another order must pass.
test("deep audit ignores JSON key order in a cpu result", () => {
  const r = deepCheck("run_cpu_task", { task: "text_stats", input: "a b" }, { value: { lines: 1, words: 2, chars: 3 } });
  assert.equal(r.ok, true, r.reason);
});

test("deep audit still rejects a wrong value", () => {
  const r = deepCheck("run_cpu_task", { task: "text_stats", input: "a b" }, { value: { lines: 1, words: 2, chars: 4 } });
  assert.equal(r.ok, false);
});











