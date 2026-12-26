// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Owned} from "./Owned.sol";

/// @title Reputation - completed / failed / disputes-lost counters written only by the escrow.
contract Reputation is Owned {
    struct Rep {
        uint64 completed;
        uint64 failed;
        uint64 disputesLost;
        uint128 volume; // token units paid to the provider (after tip)
    }

    struct BuyerRep {
        uint64 challengesWon;
        uint64 challengesLost;
        uint64 lastChallengeAt;
    }

    address public writer; // JobEscrow
    mapping(address => Rep) public reps;
    mapping(address => BuyerRep) public buyers;
    mapping(address => uint64) public verifications; // verdicts delivered by a verifier

    event Recorded(address indexed provider, uint8 kind, uint256 volume);

    constructor(address owner_) Owned(owner_) {}

    /// @notice Set once (to the escrow). The owner can never re-point it to forge reputation.
    function setWriter(address w) external onlyOwner {
        require(writer == address(0) || w == writer, "writer fixed");
        writer = w;
    }

    /// kind: 3 buyer challenge won, 4 buyer challenge lost, 5 challenge opened, 6 verifier served
    function recordBuyer(address who, uint8 kind) external {
        require(msg.sender == writer, "not writer");
        if (kind == 3) buyers[who].challengesWon += 1;
        else if (kind == 4) buyers[who].challengesLost += 1;
        else if (kind == 5) buyers[who].lastChallengeAt = uint64(block.timestamp);
        else if (kind == 6) verifications[who] += 1;
        emit Recorded(who, kind, 0);
    }

    /// kind: 0 completed, 1 failed (an assigned dispute verifier that stayed silent), 2 dispute lost
    function record(address provider, uint8 kind, uint256 volume) external {
        require(msg.sender == writer, "not writer");
        Rep storage r = reps[provider];
        if (kind == 0) {
            r.completed += 1;
            r.volume += uint128(volume);
        } else if (kind == 1) {
            r.failed += 1;
        } else {
            r.disputesLost += 1;
        }
        emit Recorded(provider, kind, volume);
    }

    /// @notice Score in basis points (0-10000) with a Bayesian prior of 1 success / 1 failure;
    /// failures weigh 3x and lost disputes 5x. Clients may compute their own from the raw counts.
    function score(address provider) external view returns (uint256) {
        Rep memory r = reps[provider];
        uint256 good = uint256(r.completed) + 1;
        uint256 bad = uint256(r.failed) * 3 + uint256(r.disputesLost) * 5 + 1;
        return (good * 10000) / (good + bad);
    }
}
