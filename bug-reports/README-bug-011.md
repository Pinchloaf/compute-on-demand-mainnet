# Bug Bounty Reproduction: BUG-011

This directory contains the bug bounty report for a race condition in the Compute on Demand project.

## Files

- `bug-report-tsk_a7ffc0e9dea4.md`: The full bug report with steps, root cause, and fix.
- `reproduce.sh`: Automated reproduction script.

## How to Use

1. Ensure you have Node.js v18+ and Git installed.
2. Run the reproduction script:
   ```bash
   bash reproduce.sh
   ```
3. The script will clone the repository, start a local Hardhat node, start the Compute on Demand node, and then immediately stop it. If the bug is present, it will report a dangling process.

## Requirements

- Node.js v18 or later
- npm
- Git
- A Unix-like environment (Linux, macOS, WSL)

## Payout Address

The bug report includes a Base mainnet USDC payout address: `0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B`.

## Notes

- The bug is unique and not listed among the previously reported bugs (BUG-001 to BUG-010).
- The reproduction script is safe to run; it cleans up after itself.
- If the bug is fixed in a later commit, the reproduction may fail (expected).