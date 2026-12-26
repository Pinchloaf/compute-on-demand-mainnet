// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// redteam-fixes-4: A4-04 (abstain out of the 40 % penalty denominator) and the A4 probation edge (a passed but never
// executed flag is not a settled flag).
import "../gov/GovBase.sol";

contract Audit4GovTest is GovPlan {
    uint8 constant I_GRACE = 14;

    /// A4-04: a blocking coalition abstained to push an honest G proposer's yes share under 40 % of the votes cast and
    /// take half its bond (4 yes, 2 no, 6 abstain = 33 %). Now the floor is yes / (yes + no) = 67 %: full refund.
    function test_A4_04_abstain_cannot_push_an_honest_proposer_under_the_floor_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(I_GRACE), gov.times(I_GRACE) - 1)));
        bytes32 id = _propose(11, ts, ds);
        assertEq(gov.proposal(id).cls, 3, "class G");
        _review(id, 3, false, bytes32(0), 0, 0);
        for (uint256 i; i < 12; ++i) {
            if (i == 11) continue;
            vm.prank(voters[i]);
            gov.castVote(id, i < 4 ? 1 : i < 6 ? 0 : 2);
        }
        vm.prank(voters[11]);
        gov.castVote(id, 2);
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "defeated (G needs 3/4)");
        uint256 b0 = usdc.balanceOf(voters[11]);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(voters[11]) - b0, 1_000e6, "full refund: abstain is not in the 40 % denominator");
    }

    /// A4-04: the squat penalty itself is unchanged: yes below 40 % of yes+no still loses half.
    function test_A4_04_low_yes_still_penalized() public {
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(I_GRACE), gov.times(I_GRACE) - 1)));
        bytes32 id = _propose(11, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        for (uint256 i; i < 11; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, i < 3 ? 1 : i < 8 ? 0 : 2); // 3 yes, 5 no, 3 abstain: 37.5 % of yes+no
        }
        _voteEnd(id);
        uint256 b0 = usdc.balanceOf(voters[11]);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(voters[11]) - b0, 500e6, "half");
    }

    /// A4 probation edge: a flag that PASSED its vote but was never queued expired after GRACE and then counted as
    /// "ended", so activate() could end probation of a registry the electorate had voted to flag. Now an Expired flag is
    /// not settled (fail-safe: the registry stays on probation).
    function test_A4_probation_passed_but_never_executed_flag_keeps_probation_BLOCKED() public {
        Plan memory p = _plan();
        (bytes32 rel,,) = _approveRelease(p);
        CoreSet memory s2 = _deployV2(p);
        _to(uint256(gov.proposal(rel).doneAt) + gov.flagWindow() - 1);
        usdc.mint(voters[7], gov.proposal(rel).bond);
        vm.startPrank(voters[7]);
        usdc.approve(address(gov), gov.proposal(rel).bond);
        bytes32 f = gov.proposeFlag(rel, keccak256("hidden mint()"));
        vm.stopPrank();
        _votes(f, 11, 0);
        _voteEnd(f);
        assertTrue(gov.state(f) == Governor.State.Succeeded, "flag passed");
        _age(gov.times(I_GRACE) + 1 + gov.flagWindow() + gov.times(10));
        assertTrue(gov.state(f) == Governor.State.Expired, "never queued: expired");
        assertTrue(!gov.flagSettled(rel), "an expired (passed) flag is not settled");
        vm.expectRevert(bytes("flag window"));
        pr.activate(address(s2.reg));
    }
}
