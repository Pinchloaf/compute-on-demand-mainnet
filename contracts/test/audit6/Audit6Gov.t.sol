// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-6 PoCs on top of redteam-fixes-5 (44bbedf). Flipped by redteam-fixes-6: every attack asserts BLOCKED.
import "../gov/GovBase.sol";
import "../../src/gov/IGovCore.sol";

contract Audit6GovTest is GovPlan {
    /// A6-01: Two parallel Class S proposals raising VOTE_S (P1 to 2x, P2 to 1.1x) both classify as Class S, tier 1.
    /// Once P1 executes, P2 becomes a decrease (2x -> 1.1x). Fixed: Governor.setTime re-checks direction against the
    /// executing proposal's class and tier; P2 reverts inside the timelock and goes to Failed while VOTE_S stays at 2x.
    function test_A6_01_parallel_setTime_raise_executes_as_class_G_decrease_on_class_S_BLOCKED() public {
        uint256 cur = gov.times(GovTypes.VOTE_S);
        uint256 up2 = cur * 2;
        uint256 up11 = (cur * 11) / 10;
        (address[] memory t1, bytes[] memory d1) = _one(address(gov), abi.encodeCall(Governor.setTime, (GovTypes.VOTE_S, up2)));
        (address[] memory t2, bytes[] memory d2) = _one(address(gov), abi.encodeCall(Governor.setTime, (GovTypes.VOTE_S, up11)));

        bytes32 p1 = _propose(5, t1, d1);
        assertEq(uint256(gov.proposal(p1).cls), uint256(GovTypes.S), "p1 is Class S");
        _review(p1, 3, false, bytes32(0), 0, 0);
        bytes32 p2 = _propose(6, t2, d2);
        assertEq(uint256(gov.proposal(p2).cls), uint256(GovTypes.S), "p2 is Class S");
        assertEq(uint256(gov.proposal(p2).tier), 1, "p2 is tier 1");
        _review(p2, 3, false, bytes32(0), 0, 0);
        _votes(p1, 6, 4);
        _votes(p2, 6, 4);
        _voteEnd(p2);

        gov.queue(p1);
        gov.queue(p2);
        _to(gov.proposal(p2).eta);

        gov.execute(p1, t1, d1);
        assertEq(gov.times(GovTypes.VOTE_S), up2, "p1 raised VOTE_S to 2x");

        gov.execute(p2, t2, d2);
        assertTrue(gov.state(p2) == Governor.State.Failed, "p2 failed on direction/class re-check");
        assertEq(gov.times(GovTypes.VOTE_S), up2, "VOTE_S stays at 2x");
    }

    /// A6-01 variant: a parallel Class S raise on TL_T0 that becomes a no-op (v == cur) also fails under Class S, while
    /// a genuine Class G tier-3 decrease still executes cleanly.
    function test_A6_01_noop_class_S_blocked_and_class_G_decrease_still_works() public {
        uint256 cur = gov.times(GovTypes.TL_T0 + 1);
        uint256 up = cur + cur / 4;
        (address[] memory t1, bytes[] memory d1) = _one(address(gov), abi.encodeCall(Governor.setTime, (GovTypes.TL_T0 + 1, up)));
        bytes32 p1 = _propose(5, t1, d1);
        _review(p1, 3, false, bytes32(0), 0, 0);
        bytes32 p2 = _propose(6, t1, d1);
        _review(p2, 3, false, bytes32(0), 0, 0);
        _votes(p1, 6, 4);
        _votes(p2, 6, 4);
        _voteEnd(p2);
        gov.queue(p1);
        gov.queue(p2);
        _to(gov.proposal(p2).eta);
        gov.execute(p1, t1, d1);
        assertEq(gov.times(GovTypes.TL_T0 + 1), up, "p1 raised TL_T0");
        gov.execute(p2, t1, d1);
        assertTrue(gov.state(p2) == Governor.State.Failed, "p2 became no-op and failed");

        // genuine Class G tier-3 decrease still succeeds
        (address[] memory tg, bytes[] memory dg) = _one(address(gov), abi.encodeCall(Governor.setTime, (GovTypes.TL_T0 + 1, cur)));
        bytes32 pg = _propose(7, tg, dg);
        assertEq(uint256(gov.proposal(pg).cls), uint256(GovTypes.G), "pg is Class G");
        assertEq(uint256(gov.proposal(pg).tier), 3, "pg is tier 3");
        _review(pg, 3, false, bytes32(0), 0, 0);
        _votes(pg, 10, 0);
        _voteEnd(pg);
        gov.queue(pg);
        _to(gov.proposal(pg).eta);
        gov.execute(pg, tg, dg);
        assertTrue(gov.state(pg) == Governor.State.Executed, "Class G decrease executed");
        assertEq(gov.times(GovTypes.TL_T0 + 1), cur, "TL_T0 restored");
    }
}
