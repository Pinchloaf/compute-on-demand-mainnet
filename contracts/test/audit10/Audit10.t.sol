// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-10 regression tests (A10-01):
// Verifies ReviewerBook.huntWinner tracks the leading confirmed proof (>= HUNT_CONFIRMS)
// rather than locking permanently on the first proof to reach 3 confirmations.
import "../gov/GovBase.sol";
import "../../src/gov/IGovCore.sol";

contract Audit10Test is GovPlan {
    /// A10-01 fix: When 3 colluding reviewers confirm a decoy proof first and 5 honest reviewers
    /// later confirm a real exploit proof, huntWinner overtakes to realProof:
    ///  - challenged(pid) becomes true (5 > 3 passers)
    ///  - extendForHunt fires (+3 days)
    ///  - Proposal is bumped from Class R to Class G (7 votes no longer suffice)
    ///  - Neither hunter can claim early before voteEnd
    ///  - After voteEnd: honest hunter receives bond + huntBounty; decoy hunter receives bond only (0 bounty)
    ///  - Bounty is computed once and not double-counted; fee pool + bounty accounts cleanly.
    function test_A10_01_huntWinner_overtake_restores_challenge_extension_and_bounty() public {
        bytes32[] memory initHashes = new bytes32[](1);
        initHashes[0] = keccak256("malicious-initcode");
        (address[] memory tg, bytes[] memory dt) = _one(
            address(rr),
            abi.encodeCall(ReleaseRegistry.endorse, (1, 1 days, 2, 1, keccak256("info"), bytes32(0), keccak256("wire"), initHashes))
        );
        bytes32 pid = _propose(0, tg, dt);
        bytes32 canonicalBh = book.canonicalBuildHash(dt);

        address decoyHunter = address(0xD00D01);
        address honestHunter = address(0xBEEF10);
        bytes32 decoyProof = keccak256("decoy-proof");
        bytes32 realProof = keccak256("real-exploit-proof");
        uint256 hbond = book.huntBond();
        usdc.mint(decoyHunter, hbond);
        vm.prank(decoyHunter); usdc.approve(address(book), hbond);
        usdc.mint(honestHunter, hbond);
        vm.prank(honestHunter); usdc.approve(address(book), hbond);
        _huntCR(decoyHunter, pid, decoyProof);
        _huntCR(honestHunter, pid, realProof);

        // 11 aged reviewers commit:
        //  - voters[1..3]: 3 decoy confirmers
        //  - voters[4..6]: 3 passers (2 tool families)
        //  - voters[7..11]: 5 honest confirmers of realProof
        bytes32 salt = keccak256("audit10-salt");
        for (uint256 i = 1; i <= 11; ++i) {
            _deposit(voters[i]);
            uint32 bits = (i >= 4 && i <= 6) ? ALL : uint32(ALL ^ (1 << 1));
            uint8 fam = uint8(i % 2);
            bytes32 ev = (i <= 3) ? decoyProof : (i <= 6) ? bytes32(0) : realProof;
            bytes32 ch = book.commitHash(pid, voters[i], bits, fam, canonicalBh, ev, salt);
            vm.prank(voters[i]);
            book.commit(pid, ch);
        }

        (uint64 reviewEnd, uint64 voteEndBefore,) = gov.reviewWindow(pid);
        _to(reviewEnd);

        // Step 1: 3 decoy reviewers reveal first -> huntWinner starts on decoyProof (3 confirms)
        for (uint256 i = 1; i <= 3; ++i) {
            vm.prank(voters[i]);
            book.reveal(pid, uint32(ALL ^ (1 << 1)), uint8(i % 2), canonicalBh, decoyProof, salt);
        }
        assertTrue(book.huntWinner(pid) == decoyProof, "decoy is initial huntWinner");
        uint256 initialBounty = book.huntBounty(pid);
        assertTrue(initialBounty > 0, "bounty computed once when first winner set");

        // Early claim must revert while vote is still open
        vm.expectRevert(bytes("pending"));
        book.claimHunt(pid, decoyProof);

        // Step 2: 3 passers reveal PASS (passN == 3)
        for (uint256 i = 4; i <= 6; ++i) {
            vm.prank(voters[i]);
            book.reveal(pid, ALL, uint8(i % 2), canonicalBh, bytes32(0), salt);
        }
        assertTrue(!book.challenged(pid), "3 decoy confirms <= 3 passers is not challenged");

        // Step 3: 5 honest reviewers confirm realProof -> overtakes decoyProof at 4, finalizes at 5
        for (uint256 i = 7; i <= 11; ++i) {
            vm.prank(voters[i]);
            book.reveal(pid, uint32(ALL ^ (1 << 1)), uint8(i % 2), canonicalBh, realProof, salt);
        }

        assertTrue(book.huntWinner(pid) == realProof, "A10-01 fix: huntWinner updated to realProof");
        assertEq(uint256(book.huntConfirms(pid, realProof)), 5, "realProof has 5 confirms");
        assertEq(uint256(book.huntBounty(pid)), initialBounty, "bounty not double-counted or changed on overtake");

        // 1) challenged(pid) is now TRUE (5 > 3 passers)
        assertTrue(book.challenged(pid), "A10-01 fix: challenged() is true");
        // 2) 3-day hunt extension FIRED once
        (, uint64 voteEndAfter,) = gov.reviewWindow(pid);
        assertEq(uint256(voteEndAfter), uint256(voteEndBefore) + (gov.testnet() ? 5 minutes : 3 days), "A10-01 fix: extendForHunt fired");

        // 3) Proposal is bumped to Class G (needs 10 wallets & >=3/4 yes), so 7 votes fail
        _votes(pid, 7, 0);
        _voteEnd(pid);
        assertEq(uint256(gov.state(pid)), uint256(Governor.State.Defeated), "A10-01 fix: 7 votes defeated under bumped Class G");

        // 4) After voteEnd: decoy hunter gets bond back (0 bounty); honest hunter gets bond + huntBounty
        uint256 decoyBefore = usdc.balanceOf(decoyHunter);
        book.claimHunt(pid, decoyProof);
        assertEq(usdc.balanceOf(decoyHunter) - decoyBefore, hbond, "overtaken confirmed proof refunds bond only");

        uint256 honestBefore = usdc.balanceOf(honestHunter);
        book.claimHunt(pid, realProof);
        assertEq(usdc.balanceOf(honestHunter) - honestBefore, hbond + initialBounty, "A10-01 fix: honest hunter gets bond + bounty");

        // 5) Reviewer fee accounting: all 8 fail reviewers share (fee - huntBounty) without underflow/overpay
        (,,,, uint128 fee,) = book.tally(pid);
        uint256 expectedShare = (uint256(fee) - initialBounty) / 8;
        for (uint256 i = 1; i <= 3; ++i) {
            uint256 b = usdc.balanceOf(voters[i]);
            vm.prank(voters[i]); book.claimFee(pid);
            assertEq(usdc.balanceOf(voters[i]) - b, expectedShare, "fail reviewer fee share matches");
        }
        for (uint256 i = 7; i <= 11; ++i) {
            uint256 b = usdc.balanceOf(voters[i]);
            vm.prank(voters[i]); book.claimFee(pid);
            assertEq(usdc.balanceOf(voters[i]) - b, expectedShare, "honest fail reviewer fee share matches");
        }
    }

    /// A10-01 edge case: Overtake via revokePass also updates huntWinner, triggers challenged(pid),
    /// and fires extendForHunt once.
    function test_A10_01_overtake_via_revokePass_updates_winner_and_extends() public {
        bytes32[] memory initHashes = new bytes32[](1);
        initHashes[0] = keccak256("revoke-overtake");
        (address[] memory tg, bytes[] memory dt) = _one(
            address(rr),
            abi.encodeCall(ReleaseRegistry.endorse, (1, 1 days, 2, 1, keccak256("info2"), bytes32(0), keccak256("wire2"), initHashes))
        );
        bytes32 pid = _propose(0, tg, dt);
        bytes32 canonicalBh = book.canonicalBuildHash(dt);

        address decoyHunter = address(0xD00D02);
        address honestHunter = address(0xBEEF20);
        bytes32 decoyProof = keccak256("decoy-2");
        bytes32 realProof = keccak256("real-2");
        uint256 hbond = book.huntBond();
        usdc.mint(decoyHunter, hbond);
        vm.prank(decoyHunter); usdc.approve(address(book), hbond);
        usdc.mint(honestHunter, hbond);
        vm.prank(honestHunter); usdc.approve(address(book), hbond);
        _huntCR(decoyHunter, pid, decoyProof);
        _huntCR(honestHunter, pid, realProof);

        // 10 reviewers commit: 3 decoy fails, 4 passers, 3 realProof fails
        bytes32 salt = keccak256("audit10-revoke");
        for (uint256 i = 1; i <= 10; ++i) {
            _deposit(voters[i]);
            uint32 bits = (i >= 4 && i <= 7) ? ALL : uint32(ALL ^ (1 << 1));
            uint8 fam = uint8(i % 2);
            bytes32 ev = (i <= 3) ? decoyProof : (i <= 7) ? bytes32(0) : realProof;
            bytes32 ch = book.commitHash(pid, voters[i], bits, fam, canonicalBh, ev, salt);
            vm.prank(voters[i]);
            book.commit(pid, ch);
        }

        (uint64 reviewEnd, uint64 voteEndBefore,) = gov.reviewWindow(pid);
        _to(reviewEnd);

        // 3 decoy reveals -> decoyProof leads at 3
        for (uint256 i = 1; i <= 3; ++i) {
            vm.prank(voters[i]);
            book.reveal(pid, uint32(ALL ^ (1 << 1)), uint8(i % 2), canonicalBh, decoyProof, salt);
        }
        // 4 passers reveal -> passN = 4
        for (uint256 i = 4; i <= 7; ++i) {
            vm.prank(voters[i]);
            book.reveal(pid, ALL, uint8(i % 2), canonicalBh, bytes32(0), salt);
        }
        // 3 honest reveals on realProof -> tied at 3, decoyProof still leads (tie does not overwrite), not challenged (3 <= 4)
        for (uint256 i = 8; i <= 10; ++i) {
            vm.prank(voters[i]);
            book.reveal(pid, uint32(ALL ^ (1 << 1)), uint8(i % 2), canonicalBh, realProof, salt);
        }
        assertTrue(book.huntWinner(pid) == decoyProof, "tie at 3 keeps first winner");
        assertTrue(!book.challenged(pid), "3 <= 4 passers: not challenged yet");

        // Now one passer (voters[4]) revokes pass and confirms realProof -> realProof hits 4, passN drops to 3!
        vm.prank(voters[4]);
        book.revokePass(pid, realProof);

        assertTrue(book.huntWinner(pid) == realProof, "revokePass overtake updates huntWinner to realProof");
        assertEq(uint256(book.huntConfirms(pid, realProof)), 4, "realProof has 4 confirms");
        assertTrue(book.challenged(pid), "4 > 3 passers: now challenged");
        (, uint64 voteEndAfter,) = gov.reviewWindow(pid);
        assertEq(uint256(voteEndAfter), uint256(voteEndBefore) + (gov.testnet() ? 5 minutes : 3 days), "extendForHunt fired via revokePass overtake");

        // Another passer revokes pass -> extendForHunt does NOT double-extend
        vm.prank(voters[5]);
        book.revokePass(pid, realProof);
        (, uint64 voteEndAfter2,) = gov.reviewWindow(pid);
        assertEq(uint256(voteEndAfter2), uint256(voteEndAfter), "extendForHunt is one-shot (no double extension)");
    }

    /// A10-01 edge case: Tie at 4 confirms between two proofs when passN == 3 still sets challenged(pid) == true.
    function test_A10_01_tie_still_challenges_when_max_exceeds_passN() public {
        bytes32[] memory initHashes = new bytes32[](1);
        initHashes[0] = keccak256("tie-case");
        (address[] memory tg, bytes[] memory dt) = _one(
            address(rr),
            abi.encodeCall(ReleaseRegistry.endorse, (1, 1 days, 2, 1, keccak256("info3"), bytes32(0), keccak256("wire3"), initHashes))
        );
        bytes32 pid = _propose(0, tg, dt);
        bytes32 canonicalBh = book.canonicalBuildHash(dt);

        address h1 = address(0xA101);
        address h2 = address(0xA102);
        bytes32 p1 = keccak256("proof-1");
        bytes32 p2 = keccak256("proof-2");
        uint256 hbond = book.huntBond();
        usdc.mint(h1, hbond); vm.prank(h1); usdc.approve(address(book), hbond);
        usdc.mint(h2, hbond); vm.prank(h2); usdc.approve(address(book), hbond);
        _huntCR(h1, pid, p1);
        _huntCR(h2, pid, p2);

        // 11 reviewers: 4 confirm p1, 3 pass, 4 confirm p2
        bytes32 salt = keccak256("audit10-tie");
        for (uint256 i = 1; i <= 11; ++i) {
            _deposit(voters[i]);
            uint32 bits = (i >= 5 && i <= 7) ? ALL : uint32(ALL ^ (1 << 1));
            uint8 fam = uint8(i % 2);
            bytes32 ev = (i <= 4) ? p1 : (i <= 7) ? bytes32(0) : p2;
            bytes32 ch = book.commitHash(pid, voters[i], bits, fam, canonicalBh, ev, salt);
            vm.prank(voters[i]);
            book.commit(pid, ch);
        }

        (uint64 reviewEnd,,) = gov.reviewWindow(pid);
        _to(reviewEnd);

        for (uint256 i = 1; i <= 11; ++i) {
            uint32 bits = (i >= 5 && i <= 7) ? ALL : uint32(ALL ^ (1 << 1));
            bytes32 ev = (i <= 4) ? p1 : (i <= 7) ? bytes32(0) : p2;
            vm.prank(voters[i]);
            book.reveal(pid, bits, uint8(i % 2), canonicalBh, ev, salt);
        }

        assertEq(uint256(book.huntConfirms(pid, p1)), 4, "p1 has 4 confirms");
        assertEq(uint256(book.huntConfirms(pid, p2)), 4, "p2 has 4 confirms");
        assertTrue(book.huntWinner(pid) == p1, "tie keeps incumbent leader p1");
        assertTrue(book.challenged(pid), "max confirms (4) > passN (3) still challenges on tie");
    }
}
