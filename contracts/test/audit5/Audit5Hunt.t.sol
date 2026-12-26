// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-5 PoCs on top of redteam-fixes-4 (51a2646). Flipped by redteam-fixes-5: every attack asserts BLOCKED.
import "../gov/GovBase.sol";

contract Audit5HuntTest is GovPlan {
    /// A5-03: the A3-07a gate ("+3 d hunt extension only while the proof challenges") is checked at the moment of each
    /// confirmation, and challenged() compares against the LIVE passN. Reveals open at reviewEnd; 3 colluding reviewers
    /// that reveal their evidence fails first (passN still 0) make the junk proof "challenge" for one block, which fires
    /// the one-shot extension. The honest passes revealed right after cancel the challenge, but the extension stays: any
    /// proposal (the remedy included) gets the full hunt extension for free (the confirmed hunter's bond comes back).
    function _sock(bytes32 id, address sock, bytes32 junk) internal {
        usdc.mint(sock, 10e6);
        vm.prank(sock);
        usdc.approve(address(book), 10e6);
        _huntCR(sock, id, junk);
    }

    /// commit n reviewers (voters 0..n-1); failMask reviewers fail with evidence = proof. Returns the salts.
    function _commitN(bytes32 id, uint256 n, uint256 failMask, bytes32 proof) internal returns (bytes32[] memory salts) {
        salts = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            bool fail = (failMask >> i) & 1 == 1;
            salts[i] = keccak256(abi.encode("a5v", id, i));
            bytes32 h = book.commitHash(id, voters[i], fail ? ALL & ~uint32(4) : ALL, uint8(i % 2), bytes32(0), fail ? proof : bytes32(0), salts[i]);
            vm.prank(voters[i]);
            book.commit(id, h);
        }
    }

    function _revealI(bytes32 id, uint256 i, bool fail, bytes32 proof, bytes32 salt) internal {
        vm.prank(voters[i]);
        book.reveal(id, fail ? ALL & ~uint32(4) : ALL, uint8(i % 2), bytes32(0), fail ? proof : bytes32(0), salt);
    }

    function test_A5_03_reveal_order_fires_hunt_extension_without_a_challenge_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 0, v1.esc.tipBps() - 1);
        bytes32 id = _propose(6, ts, ds);
        address sock = address(0x50C5);
        usdc.mint(sock, 10e6);
        vm.prank(sock);
        usdc.approve(address(book), 10e6);
        bytes32 junk = keccak256("junk");
        _huntCR(sock, id, junk);
        _deposit(voters[4]);
        _deposit(voters[5]);
        bytes32[6] memory salts;
        for (uint256 i; i < 6; ++i) {
            bool fail = i >= 3; // reviewers 3..5 collude
            salts[i] = keccak256(abi.encode("a5", i));
            uint32 bits = fail ? ALL & ~uint32(4) : ALL;
            bytes32 h = book.commitHash(id, voters[i], bits, uint8(i % 2), bytes32(0), fail ? junk : bytes32(0), salts[i]);
            vm.prank(voters[i]);
            book.commit(id, h);
        }
        (uint64 re, uint64 ve0,) = gov.reviewWindow(id);
        _to(re);
        for (uint256 i = 3; i < 6; ++i) { // colluders reveal first, in the first block of the reveal phase
            vm.prank(voters[i]);
            book.reveal(id, ALL & ~uint32(4), uint8(i % 2), bytes32(0), junk, salts[i]);
        }
        for (uint256 i; i < 3; ++i) { // honest passes right after
            vm.prank(voters[i]);
            book.reveal(id, ALL, uint8(i % 2), bytes32(0), bytes32(0), salts[i]);
        }
        assertTrue(!book.challenged(id), "3 confirmers vs 3 passers: not a challenge");
        assertTrue(!gov.proposal(id).hunted, "no hunt extension: the challenge was never final");
        assertEq(uint256(gov.proposal(id).voteEnd), uint256(ve0), "vote not extended");
    }

    /// A5-03 variant: the colluders reveal first and the honest reviewers have not revealed yet: still no extension
    /// (3 confirmations do not outnumber 0 passes + 3 possible passes).
    function test_A5_03_colluders_first_honest_unrevealed_no_extension() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 0, v1.esc.tipBps() - 1);
        bytes32 id = _propose(6, ts, ds);
        bytes32 junk = keccak256("junk v");
        _sock(id, address(0x50C7), junk);
        _deposit(voters[4]);
        _deposit(voters[5]);
        bytes32[] memory s = _commitN(id, 6, 0x38, junk);
        (uint64 re,,) = gov.reviewWindow(id);
        _to(re);
        for (uint256 i = 3; i < 6; ++i) _revealI(id, i, true, junk, s[i]);
        assertTrue(book.challenged(id), "transiently challenged (live passN = 0)");
        assertTrue(!gov.proposal(id).hunted, "but the extension waits for a final challenge");
    }

    /// A5-03: a real, final challenge still extends once: 3 confirmations vs 2 passes, fired by the last reveal whatever
    /// the order.
    function test_A5_03_final_challenge_still_extends() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 0, v1.esc.tipBps() - 1);
        bytes32 id = _propose(6, ts, ds);
        bytes32 proof = keccak256("real v");
        _sock(id, address(0x50C8), proof);
        _deposit(voters[3]);
        _deposit(voters[4]);
        bytes32[] memory s = _commitN(id, 5, 0x1C, proof); // reviewers 2,3,4 confirm; 0,1 pass
        (uint64 re, uint64 ve0,) = gov.reviewWindow(id);
        _to(re);
        _revealI(id, 2, true, proof, s[2]);
        _revealI(id, 3, true, proof, s[3]);
        _revealI(id, 0, false, proof, s[0]);
        assertTrue(!gov.proposal(id).hunted, "3rd confirmation not in yet");
        _revealI(id, 4, true, proof, s[4]); // 3 confirmations; 1 pass revealed + 1 unrevealed = 2 < 3: final
        assertTrue(gov.proposal(id).hunted, "final challenge: extended");
        assertEq(uint256(gov.proposal(id).voteEnd), uint256(ve0) + 5 minutes, "voteEnd");
        _revealI(id, 1, false, proof, s[1]);
        assertTrue(book.challenged(id), "still challenged after the last pass");
    }
    /// A5-04 (Info): ParamRegistry.classOf fixes the timelock tier from the direction of the change against the value at
    /// PROPOSE time; set() re-checks bounds, step and the raise interval at execution but not the direction. Two parallel
    /// cap decreases (tierDown = 0) executed in the right order turn the second one into a cap RAISE that went through the
    /// tier-0 delay instead of the tier-2 delay raises are meant to sit in (and voter nodes that auto-approve decreases
    /// approved it as one).
    function test_A5_04_parallel_cap_decrease_executes_as_a_raise_on_the_short_tier_BLOCKED() public {
        uint256 cur = v1.esc.maxJobAmount();
        (address[] memory t1, bytes[] memory d1) = _setBatch(0, pr.MAX_JOB(), cur * 6 / 10);
        (address[] memory t2, bytes[] memory d2) = _setBatch(0, pr.MAX_JOB(), cur * 9 / 10);
        bytes32 p1 = _propose(5, t1, d1);
        _review(p1, 3, false, bytes32(0), 0, 0);
        bytes32 p2 = _propose(6, t2, d2);
        assertEq(uint256(gov.proposal(p2).tier), 0, "p2 classed as a decrease: tier 0");
        _review(p2, 3, false, bytes32(0), 0, 0);
        _votes(p1, 8, 0);
        _votes(p2, 8, 0);
        _voteEnd(p2);
        gov.queue(p1);
        gov.queue(p2);
        _to(gov.proposal(p2).eta);
        gov.execute(p1, t1, d1);
        gov.execute(p2, t2, d2); // the timelock call reverts "tier" inside: the proposal goes to Failed
        assertTrue(gov.state(p2) == Governor.State.Failed, "p2 refused at execution");
        assertEq(v1.esc.maxJobAmount(), cur * 6 / 10, "the cap stays lowered: no raise on the tier-0 delay");
    }

    /// A5-04: a decrease that is still a decrease at execution runs on its short tier, as before.
    function test_A5_04_plain_decrease_still_executes_on_tier_0() public {
        uint256 cur = v1.esc.maxJobAmount();
        (address[] memory t1, bytes[] memory d1) = _setBatch(0, pr.MAX_JOB(), cur * 6 / 10);
        bytes32 p1 = _propose(5, t1, d1);
        assertEq(uint256(gov.proposal(p1).tier), 0, "tier 0");
        _review(p1, 3, false, bytes32(0), 0, 0);
        _votes(p1, 8, 0);
        _voteEnd(p1);
        gov.queue(p1);
        _to(gov.proposal(p1).eta);
        gov.execute(p1, t1, d1);
        assertTrue(gov.state(p1) == Governor.State.Executed, "executed");
        assertEq(v1.esc.maxJobAmount(), cur * 6 / 10, "lowered");
    }
}
