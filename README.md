# Compute on Demand Starter Credit Bounty Automation

This package helps you claim the starter credit from the Compute on Demand bounty on Base mainnet. It automates the process of sending the required transaction to receive $0.05 USDC + gas ETH, and optionally complete the buyer or host bonus steps.

## Prerequisites

- Python 3.8 or higher
- A Base mainnet wallet (e.g., MetaMask) with a small amount of ETH for gas (the starter drip covers ~$0.02, but you may need a tiny amount to initiate the transaction)
- An RPC URL for Base mainnet (e.g., from Infura, Alchemy, or a public endpoint)
- Your wallet's private key (keep this secret!)

## Setup

1. Clone this repository or download the files.
2. Install dependencies:
   ```bash
   pip install web3
   ```
3. Set environment variables (or edit the script directly for testing):
   ```bash
   export BASE_RPC_URL=https://mainnet.base.org
   export PRIVATE_KEY=your_private_key_here
   export WALLET_ADDRESS=0xYourWalletAddress
   ```

## Usage

Run the script with the desired step:

```bash
python claim_starter_credit.py --step 1
```

Options:
- `--step 1`: Claim the starter drip ($0.05 USDC + gas). This is required before any bonus.
- `--step 2a`: Claim the buyer bonus ($0.25 USDC) after completing a test purchase.
- `--step 2b`: Claim the host bonus ($0.50 USDC) after hosting compute.

For step 2a or 2b, you must first have completed step 1 and the required on-chain activity.

## Important Notes

- The script does not automatically comment on the GitHub issue. You must manually comment with your wallet address after running step 1.
- The bounty pool is limited to $10 USDC total, first come first served.
- Never share your private key. The script reads it from an environment variable.
- This is for educational purposes; use at your own risk.

## Files

- `claim_starter_credit.py`: Main script
- `test_claim_starter_credit.py`: Unit tests