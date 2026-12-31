# Bundled One-Escrow Jobs (`bundle v1`)

Bundled jobs pack up to **50 small tasks** into a **single `JobEscrow` job**, so on-chain commit gas is paid once per bundle instead of once per task. No smart contract changes or redeploys are required.

## How it works

1. **Canonical task-list commitment:** The buyer normalizes the ordered task list (`{ tool, args }[]`) and computes `specHash = keccak256(canonical({ v: 1, kind: "bundle", tasks }))`. Changing task order, any task, or any argument changes the on-chain `specHash`.
2. **All-or-nothing execution & digest:** The provider runs every task in order and commits a single result payload:
   `{ v: 1, kind: "bundle_result", specHash, taskCount, results, digest }`,
   where `digest = keccak256(canonical({ v: 1, kind: "bundle_result", specHash, results }))`.
   If any task fails or exceeds the deadline, the provider aborts without committing, and the buyer's requeue path routes the bundle to another provider.
3. **Capability discovery & fallback:** Providers advertise `bundleProto: "1.0"` and `bundleMaxTasks: 50` in offers and asks. Buyers send bundles only to bundle-capable hosts and automatically fall back to per-piece batching (`BatchRunner`) when no bundle-capable provider is available.
4. **Net-of-gas sizing & 6-decimal rounding:** Each task's price is rounded individually to 6 decimals (micro-USDC) and summed in integer micro-USDC. Net payout after the 2% escrow tip is checked against the RPC commit gas estimate (`COMMIT_GAS = 62,000` + L1 data fee); if a task drops out and net payout would fall below gas cost, the bundle refills from `reserve_tasks` or is rejected.
5. **Deterministic replay verification (G-10):** Dispute verification checks the bundle envelope and digest, then replays each task in order. Deterministic tasks (`run_cpu_task`) require an exact canonical match; any single failed task fails the whole bundle.

## MCP Tool: `run_bundle`

- `tasks` (required): Ordered array of `{ tool, args }` tasks (1–50; `host` and nested `bundle` are disallowed).
- `reserve_tasks` (optional): Overflow tasks used to refill the bundle if dropping tasks pushes net payout below commit gas.
- `max_price_usd`, `deadline_sec`, `trusted_only`, `disputable`, `release`, `fallback` (default `true`), `wait_sec`.

## Offline Test Fixtures

Drop-in offline test cases (no chain or mainnet spend) live in `node/test/fixtures/bundle-fixtures.json` and run automatically via:

```bash
node --test node/test/bundled-jobs.test.js
```
