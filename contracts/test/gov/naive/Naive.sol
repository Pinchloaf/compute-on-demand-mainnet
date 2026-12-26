// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// The naive BASELINE of design 9.1: a plain Compound-style governor (no stake age, no snapshot, no cap, no lock, no
// quorum or wallet minimum, generic call actions, trusted single reviewer, no timelock floor, an admin with full
// powers, owner of the core contracts directly) and a release list where anyone registers an address. Every red-team
// PoC must SUCCEED against this baseline (the PoC has teeth) and fail against the hardened stack.

interface INaiveStake {
    function stakeOf(address) external view returns (uint256);
}

contract NaiveGovernor {
    struct P {
        address target;
        bytes data;
        uint64 end;
        uint128 forV;
        uint128 againstV;
        bool executed;
        uint8 reviews;
    }

    INaiveStake public reg;
    uint256 public votingPeriod;
    uint256 public delay;
    address public admin;
    P[] public ps;
    mapping(uint256 => mapping(address => bool)) public voted;

    constructor(INaiveStake r, uint256 vp, uint256 d, address admin_) {
        reg = r;
        votingPeriod = vp;
        delay = d;
        admin = admin_;
    }

    function count() external view returns (uint256) {
        return ps.length;
    }

    function propose(address t, bytes calldata d) external returns (uint256 id) {
        ps.push(P(t, d, uint64(block.timestamp + votingPeriod), 0, 0, false, 0));
        return ps.length - 1;
    }

    function attest(uint256 id, bool pass) external {
        if (pass) ps[id].reviews++;
    }

    function castVote(uint256 id, bool support) external {
        _vote(msg.sender, id, support);
    }

    function castVoteBySig(uint256 id, bool support, address voter, bytes calldata sig) external {
        bytes32 h = keccak256(abi.encode(support, voter)); // no proposal id, nonce, chain or contract
        (bytes32 r, bytes32 s) = (bytes32(sig[0:32]), bytes32(sig[32:64]));
        require(ecrecover(h, uint8(sig[64]), r, s) == voter, "sig");
        _vote(voter, id, support);
    }

    function _vote(address voter, uint256 id, bool support) private {
        P storage p = ps[id];
        require(block.timestamp < p.end, "closed");
        require(!voted[id][voter], "voted");
        voted[id][voter] = true;
        uint256 w = reg.stakeOf(voter); // stake right now
        if (support) p.forV += uint128(w);
        else p.againstV += uint128(w);
    }

    function execute(uint256 id) external {
        P storage p = ps[id];
        require(block.timestamp >= p.end + delay && !p.executed && p.forV > p.againstV, "not passed");
        p.executed = true;
        (bool ok,) = p.target.call(p.data);
        require(ok, "call failed");
    }

    function setVotingPeriod(uint256 v) external {
        require(msg.sender == address(this), "self");
        votingPeriod = v;
    }

    function setDelay(uint256 d) external {
        require(msg.sender == address(this), "self");
        delay = d;
    }

    function setAdmin(address a) external {
        require(msg.sender == address(this) || msg.sender == admin, "admin");
        admin = a;
    }

    function adminCall(address t, bytes calldata d) external {
        require(msg.sender == admin, "admin");
        (bool ok,) = t.call(d);
        require(ok, "call failed");
    }
}

contract NaiveReleases {
    mapping(address => bool) public isUsable;

    function register(address a) external {
        isUsable[a] = true;
    }
}

/// Naive reviewer list: no deposits, no commit-reveal, no slashing.
contract NaiveReviews {
    mapping(uint256 => mapping(address => bool)) public passed;
    mapping(uint256 => uint256) public passes;

    function attest(uint256 id, bool pass) external {
        if (pass && !passed[id][msg.sender]) {
            passed[id][msg.sender] = true;
            passes[id]++;
        }
    }
}
