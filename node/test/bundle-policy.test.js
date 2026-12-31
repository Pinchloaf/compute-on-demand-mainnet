// Offline examples for the proposed node policy in #16. Run from the repo root
// with node --test node/test/bundle-policy.test.js. No network, clock or wallet.
// This is a reference model. Replace quote() and settle() with the node's
// implementation when it lands. Keep the inputs and expected results below.
//
// Admission table (all amounts in micro-USDC, times in seconds)
// Case                             Net before gas    Gas      Decision
// 5 x 5000                             24500         20000    accept
// 1 expires at acceptance              19600         20000    refill
// 1 replacement arrives                24500         20000    accept
// 4 x 5103, tip rounded per task       20000         20001    refill
// 4 x 5103, exactly covers gas         20000         20000    accept
// 5 x 5000, gas rises                  24500         24501    refill
//
// Execution table (one accepted job, ordered tasks A B C D E)
// Case                            Commits  Payouts  Failures  Requeue
// All finish                          1       1        0      []
// B succeeds on retry                 1       1        0      []
// B and D never finish                0       0        1      [B,D]
// B completes at the deadline         0       0        1      [B]

import test from "node:test";
import assert from "node:assert/strict";

// Same 2% tip rounded up as node/src/gas-cost.js netPayout.
// Keep this fixture runnable even without the node's npm dependencies.
function net(amount) {
  return amount - (amount * 2n + 99n) / 100n;
}

// Candidates are independent tasks of one kind. Re-quote before acceptance,
// preserving queue order and the five-task limit. No substitutions afterwards.
function quote(queue, now, gas) {
  const tasks = queue.filter(t => t.expires > now).slice(0, 5);
  const payout = tasks.reduce((sum, t) => sum + net(t.amount), 0n);
  return {
    ids: tasks.map(t => t.id).join(""),
    payout,
    decision: tasks.length && payout >= gas ? "accept" : "refill",
  };
}

const five = Array.from("ABCDE", id => ({
  id, amount: 5000n, expires: id === "B" ? 10 : 30,
}));
const four = five.slice(0, 4).map(t => ({ ...t, amount: 5103n }));
const refill = [...five, { id: "F", amount: 5000n, expires: 40 }];

for (const [label, queue, now, gas, ids, payout, decision] of [
  ["before expiry", five, 9, 20000n, "ABCDE", 24500n, "accept"],
  ["expires at acceptance", five, 10, 20000n, "ACDE", 19600n, "refill"],
  ["replacement before acceptance", refill, 10, 20000n, "ACDEF", 24500n, "accept"],
  ["one micro short", four, 9, 20001n, "ABCD", 20000n, "refill"],
  ["break-even", four, 9, 20000n, "ABCD", 20000n, "accept"],
  ["gas rises", five, 9, 24501n, "ABCDE", 24500n, "refill"],
  ["one bundle at a time", refill, 9, 20000n, "ABCDE", 24500n, "accept"],
  ["all expired", five, 30, 0n, "", 0n, "refill"],
]) {
  test("quote: " + label, () => {
    assert.deepEqual(quote(queue, now, gas), { ids, payout, decision });
  });
}

test("rounding once would flip the decision by overestimating net by 3", () => {
  const gross = four.reduce((sum, t) => sum + t.amount, 0n);
  assert.equal(net(gross), 20003n);
  assert.equal(quote(four, 9, 20001n).payout, 20000n);
});

// Each task has a trace of local attempts [start, finish, success] on a
// simulated clock starting at acceptance. Independent tasks may overlap. Only completed results
// strictly before the deadline count. No retry may start at the deadline.
function settle(ids, traces, deadline) {
  const attempts = [];
  const unfinished = [];
  for (const id of ids) {
    let done = false;
    for (const [start, finish, ok] of traces[id]) {
      if (start >= deadline) break;
      attempts.push(id);
      if (finish >= deadline) break;
      if (ok) {
        done = true;
        break;
      }
    }
    if (!done) unfinished.push(id);
  }
  // Failure goes to the ordinary refund/dispute path for the entire job.
  // Never publish the successful subset as a partial commit.
  const failed = unfinished.length > 0;
  return {
    attempts: attempts.join(""),
    commits: failed ? [] : [ids],
    payouts: failed ? 0 : 1,
    failedJobs: failed ? 1 : 0,
    requeue: unfinished,
  };
}

const success = [[0, 2, true]];
const retry = [[0, 2, false], [3, 9, true], [9, 10, true]];
const exhausted = [[0, 2, false], [3, 9, false], [10, 11, true]];
const late = [[0, 2, false], [3, 10, true]];
const paid = { commits: ["ABCDE"], payouts: 1, failedJobs: 0, requeue: [] };
const failed = { commits: [], payouts: 0, failedJobs: 1 };

for (const [label, B, D, expected] of [
  ["all finish", success, success, { ...paid, attempts: "ABCDE" }],
  ["retry B locally", retry, success, { ...paid, attempts: "ABBCDE" }],
  ["two unfinished, one failed job", exhausted, exhausted,
    { ...failed, attempts: "ABBCDDE", requeue: ["B", "D"] }],
  ["completion at deadline is too late", late, success,
    { ...failed, attempts: "ABBCDE", requeue: ["B"] }],
]) {
  test("settle: " + label, () => {
    const traces = { A: success, B, C: success, D, E: success };
    assert.deepEqual(settle("ABCDE", traces, 10), expected);
  });
}
