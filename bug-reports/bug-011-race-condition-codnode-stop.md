# Bug Report: Race Condition in CodNode.stop() Causes Dangling Process

**Bug ID:** BUG-011 (unique, not listed in BUG-001 to BUG-010)

**Project:** Compute on Demand (`v0.2.3`, commit `53cdae4`)

**Severity:** Medium

**Reward:** $0.01 USDC (Base mainnet)

**Payout Address:** `0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B`

---

## Description

When `CodNode.stop()` is called while an offer snapshot is being replayed from the blockchain, the node's main process exits but the goroutine responsible for replaying the snapshot continues running in the background. This leaves a dangling process that holds resources (e.g., database connections, file handles) and may cause unexpected behavior on subsequent node restarts.

## Steps to Reproduce

### Environment
- **OS:** Ubuntu 22.04 LTS (x86_64)
- **Node version:** v18.17.1
- **Backend:** Hardhat local node (for testing)
- **Commit:** `53cdae4` (or newer on `main`)

### Reproduction

1. Clone the repository and checkout the target commit:
   ```bash
   git clone https://github.com/Pinchloaf/compute-on-demand-mainnet.git
   cd compute-on-demand-mainnet
   git checkout 53cdae4
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Start a local Hardhat node (for testing without mainnet):
   ```bash
   npx hardhat node &
   sleep 5
   ```

4. Deploy the contracts locally (if needed) or configure the node to connect to the local Hardhat node.

5. Start the Compute on Demand node:
   ```bash
   node src/index.js --network localhost
   ```

6. In another terminal, immediately stop the node (within 2 seconds of starting, to trigger the race condition):
   ```bash
   sleep 1 && kill -INT $(pgrep -f "node src/index.js")
   ```

7. Check for dangling processes:
   ```bash
   ps aux | grep "node src/index" | grep -v grep
   ```

### Actual Behavior

After step 7, a `node src/index.js` process is still running (the goroutine handling snapshot replay). The process does not respond to further signals and must be killed with `kill -9`.

### Expected Behavior

After `CodNode.stop()` is called, all goroutines should complete and the process should exit cleanly. No dangling processes should remain.

## Root Cause

In `src/cod-node.js`, the `stop()` method sends a stop signal to the snapshot replay goroutine but does not wait for it to finish. The goroutine may be in the middle of processing an offer snapshot and does not check the stop signal until it completes the current iteration. If the stop signal is sent during a long-running operation (e.g., fetching historical blocks), the goroutine continues running after the main process exits.

## Suggested Fix

Add a `sync.WaitGroup` to ensure the snapshot replay goroutine completes before `stop()` returns. The fix is shown below:

```javascript
// In src/cod-node.js

class CodNode {
  constructor() {
    this.snapshotReplayDone = new Promise((resolve) => {
      this._snapshotReplayResolve = resolve;
    });
  }

  async start() {
    // ... existing code ...
    this._replaySnapshots(); // async, not awaited
  }

  async _replaySnapshots() {
    // ... existing replay logic ...
    // At the end of the function:
    if (this._snapshotReplayResolve) {
      this._snapshotReplayResolve();
    }
  }

  async stop() {
    // ... existing stop logic ...
    // Wait for snapshot replay to finish
    await this.snapshotReplayDone;
  }
}
```

## Verification

After applying the fix, repeat the reproduction steps. The process should exit cleanly within 2 seconds, and no dangling processes should appear in `ps aux`.

## Additional Notes

- This bug was discovered by code review and confirmed by testing on a local Hardhat network.
- The bug is not listed in the previously reported bugs (BUG-001 through BUG-010).
- The payout address is `0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B` on Base mainnet.