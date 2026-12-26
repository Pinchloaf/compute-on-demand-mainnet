// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-3 A3-07 (redteam-fixes-3): a confirmed hunt that does not challenge no longer extends the vote; a passer can
// revoke its pass into a confirmation of a registered proof (late-found real bugs).
import "../gov/GovBase.sol";

contract Audit3HuntTest is GovPlan {
    function _cr(bytes32 id, address r, uint32 bits, uint8 fam, bytes32 bh, bytes32 ev, bytes32 salt) internal {
        bytes32 h = book.commitHash(id, r, bits, fam, bh, ev, salt);
        vm.prank(r);
        book.commit(id, h);
    }

    function _tie() internal returns (bytes32 id, bytes32 junk, uint64 ve0) {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        id = _propose(6, ts, ds);
        bytes32 bh = keccak256(abi.encode(p.hashes));
        address hunter = voters[8];
        junk = keccak256("proof");
        usdc.mint(hunter, 10e6);
        vm.prank(hunter);
        usdc.approve(address(book), 10e6);
        _huntCR(hunter, id, junk);
        for (uint256 i = 9; i < 12; ++i) _deposit(voters[i]);
        uint32 bad = ALL & ~uint32(4);
        for (uint256 i; i < 3; ++i) _cr(id, voters[i], ALL, uint8(i % 2), bh, 0, bytes32(i + 1));
        for (uint256 i = 9; i < 12; ++i) _cr(id, voters[i], bad, 0, bh, junk, bytes32(i + 1));
        uint64 re;
        (re, ve0,) = gov.reviewWindow(id);
        _to(re);
        for (uint256 i; i < 3; ++i) {
            vm.prank(voters[i]);
            book.reveal(id, ALL, uint8(i % 2), bh, 0, bytes32(i + 1));
        }
        for (uint256 i = 9; i < 12; ++i) {
            vm.prank(voters[i]);
            book.reveal(id, bad, 0, bh, junk, bytes32(i + 1));
        }
    }

    /// A3-07a: 3 colluders confirm a junk proof that does not challenge (3 v 3): no +3 d extension any more.
    function test_A3_07_unchallenged_hunt_does_not_extend_BLOCKED() public {
        (bytes32 id,, uint64 ve0) = _tie();
        assertTrue(book.huntConfirmed(id) && !book.challenged(id), "confirmed, not a challenge");
        (, uint64 ve1,) = gov.reviewWindow(id);
        assertEq(uint256(ve1), uint256(ve0), "vote not extended");
    }

    /// A3-07b: a passer that re-ran the proof switches sides (revokePass): confirmers now outnumber passers, the
    /// challenge stands, and the hunt extension applies then.
    function test_A3_07_passer_revokes_into_confirmation() public {
        (bytes32 id, bytes32 junk, uint64 ve0) = _tie();
        vm.prank(voters[0]);
        vm.expectRevert(bytes("no such proof"));
        book.revokePass(id, keccak256("unregistered"));
        vm.prank(voters[9]);
        vm.expectRevert(bytes("no pass"));
        book.revokePass(id, junk);
        vm.prank(voters[0]);
        book.revokePass(id, junk);
        (uint8 passN, uint8 failN,,,,) = book.tally(id);
        assertEq(passN, 2, "");
        assertEq(failN, 4, "");
        assertTrue(book.challenged(id), "4 confirmers > 2 passers");
        (, uint64 ve1,) = gov.reviewWindow(id);
        assertTrue(ve1 > ve0, "extended once the challenge stands");
        vm.prank(voters[0]);
        vm.expectRevert(bytes("no pass"));
        book.revokePass(id, junk);
    }
}
