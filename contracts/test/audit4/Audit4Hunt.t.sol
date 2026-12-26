// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-4 PoCs on top of redteam-fixes-3 (8f42a09). Flipped by redteam-fixes-4: every attack asserts BLOCKED.
import "../gov/GovBase.sol";

contract Audit4HuntTest is GovPlan {
    function _sockHunt(bytes32 id, address sock, bytes32 proof) internal {
        usdc.mint(sock, 10e6);
        vm.prank(sock);
        usdc.approve(address(book), 10e6);
        _huntCR(sock, id, proof);
    }

    /// A4-03: revokePass (A3-07b) let one passer withdraw its pass at the last second of the vote, citing ANY registered
    /// hunt proof (a 10 USDC junk hunt from a sock wallet): passN dropped to 2, the review quorum failed at queue and an
    /// approved honest proposal could never be queued. Fixed: a revoked pass leaves the review quorum only when the proof
    /// it confirms challenges at the end (confirmers > remaining passers). The revoker is now a fail (no fee share).
    function test_A4_03_last_second_revokePass_vetoes_an_approved_proposal_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 0, v1.esc.tipBps() - 1);
        bytes32 id = _propose(5, ts, ds);
        bytes32 junk = keccak256("junk proof");
        _sockHunt(id, address(0x50C4), junk);
        _review(id, 3, false, bytes32(0), 0, 0); // 3 passes (reviewer 0 among them)
        _votes(id, 8, 0); // unanimous approval
        (, uint64 ve,) = gov.reviewWindow(id);
        _to(uint256(ve) - 1);
        vm.prank(voters[0]);
        book.revokePass(id, junk); // the last second
        (uint8 passN, uint8 failN,,,,) = book.tally(id);
        assertEq(passN, 2, "passN");
        assertEq(failN, 1, "failN");
        assertTrue(!book.challenged(id), "a junk proof with 1 confirmation does not challenge");
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Succeeded, "the vote passed");
        assertTrue(book.reviewOk(id), "review quorum stands: the revoke did not challenge");
        gov.queue(id);
        _to(gov.proposal(id).eta);
        gov.execute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Executed, "executed");
    }

    /// A4-03 variant: two of three passers collude on the same junk proof: still no challenge (2 confirmations, below
    /// HUNT_CONFIRMS), so the quorum stands. (A majority of ALL passers plus a third confirmer would be a challenge, which is
    /// the unchanged A2-06 rule: confirmers must outnumber passers.)
    function test_A4_03_two_colluding_revokers_on_junk_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 0, v1.esc.tipBps() - 1);
        bytes32 id = _propose(5, ts, ds);
        bytes32 junk = keccak256("junk proof 2");
        _sockHunt(id, address(0x50C5), junk);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        (, uint64 ve,) = gov.reviewWindow(id);
        _to(uint256(ve) - 1);
        vm.prank(voters[0]);
        book.revokePass(id, junk);
        vm.prank(voters[1]);
        book.revokePass(id, junk);
        _voteEnd(id);
        assertTrue(!book.challenged(id), "!book.challenged(id)");
        assertTrue(book.reviewOk(id), "quorum stands");
        gov.queue(id);
    }

    /// A4-03: the honest use of revokePass still works: a real bug confirmed by 2 reviewers that 3 passers missed; one
    /// passer re-runs the proof and switches: 3 confirmations > 2 passers = challenge, and the review quorum is gone.
    function test_A4_03_honest_switch_still_challenges() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 0, v1.esc.tipBps() - 1);
        bytes32 id = _propose(5, ts, ds);
        bytes32 proof = keccak256("real proof");
        _sockHunt(id, address(0x50C6), proof);
        _deposit(voters[3]);
        _deposit(voters[4]);
        _review(id, 5, false, bytes32(0), uint32(3 << 3), proof); // reviewers 3 and 4 fail with the proof (2 confirmations), 0-2 pass
        (uint8 passN,,,,,) = book.tally(id);
        assertEq(passN, 3, "passN");
        assertTrue(!book.challenged(id), "!book.challenged(id)");
        vm.prank(voters[0]);
        book.revokePass(id, proof);
        assertTrue(book.challenged(id), "3 confirmers v 2 passers");
        assertTrue(!book.reviewOk(id), "the switched pass leaves the quorum");
    }
}
