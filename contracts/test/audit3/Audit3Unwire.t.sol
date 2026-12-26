// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-3 PoCs on top of redteam-fixes-2 (8555ce8). Every test PASSES while the issue exists (VULNERABLE).
// Flipped by redteam-fixes-3: BLOCKED.
import "../gov/GovBase.sol";

contract Audit3UnwireTest is GovPlan {
    address[12] mig;

    /// A3-01: unwire (A2-04 fix) is triggered by ANY non-usable release, including an honest set revoked by a class R
    /// vote (2/3, 20 %, 7 voters, no time window) or flagged by a class F vote. It removes every V2 staker's voting power
    /// for good: anyone purges them, the registry can never be re-added, and re-staking in V1 restarts the stake age.
    /// An R-level coalition therefore reshapes the electorate, a G-level effect (cf. PROPOSER_AGE / STAKE_AGE raises).
    function test_A3_01_R_revoke_unwires_honest_V2_electorate_BLOCKED() public {
        Plan memory p = _plan();
        (bytes32 rel,,) = _approveRelease(p);
        uint256 setIdx = rr.count() - 2;
        CoreSet memory s2 = _deployV2(p);
        _activateSet(rel, s2); // A3-03: the honest set survived its flag window
        // honest migration: 12 stakers move to V2 (100 USDC each) and age
        for (uint256 i; i < 12; ++i) {
            mig[i] = address(uint160(0xA3000 + i));
            _regOn(s2, mig[i], abi.encodePacked(hex"002408011220", bytes2(uint16(0xB000 + i))), uint256(1) << CAP_CPU, 100e6);
        }
        _age(gov.times(1) + 1 hours);
        assertEq(gov.weightAt(mig[0], T - 1), 100e6, "V2 staker has full power");

        // class R revoke of the honest V2 entry: 8 yes / 4 no from V1 voters, V2 stakers passive
        (address[] memory ts, bytes[] memory ds) = _one(address(rr), abi.encodeCall(ReleaseRegistry.revoke, (setIdx)));
        bytes32 id = _propose(6, ts, ds);
        assertEq(gov.proposal(id).cls, 2, "revoke is class R");
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 4); // 66.7 %: passes R (2/3); a G vote would need 3/4
        _queueAndExecute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Executed, "R revoke executed");
        assertTrue(!rr.isUsable(address(s2.reg)), "honest V2 no longer usable");

        uint256 tot0 = snap.totalAt(block.timestamp);
        vm.prank(address(0xBEEF)); // anyone: refused, the entry was revoked, not flagged
        vm.expectRevert(bytes("flag or G vote"));
        pr.unwire(address(s2.reg));
        vm.expectRevert(bytes("not removed"));
        snap.purge(address(s2.reg), mig[0]);
        assertEq(snap.totalAt(block.timestamp), tot0, "electorate intact");
        _age(1 hours);
        assertEq(gov.weightAt(mig[0], T - 1), 100e6, "V2 staker keeps its vote");

        // removing it after a plain revoke is a class G decision
        (ts, ds) = _one(address(pr), abi.encodeCall(ParamRegistry.unwire, (address(s2.reg))));
        bytes32 g = _propose(5, ts, ds);
        assertEq(gov.proposal(g).cls, 3, "unwire after a revoke is class G");
        _review(g, 3, false, bytes32(0), 0, 0);
        _votes(g, 11, 0);
        _queueAndExecute(g, ts, ds);
        assertTrue(snap.removed(address(s2.reg)), "removed by the G vote");
    }

    /// A3-01: a FLAG_WINDOW change (raise or cut) is class G, so an S vote cannot re-open old proposals to flags.
    function test_A3_01_flag_window_raise_is_class_G() public {
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(13) /* FLAG_WINDOW */, gov.flagWindow() * 2)));
        bytes32 id = _propose(5, ts, ds);
        assertEq(gov.proposal(id).cls, 3, "FLAG_WINDOW raise = class G");
    }
}
