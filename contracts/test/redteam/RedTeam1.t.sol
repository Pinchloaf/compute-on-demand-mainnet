// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RED TEAM round 1 (redteam-1) -> REGRESSION (redteam-fixes-1). Each test keeps the attack steps of the original PoC
// and now asserts that the attack is BLOCKED (docs/audits/REDTEAM-1-FIXES.md maps finding -> fix -> test).
import "../gov/GovBase.sol";

contract RedTeam1Test is GovPlan {
    address attacker = address(0xBAD);

    function _sybil(uint256 i) internal pure returns (address) {
        return address(uint160(0xB0000 + i));
    }

    /// register a wallet with a stake of 1 micro-USDC (minStake is 0)
    function _dust(address w, uint256 i) internal {
        _regOn(v1, w, abi.encodePacked(hex"002408011220", bytes2(uint16(0xB000 + i))), uint256(1) << CAP_CPU, 1);
    }

    // =========================================================== RT1-01 proveMismatch on the other action
    function test_RT1_01_proveMismatch_other_action_BLOCKED() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        _review(id, 4, false, keccak256(abi.encode(p.hashes)), 0, 0); // 4 honest passers, canonical hash
        assertTrue(book.canonicalBuildHash(ds) == keccak256(abi.encode(p.hashes)), "canonical = all kind-1 init hashes");
        uint256 a0 = usdc.balanceOf(attacker);
        vm.startPrank(attacker);
        for (uint256 i; i < 4; ++i) {
            vm.expectRevert(bytes("not a contract set"));
            book.proveMismatch(id, voters[i], ts, ds, 1); // the node-release action
            vm.expectRevert(bytes("hashes match"));
            book.proveMismatch(id, voters[i], ts, ds, 0);
        }
        vm.stopPrank();
        assertEq(usdc.balanceOf(attacker), a0, "attacker got nothing");
        for (uint256 i; i < 4; ++i) assertEq(book.deposit(voters[i]), 10e6, "honest deposit intact");
    }

    /// RT1-02: node/src/gov/reviewer.js now reports keccak256(abi.encode(bytes32[])) (see node/test/redteam), the same value
    /// as canonicalBuildHash: an honest node attestation can never be "proven" mismatched.
    function test_RT1_02_node_buildHash_matches_contract_BLOCKED() public {
        Plan memory p = _plan();
        (address[] memory ts2, bytes[] memory ds2) = _releaseBatch(p, 102);
        (address[] memory ts, bytes[] memory ds) = _one(ts2[0], ds2[0]);
        bytes32 id = _propose(6, ts, ds);
        _review(id, 3, false, keccak256(abi.encode(p.hashes)), 0, 0); // what reviewer.js commits now
        vm.prank(attacker);
        vm.expectRevert(bytes("hashes match"));
        book.proveMismatch(id, voters[0], ts, ds, 0);
        assertEq(usdc.balanceOf(attacker), 0, "nothing slashed");
        // a reviewer that attested some other hash (e.g. the old packed format) is still provably wrong
        bytes32 id2 = _propose(7, ts2, ds2);
        _review(id2, 3, false, keccak256(abi.encodePacked(p.hashes)), 0, 0);
        vm.prank(attacker);
        book.proveMismatch(id2, voters[0], ts2, ds2, 0);
        assertEq(book.deposit(voters[0]), 0, "a real mismatch is still slashable");
    }

    // =========================================================== RT1-03 / RT1-04 deposit at risk, no slot squat
    function test_RT1_03_04_review_slot_squat_BLOCKED() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        usdc.mint(_sybil(0), 10e6);
        // dust-staked sybils cannot review at all
        address s = _sybil(0);
        _dust(s, 0);
        vm.startPrank(s);
        usdc.approve(address(book), 10e6);
        book.depositFor(10e6);
        bytes32 hs = book.commitHash(id, s, ALL, 0, keccak256(abi.encode(p.hashes)), 0, bytes32(uint256(1)));
        vm.expectRevert(bytes("not an aged verifier"));
        book.commit(id, hs);
        vm.stopPrank();
        // an aged verifier that commits cannot pull its deposit back out (RT1-03)
        address v = voters[8];
        _deposit(v);
        vm.startPrank(v);
        book.commit(id, book.commitHash(id, v, ALL, 0, keccak256(abi.encode(p.hashes)), 0, bytes32(uint256(2))));
        vm.expectRevert(bytes("deposit locked"));
        book.withdraw(10e6);
        vm.stopPrank();
        // the proposer cannot review its own proposal
        _deposit(voters[6]);
        vm.prank(voters[6]);
        vm.expectRevert(bytes("proposer cannot review"));
        book.commit(id, bytes32(uint256(3)));
        // no slot cap: 4 honest reviewers still commit after the others (17+ reviewers would too)
        _review(id, 4, false, keccak256(abi.encode(p.hashes)), 0, 0);
        (,,,,, uint256 n) = book.tally(id);
        assertEq(n, 5, "every eligible reviewer got a slot");
        // the committed-but-silent reviewer is penalized after the vote
        _voteEnd(id);
        book.penalizeNoReveal(id, v);
        assertEq(book.deposit(v), 10e6 - 2.5e6, "non-reveal costs a quarter deposit");
    }

    // =========================================================== RT1-05 hunt slots + proof front-running
    function test_RT1_05_hunt_frontrun_and_squat_BLOCKED() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        usdc.mint(attacker, 100e6);
        vm.prank(attacker);
        usdc.approve(address(book), 100e6);
        address hunter = address(0x4A47);
        usdc.mint(hunter, 100e6);
        vm.prank(hunter);
        usdc.approve(address(book), 100e6);
        bytes32 realProof = keccak256("forge test --match-test test_drain (hunter H)");
        // the hunter commits privately; the attacker cannot submit the proof without its own EARLIER commit
        bytes32 salt = keccak256("hunter salt");
        bytes32 ch_ = book.huntCommitHash(id, hunter, realProof, salt);
        vm.prank(hunter);
        book.huntCommit(id, ch_);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(attacker);
        vm.expectRevert(bytes("no earlier hunt commit"));
        book.hunt(id, realProof, bytes32(0), "");
        // attacker sees the reveal in the mempool and commits in the same block: too late
        bytes32 as_ = keccak256("atk");
        bytes32 ca_ = book.huntCommitHash(id, attacker, realProof, as_);
        vm.prank(attacker);
        book.huntCommit(id, ca_);
        vm.prank(hunter);
        book.hunt(id, realProof, salt, "");
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(attacker);
        vm.expectRevert(bytes("duplicate proof"));
        book.hunt(id, realProof, as_, "");
        // junk hunts: per-hunter limit, no global slots to fill
        _huntCR(attacker, id, keccak256(abi.encode("junk", 1)));
        _huntCR(attacker, id, keccak256(abi.encode("junk", 2)));
        bytes32 j3 = keccak256(abi.encode("junk", 3));
        bytes32 c3 = book.huntCommitHash(id, attacker, j3, bytes32(0));
        vm.prank(attacker);
        book.huntCommit(id, c3);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(attacker);
        vm.expectRevert(bytes("hunt limit per hunter"));
        book.hunt(id, j3, bytes32(0), "");
        _huntCR(hunter, id, keccak256("another real proof")); // honest hunters are never locked out
        (address h,,) = book.hunts(id, realProof);
        assertTrue(h == hunter, "the bounty for the real proof stays with its hunter");
    }

    // =========================================================== RT1-06 R slot squatting
    function test_RT1_06_release_slots_squat_BLOCKED() public {
        _approveRelease(_plan()); // A2-01b: a revoke must name a live entry (entry 0 below)
        bytes32[2] memory junk;
        for (uint256 i; i < 2; ++i) {
            (address[] memory ts, bytes[] memory ds) = _one(address(rr), abi.encodeCall(ReleaseRegistry.endorse, (uint8(2), uint64(0), uint32(900 + i), uint32(0), bytes32(0), sha256(abi.encode(i)), bytes32(0), new bytes32[](0))));
            junk[i] = _propose(10 + i, ts, ds);
        }
        assertEq(gov.proposal(junk[1]).bond, 1_000e6, "second open release proposal pays a doubled bond");
        Plan memory p = _plan();
        (address[] memory ts2, bytes[] memory ds2) = _releaseBatch(p, 102);
        usdc.mint(voters[5], 3_000e6);
        vm.startPrank(voters[5]);
        usdc.approve(address(gov), 3_000e6);
        vm.expectRevert(bytes("too many open proposals"));
        gov.propose(ts2, ds2, bytes32(0));
        // ... but a revoke can always be proposed (the remedy path cannot be squatted)
        (address[] memory rt, bytes[] memory rd) = _one(address(rr), abi.encodeCall(ReleaseRegistry.revoke, (uint256(0))));
        bytes32 rid = gov.propose(rt, rd, bytes32(0));
        vm.stopPrank();
        assertEq(gov.proposal(rid).cls, 2, "revoke proposal open despite both R slots squatted");
        (uint64 re,,) = gov.reviewWindow(junk[0]);
        _to(re);
        vm.prank(voters[10]);
        gov.castVote(junk[0], 0); // own "no"
        _voteEnd(junk[0]);
        uint256 b0 = usdc.balanceOf(voters[10]);
        gov.claimBond(junk[0]);
        assertEq(usdc.balanceOf(voters[10]) - b0, 0, "self-defeated squat forfeits the whole bond");
        uint256 c0 = usdc.balanceOf(voters[11]);
        _voteEnd(junk[1]);
        gov.claimBond(junk[1]);
        assertEq(usdc.balanceOf(voters[11]) - c0, 500e6, "unreviewed junk loses half its (doubled) bond");
    }

    // =========================================================== RT1-07 MAX_JOB -> 1
    function test_RT1_07_maxJob_to_1_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.MAX_JOB(), 1);
        usdc.mint(voters[5], 1_100e6);
        vm.startPrank(voters[5]);
        usdc.approve(address(gov), 1_100e6);
        vm.expectRevert(bytes("step"));
        gov.propose(ts, ds, bytes32(0));
        vm.stopPrank();
        // the emergency halving is still a fast class S vote, and one vote undoes it
        (address[] memory th, bytes[] memory dh) = _setBatch(0, pr.MAX_JOB(), 25e6);
        bytes32 id = _propose(5, th, dh);
        assertEq(gov.proposal(id).cls, 1, "class S");
        assertEq(gov.proposal(id).tier, 0, "tier 0");
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 5, 0);
        _queueAndExecute(id, th, dh);
        assertEq(v1.esc.maxJobAmount(), 25e6, "halved, not destroyed");
    }

    // =========================================================== RT1-08 TIP_RECIPIENT and SENTINEL
    function test_RT1_08_tip_recipient_needs_class_G_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_RECIPIENT(), uint256(uint160(attacker)));
        bytes32 id = _propose(5, ts, ds);
        assertEq(gov.proposal(id).cls, 3, "money destination is class G");
        assertEq(gov.proposal(id).tier, 3, "14 d tier");
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 5, 0); // the S-sized majority of the PoC
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "5 wallets cannot redirect tips");
        assertTrue(v1.esc.tipRecipient() == TIP, "tips unchanged");
        (address[] memory ts2, bytes[] memory ds2) = _setBatch(0, pr.SENTINEL(), uint256(uint160(attacker)));
        _age(gov.times(15));
        gov.settle(id); // frees the single class G slot
        bytes32 id2 = _propose(4, ts2, ds2);
        assertEq(gov.proposal(id2).cls, 3, "sentinel is class G");
    }

    // =========================================================== RT1-09 sentinel re-pause
    function test_RT1_09_sentinel_repause_BLOCKED() public {
        vm.prank(sentinel);
        pr.pause();
        _age(71 hours);
        vm.prank(sentinel);
        vm.expectRevert(bytes("pause cooldown"));
        pr.pause(); // no refresh before expiry
        _age(1 hours + 1);
        pr.unpauseIfExpired();
        assertTrue(!v1.esc.paused(), "pause ended by itself at 72 h");
        _age(1 hours);
        vm.prank(sentinel);
        vm.expectRevert(bytes("pause cooldown"));
        pr.pause(); // no immediate re-pause either
        vm.prank(sentinel);
        rr.halt();
        _age(72 hours);
        vm.prank(sentinel);
        vm.expectRevert(bytes("halt cooldown"));
        rr.halt();
        (uint256 idx1,,,) = rr.adoptable();
        assertEq(idx1, 0, "(no release endorsed in this test)");
        assertTrue(block.timestamp >= rr.haltedUntil(), "halt expired, not renewed");
    }

    // =========================================================== RT1-10 raising governance times
    function test_RT1_10_raise_remedy_path_times_BLOCKED() public {
        address[] memory ts = new address[](3);
        bytes[] memory ds = new bytes[](3);
        uint8[3] memory idx = [uint8(4), 7, 12]; // REVIEW_G, VOTE_G, TL_T3
        for (uint256 i; i < 3; ++i) {
            ts[i] = address(gov);
            ds[i] = abi.encodeCall(Governor.setTime, (idx[i], 90 days));
        }
        usdc.mint(voters[5], 1_100e6);
        vm.startPrank(voters[5]);
        usdc.approve(address(gov), 1_100e6);
        vm.expectRevert(bytes("step"));
        gov.propose(ts, ds, bytes32(0)); // more than x2 per vote
        vm.stopPrank();
        (address[] memory t2, bytes[] memory d2) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(4), 2 * gov.times(4))));
        bytes32 g = _propose(5, t2, d2);
        assertEq(gov.proposal(g).cls, 3, "slowing the class G path is itself class G");
        (address[] memory t3, bytes[] memory d3) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(13), 2 * gov.times(13))));
        // A3-01: a longer flag window is class G now (it would re-open old proposals to flags): the single G slot is taken
        usdc.mint(voters[6], 1_100e6);
        vm.startPrank(voters[6]);
        usdc.approve(address(gov), 1_100e6);
        vm.expectRevert(bytes("too many open proposals"));
        gov.propose(t3, d3, bytes32(0));
        vm.stopPrank();
    }

    // =========================================================== RT1-11 quorum denominator inflation
    function test_RT1_11_fresh_stake_inflates_quorum_BLOCKED() public {
        for (uint256 i; i < 30; ++i) _regOn(v1, _sybil(100 + i), abi.encodePacked(hex"002408011220", bytes2(uint16(0xC000 + i))), uint256(1) << CAP_CPU, 100e6);
        _age(1);
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.BOND_BPS(), 1500);
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 6, 0);
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Succeeded, "parked fresh stake does not count in the quorum");
    }

    // =========================================================== RT1-12 last-second evidence fail
    function test_RT1_12_last_second_fake_evidence_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.BOND_BPS(), 1500);
        bytes32 id = _propose(5, ts, ds);
        address s = _sybil(0);
        _dust(s, 0);
        usdc.mint(s, 10e6);
        vm.startPrank(s);
        usdc.approve(address(book), 10e6);
        book.depositFor(10e6);
        bytes32 hs = book.commitHash(id, s, ALL & ~uint32(4), 0, 0, keccak256("nonsense"), bytes32(uint256(7)));
        vm.expectRevert(bytes("not an aged verifier"));
        book.commit(id, hs);
        vm.stopPrank();
        // even an aged reviewer's bare fail (no confirmed proof) cannot bump the class; a late one only extends voting
        address r = voters[3];
        bytes32 hr = book.commitHash(id, r, ALL & ~uint32(4), 0, 0, keccak256("nonsense"), bytes32(uint256(7)));
        vm.prank(r);
        book.commit(id, hr);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 6, 0);
        (, uint64 ve,) = gov.reviewWindow(id);
        _to(ve - 1);
        vm.prank(r);
        book.reveal(id, ALL & ~uint32(4), 0, 0, keccak256("nonsense"), bytes32(uint256(7)));
        assertTrue(!book.challenged(id), "no class bump without a confirmed replayable proof");
        assertEq(uint256(gov.proposal(id).voteEnd), uint256(ve) + gov.times(16), "late fail extended voting by SWING");
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Succeeded, "the 6-wallet S majority stands");
    }
}

