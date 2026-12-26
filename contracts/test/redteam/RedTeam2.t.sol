// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RED TEAM round 2 (redteam-1) -> REGRESSION (redteam-fixes-1): each test keeps the attack and asserts it is BLOCKED.
import "../gov/GovBase.sol";

/// a feed that reports "up" but with a status start in the future: _seq() used to hold for ever
contract StuckFeed {
    function latestRoundData() external pure returns (uint80, int256, uint256, uint256, uint80) {
        return (1, 0, type(uint64).max, 0, 1);
    }
}

/// a feed that passes the set-time check, then reports "down since a second ago" for ever (rolling startedAt)
contract RollingFeed {
    bool public evil;

    function turn() external {
        evil = true;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return evil ? (2, int256(1), block.timestamp - 1, block.timestamp, uint80(2)) : (1, int256(0), uint256(1), uint256(1), uint80(1));
    }
}

contract RedTeam2Test is GovPlan {
    address attacker = address(0xBAD);

    function _sybil(uint256 i) internal pure returns (address) {
        return address(uint160(0xB0000 + i));
    }

    function _dustReviewer(uint256 i) internal returns (address s) {
        s = _sybil(i);
        _regOn(v1, s, abi.encodePacked(hex"002408011220", bytes2(uint16(0xB000 + i))), uint256(1) << CAP_CPU, 1);
    }

    // =========================================================== RT2-01 profitable hunt griefing
    function test_RT2_01_fake_hunt_confirm_BLOCKED() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        bytes32 junk = keccak256("not a proof");
        usdc.mint(attacker, 10e6);
        vm.prank(attacker);
        usdc.approve(address(book), 10e6);
        _huntCR(attacker, id, junk);
        // dust sybils cannot even commit
        usdc.mint(_sybil(0), 10e6);
        address s0 = _dustReviewer(0);
        vm.startPrank(s0);
        usdc.approve(address(book), 10e6);
        book.depositFor(10e6);
        bytes32 hs = book.commitHash(id, s0, ALL & ~uint32(4), 0, 0, junk, bytes32(uint256(1)));
        vm.expectRevert(bytes("not an aged verifier"));
        book.commit(id, hs);
        vm.stopPrank();
        // two colluding AGED verifiers (deposits locked) are not a reviewer quorum either
        for (uint256 i; i < 2; ++i) {
            address c = voters[9 + i];
            _deposit(c);
            bytes32 hc = book.commitHash(id, c, ALL & ~uint32(4), 0, 0, junk, bytes32(i + 1));
            vm.prank(c);
            book.commit(id, hc);
        }
        _review(id, 3, false, keccak256(abi.encode(p.hashes)), 0, 0);
        for (uint256 i; i < 2; ++i) {
            vm.prank(voters[9 + i]);
            book.reveal(id, ALL & ~uint32(4), 0, 0, junk, bytes32(i + 1));
        }
        assertTrue(!book.huntConfirmed(id) && !book.challenged(id), "2 confirmations are not a quorum");
        _votes(id, 8, 0);
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Succeeded, "honest release passes");
        uint256 a0 = usdc.balanceOf(attacker);
        uint256 t0 = usdc.balanceOf(TIP);
        book.claimHunt(id, junk);
        assertEq(usdc.balanceOf(attacker), a0, "attacker gains nothing");
        assertEq(usdc.balanceOf(TIP) - t0, book.huntBond(), "the junk hunt bond is forfeited");
    }

    /// Residual (documented): 3 colluding aged verifiers CAN confirm a junk proof and force the stricter class once, but
    /// the attacker's take is capped at the fee bounty (half the review fee the proposer paid) and the proposer's bond is
    /// untouched; their deposits stay locked for the proposal's life plus the flag window.
    function test_RT2_01b_quorum_collusion_payout_capped() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        bytes32 junk = keccak256("not a proof");
        usdc.mint(attacker, 10e6);
        vm.prank(attacker);
        usdc.approve(address(book), 10e6);
        _huntCR(attacker, id, junk);
        for (uint256 i; i < 3; ++i) {
            address c = voters[9 + i];
            _deposit(c);
            bytes32 hc = book.commitHash(id, c, ALL & ~uint32(4), 0, 0, junk, bytes32(i + 1));
            vm.prank(c);
            book.commit(id, hc);
        }
        _review(id, 3, false, keccak256(abi.encode(p.hashes)), 0, 0);
        for (uint256 i; i < 3; ++i) {
            vm.prank(voters[9 + i]);
            book.reveal(id, ALL & ~uint32(4), 0, 0, junk, bytes32(i + 1));
        }
        // A2-06: 3 confirmations against 3 passes is a tie, not a challenge: no class bump, no bounty, no fee for the failers
        assertTrue(!book.challenged(id), "tie: not challenged");
        _votes(id, 8, 0);
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Succeeded, "the honest release passes as class R");
        uint256 a0 = usdc.balanceOf(attacker);
        book.claimHunt(id, junk);
        assertEq(usdc.balanceOf(attacker) - a0, book.huntBond(), "bond back only: no bounty");
        vm.prank(voters[9]);
        vm.expectRevert(bytes("not canonical"));
        book.claimFee(id);
    }

    // =========================================================== RT2-02 canary key outlives the guardian
    function test_RT2_02_canary_key_after_guardian_BLOCKED() public {
        // (a) inside the guardian's life: a canary committed AFTER the proposal (copying its batch) does nothing
        (address[] memory ts0, bytes[] memory ds0) = _setBatch(0, pr.BOND_BPS(), 1200); // A2-01a: 1000 is the current value (a no-op is refused)
        bytes32 id0 = _propose(7, ts0, ds0);
        bytes32 salt0 = keccak256("s0");
        _age(1);
        vm.startPrank(guardian);
        book.postCanary(keccak256(abi.encode(gov.batchOf(id0), salt0)));
        vm.expectRevert(bytes("no canary"));
        book.revealCanary(id0, salt0);
        vm.stopPrank();
        // (b) after expiry and renounce: the canary key is dead
        _age(366 days);
        vm.prank(guardian);
        gov.renounce();
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.BOND_BPS(), 1500);
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        bytes32 salt = keccak256("s");
        bytes32 h = gov.batchOf(id);
        vm.startPrank(guardian);
        vm.expectRevert(bytes("not canary key"));
        book.postCanary(keccak256(abi.encode(h, salt)));
        vm.expectRevert(bytes("not canary key"));
        book.revealCanary(id, salt);
        vm.stopPrank();
        assertTrue(gov.state(id) != Governor.State.Canceled, "honest proposal not canceled");
        assertEq(book.deposit(voters[0]), 10e6, "honest reviewer not slashed");
    }

    // =========================================================== RT2-03 sequencer feed = total freeze
    function test_RT2_03_bad_sequencer_feed_BLOCKED() public {
        vm.startPrank(buyer);
        usdc.approve(address(v1.esc), 40e6);
        uint256 jid = v1.esc.createJob(provider, 20e6, T + 600, keccak256("spec"), CAP_CPU, false);
        uint256 jid2 = v1.esc.createJob(provider, 20e6, T + 600, keccak256("spec2"), CAP_CPU, false);
        vm.stopPrank();
        vm.startPrank(provider);
        v1.esc.commitResult(jid, keccak256("honest"));
        v1.esc.commitResult(jid2, keccak256("honest"));
        vm.stopPrank();
        StuckFeed f = new StuckFeed();
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.SEQUENCER_FEED(), uint256(uint160(address(f))));
        bytes32 id = _propose(5, ts, ds);
        assertEq(gov.proposal(id).cls, 3, "class G");
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 10, 0);
        _queueAndExecute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Failed, "ParamRegistry refuses a feed whose status starts in the future");
        assertTrue(v1.esc.sequencerFeed() == address(0), "feed not set");
        // even set directly (a future escrow owner), a future startedAt never holds
        vm.prank(address(pr));
        v1.esc.setSequencerFeed(address(f));
        assertTrue(!v1.esc.sequencerHold(), "future status ignored");
        _age(2 hours);
        v1.esc.finalize(jid);
        // a feed that turns bad later (rolling "down since 1 s ago") holds at most MAX_SEQ_HOLD past a deadline
        RollingFeed rf = new RollingFeed();
        vm.prank(address(pr));
        v1.esc.setSequencerFeed(address(rf));
        rf.turn();
        vm.expectRevert(bytes("sequencer grace"));
        v1.esc.finalize(jid2);
        _age(v1.esc.MAX_SEQ_HOLD());
        v1.esc.finalize(jid2); // fallback after the bound: payouts proceed
        assertEq(_jobStatus(v1, jid2), uint256(EscrowBase.JobStatus.Paid), "paid");
    }
}
