// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-3 governance PoCs on top of redteam-fixes-2 (8555ce8). Every test PASSES while the issue exists (VULNERABLE).
import "../gov/GovBase.sol";

contract Audit3GovTest is GovPlan {
    uint8 constant I_GRACE = 14;
    uint8 constant I_COOLDOWN = 15;

    function _fund(address w, uint256 a) internal {
        usdc.mint(w, a);
        vm.prank(w);
        usdc.approve(address(gov), a);
    }

    /// A3-06 (A2-01 residual, sharper than listed): the half-bond / cooldown penalty applies only BELOW the class quorum.
    /// When honest voters defeat a G squat they themselves lift its turnout over 30 %, so the squatter gets the WHOLE bond
    /// back, no proposer cooldown, and re-takes the single G slot in the block the squat ends. Honest voters must pick
    /// between letting the squat stand unopposed (500 USDC per cycle) and making it free. The remedy path stays blocked.
    function test_A3_06_honest_no_votes_refund_the_G_squatter_BLOCKED() public {
        address sq = voters[11];
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(I_GRACE), gov.times(I_GRACE) - 1)));
        bytes32 id = _propose(11, ts, ds); // smallest real class G change
        assertEq(gov.proposal(id).cls, 3, "class G");
        (address[] memory hs, bytes[] memory hd) = _one(address(pr), abi.encodeCall(ParamRegistry.set, (0, uint8(23), uint256(uint160(address(0xBEEF))))));
        _fund(voters[8], 1_100e6);
        vm.prank(voters[8]);
        vm.expectRevert(bytes("too many open proposals"));
        gov.propose(hs, hd, bytes32(0)); // honest remedy blocked

        _review(id, 3, false, bytes32(0), 0, 0); // 3 colluding reviewers (voters 0-2)
        for (uint256 i; i < 3; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, 1);
        }
        vm.prank(sq);
        gov.castVote(id, 1);
        for (uint256 i = 3; i < 11; ++i) { // the honest majority defeats it
            vm.prank(voters[i]);
            gov.castVote(id, 0);
        }
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "defeated");
        uint256 b0 = usdc.balanceOf(sq);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(sq) - b0, 500e6, "yes below 40 % of the votes cast: half the bond");
        assertTrue(gov.proposerUntil(sq, 3) > block.timestamp, "proposer cooldown after the defeat");

        // same block: the squatter cannot re-take the slot; the honest proposal can
        (ts, ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(I_COOLDOWN), gov.times(I_COOLDOWN) - 1)));
        _fund(sq, 1_100e6);
        vm.prank(sq);
        vm.expectRevert(bytes("proposer cooling down"));
        gov.propose(ts, ds, bytes32(0));
        vm.prank(voters[8]);
        gov.propose(hs, hd, bytes32(0));
    }

    /// A3-06: an honest G proposal that fails narrowly (quorum met, yes >= 40 %) gets its whole bond back (only the
    /// COOLDOWN applies to the proposer for the class).
    function test_A3_06_narrow_honest_fail_full_refund() public {
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(I_GRACE), gov.times(I_GRACE) - 1)));
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 7, 5); // 58 %: below the 3/4 G bar
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "defeated");
        uint256 b0 = usdc.balanceOf(voters[5]);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(voters[5]) - b0, 1_000e6, "full refund");
        assertTrue(gov.proposerUntil(voters[5], 3) > block.timestamp, "cooldown only");
        _age(gov.times(I_COOLDOWN) + 1);
        (ts, ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(I_COOLDOWN), gov.times(I_COOLDOWN) - 1)));
        _propose(5, ts, ds); // may propose again after COOLDOWN
    }
}
