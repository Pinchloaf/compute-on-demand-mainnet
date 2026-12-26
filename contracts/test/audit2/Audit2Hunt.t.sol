// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-2 RT2-01b residual. Flipped by redteam-fixes-2: asserts the attack is BLOCKED.
import "../gov/GovBase.sol";

contract Audit2HuntTest is GovPlan {
    function _cr(bytes32 id, address r, uint32 bits, uint8 fam, bytes32 bh, bytes32 ev, bytes32 salt) internal {
        bytes32 h = book.commitHash(id, r, bits, fam, bh, ev, salt);
        vm.prank(r);
        book.commit(id, h);
    }

    /// RT2-01b, assessed: 3 colluding aged verifiers (none of them the hunter or the proposer; the hunter is a 4th wallet
    /// of the same group) "confirm" a junk proof. An honest release with 8 yes / 4 no (66.7 %: passes class R) is judged
    /// as class G (75 %) and DEFEATED. On top, 3 fails tie 3 honest passes, so the failers are the canonical side and take
    /// the remaining review fee while the honest passers get nothing; the hunter takes the bounty. Cost: gas plus four
    /// aged-verifier stakes/deposits, all returned.
    function test_A2_06_three_colluders_tie_is_not_a_challenge_BLOCKED() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        bytes32 bh = keccak256(abi.encode(p.hashes));
        address hunter = voters[8];
        bytes32 junk = keccak256("not a real proof");
        usdc.mint(hunter, 10e6);
        vm.prank(hunter);
        usdc.approve(address(book), 10e6);
        _huntCR(hunter, id, junk);
        for (uint256 i = 9; i < 12; ++i) _deposit(voters[i]);
        uint32 bad = ALL & ~uint32(4);
        for (uint256 i; i < 3; ++i) _cr(id, voters[i], ALL, uint8(i % 2), bh, 0, bytes32(i + 1));
        for (uint256 i = 9; i < 12; ++i) _cr(id, voters[i], bad, 0, bh, junk, bytes32(i + 1));
        (uint64 re,,) = gov.reviewWindow(id);
        _to(re);
        for (uint256 i; i < 3; ++i) {
            vm.prank(voters[i]);
            book.reveal(id, ALL, uint8(i % 2), bh, 0, bytes32(i + 1));
        }
        for (uint256 i = 9; i < 12; ++i) {
            vm.prank(voters[i]);
            book.reveal(id, bad, 0, bh, junk, bytes32(i + 1));
        }
        assertTrue(!book.challenged(id) && book.reviewOk(id), "3 confirmers vs 3 passers: not a challenge (A2-06)");
        _votes(id, 8, 4);
        Governor.Proposal memory q = gov.proposal(id);
        assertTrue(q.forV * 3 >= (q.forV + q.againstV) * 2, "8/12 passes class R");
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Succeeded, "honest release passes as class R");
        // fee: on a tie the passers are canonical; the colluders get nothing
        vm.prank(voters[9]);
        vm.expectRevert(bytes("not canonical"));
        book.claimFee(id);
        uint256 b0 = usdc.balanceOf(voters[0]);
        vm.prank(voters[0]);
        book.claimFee(id);
        assertTrue(usdc.balanceOf(voters[0]) > b0, "honest passer paid");
        uint256 h0 = usdc.balanceOf(hunter);
        book.claimHunt(id, junk);
        assertEq(usdc.balanceOf(hunter) - h0, 10e6, "hunt bond back, no bounty (the challenge did not stand)");
    }

    /// A 4th confirmer (4 > 3 passers) makes the challenge stand: class bump and bounty as before.
    function test_A2_06_majority_confirmers_still_challenge() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        bytes32 bh = keccak256(abi.encode(p.hashes));
        address hunter = voters[7];
        bytes32 junk = keccak256("proof");
        usdc.mint(hunter, 10e6);
        vm.prank(hunter);
        usdc.approve(address(book), 10e6);
        _huntCR(hunter, id, junk);
        for (uint256 i = 8; i < 12; ++i) _deposit(voters[i]);
        uint32 bad = ALL & ~uint32(4);
        for (uint256 i; i < 3; ++i) _cr(id, voters[i], ALL, uint8(i % 2), bh, 0, bytes32(i + 1));
        for (uint256 i = 8; i < 12; ++i) _cr(id, voters[i], bad, 0, bh, junk, bytes32(i + 1));
        (uint64 re,,) = gov.reviewWindow(id);
        _to(re);
        for (uint256 i; i < 3; ++i) {
            vm.prank(voters[i]);
            book.reveal(id, ALL, uint8(i % 2), bh, 0, bytes32(i + 1));
        }
        for (uint256 i = 8; i < 12; ++i) {
            vm.prank(voters[i]);
            book.reveal(id, bad, 0, bh, junk, bytes32(i + 1));
        }
        assertTrue(book.challenged(id), "4 confirmers > 3 passers");
        _voteEnd(id);
        uint256 h0 = usdc.balanceOf(hunter);
        book.claimHunt(id, junk);
        assertTrue(usdc.balanceOf(hunter) - h0 > 10e6, "bond + bounty");
    }
}
