#!/usr/bin/env python3
"""
Unit tests for claim_starter_credit.py
"""

import unittest
from unittest.mock import patch, MagicMock
import os
import sys

# Add parent directory to path to import the script
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

class TestClaimStarterCredit(unittest.TestCase):

    @patch('claim_starter_credit.Web3')
    def test_get_web3_success(self, mock_web3):
        """Test that get_web3 returns a Web3 instance when connected."""
        mock_w3 = MagicMock()
        mock_w3.is_connected.return_value = True
        mock_web3.HTTPProvider.return_value = MagicMock()
        mock_web3.return_value = mock_w3

        with patch.dict(os.environ, {'BASE_RPC_URL': 'https://test.url'}):
            from claim_starter_credit import get_web3
            result = get_web3()
            self.assertEqual(result, mock_w3)

    @patch('claim_starter_credit.Web3')
    def test_get_web3_no_url(self, mock_web3):
        """Test that get_web3 exits when no RPC URL."""
        with patch.dict(os.environ, {}, clear=True):
            from claim_starter_credit import get_web3
            with self.assertRaises(SystemExit):
                get_web3()

    @patch('claim_starter_credit.Web3')
    def test_get_web3_not_connected(self, mock_web3):
        """Test that get_web3 exits when not connected."""
        mock_w3 = MagicMock()
        mock_w3.is_connected.return_value = False
        mock_web3.HTTPProvider.return_value = MagicMock()
        mock_web3.return_value = mock_w3

        with patch.dict(os.environ, {'BASE_RPC_URL': 'https://test.url'}):
            from claim_starter_credit import get_web3
            with self.assertRaises(SystemExit):
                get_web3()

    @patch('claim_starter_credit.Web3')
    def test_get_account_success(self, mock_web3):
        """Test that get_account returns an account from private key."""
        mock_account = MagicMock()
        mock_account.address = '0x123'
        mock_web3.return_value.eth.account.from_key.return_value = mock_account

        with patch.dict(os.environ, {'PRIVATE_KEY': '0xabc123'}):
            from claim_starter_credit import get_account
            result = get_account()
            self.assertEqual(result, mock_account)

    @patch('claim_starter_credit.Web3')
    def test_get_account_no_key(self, mock_web3):
        """Test that get_account exits when no private key."""
        with patch.dict(os.environ, {}, clear=True):
            from claim_starter_credit import get_account
            with self.assertRaises(SystemExit):
                get_account()

    @patch('claim_starter_credit.Web3')
    def test_claim_starter_drip(self, mock_web3):
        """Test that claim_starter_drip builds and sends a transaction."""
        mock_w3 = MagicMock()
        mock_w3.eth.get_transaction_count.return_value = 0
        mock_w3.eth.gas_price = 1000000000
        mock_web3.return_value = mock_w3

        mock_contract = MagicMock()
        mock_contract.functions.claim.return_value.build_transaction.return_value = {
            'from': '0x123', 'nonce': 0, 'gas': 200000, 'gasPrice': 1000000000
        }
        mock_w3.eth.contract.return_value = mock_contract

        mock_account = MagicMock()
        mock_account.address = '0x123'
        mock_account.sign_transaction.return_value.rawTransaction = b'\x01' * 32
        mock_w3.eth.send_raw_transaction.return_value = b'\x02' * 32

        from claim_starter_credit import claim_starter_drip
        result = claim_starter_drip(mock_w3, mock_account)
        self.assertEqual(result, b'\x02' * 32)

if __name__ == '__main__':
    unittest.main()