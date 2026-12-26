// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned} from "./Owned.sol";

/// @title MockSequencerFeed - TESTNET ONLY stand-in for the Chainlink L2 Sequencer Uptime Feed (C-16).
/// @notice Base Sepolia has no official sequencer uptime feed (docs.chain.link lists Base mainnet only:
/// 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433). The testnet escrow points at this mock so the downtime grace can be
/// exercised live: the owner (the testnet deployer) flips the status. Same interface: answer 0 = up, 1 = down,
/// startedAt = when the status last changed. Never deploy on mainnet.
contract MockSequencerFeed is Owned {
    int256 public answer;
    uint256 public startedAt;
    uint80 public roundId = 1;

    event StatusSet(bool down, uint256 at);

    constructor(address owner_) Owned(owner_) {
        startedAt = block.timestamp > 1 days ? block.timestamp - 1 days : 1; // up for longer than any grace
    }

    function setStatus(bool down) external onlyOwner {
        answer = down ? int256(1) : int256(0);
        startedAt = block.timestamp;
        roundId++;
        emit StatusSet(down, block.timestamp);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, startedAt, block.timestamp, roundId);
    }
}