contract RedTeam1FlagTest is GovPlan {
    function _sybil(uint256 i) internal pure returns (address) {
        return address(uint160(0xB0000 + i));
    }

    function _times() internal pure override returns (uint256[18] memory t) {
        t = [uint256(30 minutes), 10 minutes, 10 minutes, 10 minutes, 10 minutes, 15 minutes, 15 minutes, 15 minutes, 15 minutes, 10 minutes, 15 minutes, 20 minutes, 30 minutes, 1 days, 30 minutes, 10 minutes, 2 minutes, 10 minutes];
    }

    // =========================================================== RT1-13 flag slots squatting
    function test_RT1_13_flag_slots_squat_BLOCKED() public {
        bytes32[6] memory ex;
        uint16[6] memory vals = [uint16(1500), 1000, 1500, 2000, 1500, 1000];
        for (uint256 i; i < 6; ++i) {
            (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.BOND_BPS(), vals[i]);
            ex[i] = _pass(ts, ds);
            _age(gov.times(15) + 1);
        }
        bytes32 malicious = ex[5];
        for (uint256 i; i < 5; ++i) {
            address w = _sybil(200 + i);
            usdc.mint(w, 50e6);
            vm.startPrank(w);
            usdc.approve(address(gov), 50e6);
            gov.proposeFlag(ex[i], bytes32(0));
            vm.stopPrank();
        }
        address honest = address(0x600D);
        usdc.mint(honest, 50e6);
        vm.startPrank(honest);
        usdc.approve(address(gov), 50e6);
        bytes32 f = gov.proposeFlag(malicious, keccak256("real evidence"));
        vm.stopPrank();
        assertTrue(gov.flagOf(malicious) == f, "the real flag opens whatever else is open");
    }
}
