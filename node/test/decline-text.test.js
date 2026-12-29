import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Buyer } from "../src/buyer.js";
import { readableDeclines, printReadable, declineText } from "../src/decline-text.js";

test("buyer sees declined jobs in plain words in MCP and CLI output", (t) => {
  const b = Object.create(Buyer.prototype);
  b.book = { quote: () => ({}) };
  const gas = "host can't pay gas to submit results right now; another host will be tried";
  const low = "this job pays less than the host's gas cost to submit the result; raise max price";
  for (const [code, text] of [["no_gas", gas], ["below_gas_cost", low]]) {
    const raw = b.unfilled({ bidId: "b", maxPriceUsd: 1, declines: [{ peerId: "p", reason: code }] }, "run_cpu_task", {}, false);
    const shown = readableDeclines({ ...raw, result: { reason: "no_gas" } });
    assert.ok(shown.reason.includes(text), shown.reason);
    assert.equal(shown.declines[0].reason, text);
    assert.equal(shown.declines[0].code, code);
    assert.equal(shown.result.reason, "no_gas", "delivered content is unchanged");
    assert.equal(raw.declines[0].reason, code, "internal result keeps its code");
    const out = [];
    const mock = t.mock.method(console, "log", (s) => out.push(s));
    printReadable(raw);
    mock.mock.restore();
    assert.equal(JSON.parse(out[0]).declines[0].reason, text);
    assert.ok(declineText("No provider accepted: host: " + code).includes(text));
  }
  const src = (f) => fs.readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
  assert.ok(src("mcp.js").includes("const out = readableDeclines(withFundingHint"));
  assert.ok(src("cli.js").includes("const print = printReadable"));
  assert.ok(src("easy/cli.js").includes("const print = printReadable"));
});
