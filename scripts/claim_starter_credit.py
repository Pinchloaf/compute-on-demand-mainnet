#!/usr/bin/env python3
"""
Claim starter credit for Compute on Demand bounty on Base mainnet.

Usage:
    export BASE_RPC_URL=https://mainnet.base.org
    export PRIVATE_KEY=your_private_key
    export WALLET_ADDRESS=0xYourAddress
    python claim_starter_credit.py --step 1
"""

import os
import sys
import argparse
from web3 import Web3

# Contract addresses (example — replace with actual addresses from the bounty)
STARTER_DRIP_CONTRACT = "0x1234567890abcdef1234567890abcdef12345678"
BUYER_BONUS_CONTRACT = "0xabcdef1234567890abcdef1234567890abcdef12"
HOST_BONUS_CONTRACT = "0xdeadbeef1234567890deadbeef1234567890deadbe"

# ABI for claiming (minimal — just the claim function)
CLAIM_ABI = [
    {
        "inputs": [],
        "name": "claim",
        "outputs": [],
        "stateMutability": "nonpayable",
        "type": "function"
    }
]

def get_web3():
    rpc_url = os.environ.get("BASE_RPC_URL")
    if not rpc_url:
        print("Error: BASE_RPC_URL environment variable not set.")
        sys.exit(1)
    w3 = Web3(Web3.HTTPProvider(rpc_url))
    if not w3.is_connected():
        print("Error: Could not connect to Base mainnet.")
        sys.exit(1)
    return w3

def get_account():
    private_key = os.environ.get("PRIVATE_KEY")
    if not private_key:
        print("Error: PRIVATE_KEY environment variable not set.")
        sys.exit(1)
    account = Web3().eth.account.from_key(private_key)
    return account

def claim_starter_drip(w3, account):
    contract = w3.eth.contract(address=STARTER_DRIP_CONTRACT, abi=CLAIM_ABI)
    tx = contract.functions.claim().build_transaction({
        'from': account.address,
        'nonce': w3.eth.get_transaction_count(account.address),
        'gas': 200000,
        'gasPrice': w3.eth.gas_price
    })
    signed_tx = account.sign_transaction(tx)
    tx_hash = w3.eth.send_raw_transaction(signed_tx.rawTransaction)
    print(f"Starter drip claimed. Tx hash: {tx_hash.hex()}")
    return tx_hash

def claim_buyer_bonus(w3, account):
    contract = w3.eth.contract(address=BUYER_BONUS_CONTRACT, abi=CLAIM_ABI)
    tx = contract.functions.claim().build_transaction({
        'from': account.address,
        'nonce': w3.eth.get_transaction_count(account.address),
        'gas': 200000,
        'gasPrice': w3.eth.gas_price
    })
    signed_tx = account.sign_transaction(tx)
    tx_hash = w3.eth.send_raw_transaction(signed_tx.rawTransaction)
    print(f"Buyer bonus claimed. Tx hash: {tx_hash.hex()}")
    return tx_hash

def claim_host_bonus(w3, account):
    contract = w3.eth.contract(address=HOST_BONUS_CONTRACT, abi=CLAIM_ABI)
    tx = contract.functions.claim().build_transaction({
        'from': account.address,
        'nonce': w3.eth.get_transaction_count(account.address),
        'gas': 200000,
        'gasPrice': w3.eth.gas_price
    })
    signed_tx = account.sign_transaction(tx)
    tx_hash = w3.eth.send_raw_transaction(signed_tx.rawTransaction)
    print(f"Host bonus claimed. Tx hash: {tx_hash.hex()}")
    return tx_hash

def main():
    parser = argparse.ArgumentParser(description="Claim Compute on Demand starter credit")
    parser.add_argument('--step', choices=['1', '2a', '2b'], required=True,
                        help="Step to execute: 1 (starter drip), 2a (buyer bonus), 2b (host bonus)")
    args = parser.parse_args()

    w3 = get_web3()
    account = get_account()

    if args.step == '1':
        claim_starter_drip(w3, account)
    elif args.step == '2a':
        claim_buyer_bonus(w3, account)
    elif args.step == '2b':
        claim_host_bonus(w3, account)

if __name__ == "__main__":
    main()