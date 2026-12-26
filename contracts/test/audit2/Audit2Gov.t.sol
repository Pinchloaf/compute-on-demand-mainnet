// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-2 governance PoCs. Flipped by redteam-fixes-2: each test asserts the attack is BLOCKED.
import {GovPlan} from "../gov/GovBase.sol";
import {Governor} from "../../src/gov/Governor.sol";
import {ParamRegistry} from "../../src/gov/ParamRegistry.sol";
import {ReleaseRegistry} from "../../src/gov/ReleaseRegistry.sol";

contract Audit2GovTest is GovPlan {
    uint8 constant I_STAKE_AGE = 1;
    uint8 constant I_GRACE = 14;
    uint8 constant I_RAISE = 17;

    function _fund(address w, uint256 a, address spender) internal {
        usdc.mint(w, a);
        vm.prank(w);
        usdc.approve(spender, a);
    }

    function _timeBatch(uint8 i, uint256 v) internal view returns (address[] memory, bytes[] memory) {
        return _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(i), v)));
    }

    /// A2-01a BLOCKED: a no-op G payload is refused at propose time; a real low-turnout G squat loses half its bond, its
    /// proposer cannot re-open the class for COOLDOWN, and the slot frees itself when the squat ends (no settle call needed).
    function test_A2_01a_G_slot_squat_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _timeBatch(I_GRACE, gov.times(I_GRACE));
        _fund(voters[5], 1_100e6, address(gov));
        vm.prank(voters[5]);
        vm.expectRevert(bytes("no-op"));
        gov.propose(ts, ds, bytes32(0));
        (address[] memory ns, bytes[] memory nd) = _setBatch(0, 0, v1.esc.tipBps());
        vm.prank(voters[5]);
        vm.expectRevert(bytes("no-op"));
        gov.propose(ns, nd, bytes32(0)); // ParamRegistry.set to the current value

        (ts, ds) = _timeBatch(I_GRACE, gov.times(I_GRACE) - 1); // smallest real G change
        bytes32 id = _propose(5, ts, ds);
        assertEq(gov.proposal(id).cls, 3, "class G");
        (address[] memory hs, bytes[] memory hd) = _one(address(pr), abi.encodeCall(ParamRegistry.set, (0, uint8(23), uint256(uint160(address(0xBEEF))))));
        _fund(voters[8], 1_100e6, address(gov)); // G bond + review fee
        vm.prank(voters[8]);
        vm.expectRevert(bytes("too many open proposals"));
        gov.propose(hs, hd, bytes32(0)); // while the squat is live the one G slot is taken (by design)

        _review(id, 3, false, bytes32(0), 0, 0);
        vm.prank(voters[5]);
        gov.castVote(id, 1);
        vm.prank(voters[6]);
        gov.castVote(id, 1);
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "defeated");
        uint256 b0 = usdc.balanceOf(voters[5]);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(voters[5]) - b0, 500e6, "below the G quorum: half the bond is lost");

        (ts, ds) = _timeBatch(I_STAKE_AGE, gov.times(I_STAKE_AGE) - 1);
        _fund(voters[5], 1_000e6, address(gov));
        vm.prank(voters[5]);
        vm.expectRevert(bytes("proposer cooling down"));
        gov.propose(ts, ds, bytes32(0));
        vm.prank(voters[8]);
        gov.propose(hs, hd, bytes32(0)); // the honest G proposal gets the slot in the same block
    }

    /// The slot frees itself at the end of the squat even if nobody settles it (A2-08 lazy settle).
    function test_A2_01a_slot_frees_without_settle() public {
        (address[] memory ts, bytes[] memory ds) = _timeBatch(I_GRACE, gov.times(I_GRACE) - 1);
        bytes32 id = _propose(5, ts, ds);
        _voteEnd(id);
        (address[] memory hs, bytes[] memory hd) = _one(address(pr), abi.encodeCall(ParamRegistry.set, (0, uint8(23), uint256(uint160(address(0xBEEF))))));
        _fund(voters[8], 1_100e6, address(gov)); // G bond + review fee
        vm.prank(voters[8]);
        bytes32 h = gov.propose(hs, hd, bytes32(0));
        assertEq(gov.proposal(h).bond, 1_000e6, "");
        assertEq(gov.openCount(3), 1, "");
    }

    /// A2-01b BLOCKED: a revoke must name a live endorsed entry, and revoke-only batches do not take R slots or scale bonds.
    function test_A2_01b_revoke_only_cannot_squat_R_slots_BLOCKED() public {
        (address[] memory t1, bytes[] memory d1) = _one(address(rr), abi.encodeCall(ReleaseRegistry.revoke, (uint256(999))));
        _fund(voters[5], 1_100e6, address(gov));
        vm.prank(voters[5]);
        vm.expectRevert(bytes("revoke: not endorsed"));
        gov.propose(t1, d1, bytes32(0));
        Plan memory p = _plan();
        _approveRelease(p); // entries 0 (set) and 1 (node release)
        (t1, d1) = _one(address(rr), abi.encodeCall(ReleaseRegistry.revoke, (uint256(0))));
        (address[] memory t2, bytes[] memory d2) = _one(address(rr), abi.encodeCall(ReleaseRegistry.revoke, (uint256(1))));
        bytes32 a = _propose(5, t1, d1);
        bytes32 b = _propose(7, t2, d2);
        assertEq(gov.proposal(a).bond, 500e6, "base R bond");
        assertEq(gov.proposal(b).bond, 500e6, "");
        assertEq(gov.openCount(2), 0, "revoke-only batches do not count against the R cap");
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 103);
        _fund(voters[8], 1_100e6, address(gov)); // G bond + review fee
        vm.prank(voters[8]);
        bytes32 e = gov.propose(ts, ds, bytes32(0));
        assertEq(gov.proposal(e).bond, 500e6, "endorse not blocked, not scaled");
    }

    /// A2-02 BLOCKED: the quorum denominator is the sum of capped per-wallet power, the same cap as votes. A unanimous G
    /// vote of every staker passes after MAX_STAKE was raised and everyone staked 400.
    function test_A2_02_capped_denominator_G_quorum_reachable_BLOCKED() public {
        _passSet(22, 200e6);
        _passSet(22, 400e6);
        assertEq(v1.reg.maxStakePerWallet(), 400e6, "max stake raised by two S votes");
        for (uint256 i; i < NV; ++i) {
            _fund(voters[i], 350e6, address(v1.reg));
            vm.prank(voters[i]);
            v1.reg.addStake(350e6);
        }
        _age(1 hours);
        (address[] memory ts, bytes[] memory ds) = _timeBatch(I_GRACE, gov.times(I_GRACE) - 1);
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, NV, 0);
        Governor.Proposal memory q = gov.proposal(id);
        assertEq(q.forV, NV * 100e6, "weights capped at 100 each");
        assertEq(snap.totalAt(q.snap), NV * 100e6 + 10e6, "denominator capped the same way");
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Succeeded, "unanimous G vote passes");
    }

    function _setBatchA(uint8 p, uint256 v) internal view returns (address[] memory, bytes[] memory) {
        return _setBatch(0, p, v);
    }

    function _passSet(uint8 p, uint256 v) internal returns (bytes32) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, p, v);
        return _pass(ts, ds);
    }

    function _passTime(uint8 i, uint256 v) internal returns (bytes32) {
        (address[] memory ts, bytes[] memory ds) = _timeBatch(i, v);
        return _pass(ts, ds);
    }

    function _proposeSet(uint256 who, uint8 p, uint256 v) internal returns (bytes32) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, p, v);
        return _propose(who, ts, ds);
    }

    /// A2-03 BLOCKED: raising RAISE_INTERVAL (and every other remedy-path time) is class G.
    function test_A2_03_remedy_path_raises_are_class_G_BLOCKED() public {
        uint8[7] memory idx = [I_RAISE, uint8(16), 8, 3, 6, 11, 15]; // RAISE_INTERVAL, SWING, VOTE_F, REVIEW_R, VOTE_R, TL_T2, COOLDOWN
        for (uint256 k; k < idx.length; ++k) {
            uint256 cur = gov.times(idx[k]);
            uint256 v = idx[k] == 16 ? cur + 1 : cur * 2;
            (address[] memory ts, bytes[] memory ds) = _timeBatch(idx[k], v);
            bytes32 id = _propose(5 + (k % 3), ts, ds);
            assertEq(gov.proposal(id).cls, 3, "raise is class G");
            _voteEnd(id);
        }
        (address[] memory s1, bytes[] memory s2) = _timeBatch(5, gov.times(5) * 2); // VOTE_S raise stays class S
        _age(1 hours);
        bytes32 sid = _propose(9, s1, s2);
        assertEq(gov.proposal(sid).cls, 1, "class S");
    }

    /// A2-05 BLOCKED: the proposer cannot flag its own executed proposal; an honest flagger can.
    function test_A2_05_self_flag_refused_BLOCKED() public {
        bytes32 id = _passSet(0, 250); // proposer = voter 5
        uint256 bond = gov.proposal(id).bond;
        _fund(voters[5], bond, address(gov));
        vm.prank(voters[5]);
        vm.expectRevert(bytes("own proposal"));
        gov.proposeFlag(id, bytes32(0));
        _fund(voters[6], bond, address(gov));
        vm.prank(voters[6]);
        gov.proposeFlag(id, keccak256("real evidence"));
    }

    /// A2-08 BLOCKED: ended proposals are settled lazily at propose time, so bonds scale with live proposals only.
    function test_A2_08_unsettled_proposals_do_not_inflate_bond_BLOCKED() public {
        bytes32 a = _proposeSet(5, 0, 250);
        bytes32 b = _proposeSet(6, 0, 150);
        _voteEnd(b);
        assertTrue(gov.state(a) == Governor.State.Defeated && gov.state(b) == Governor.State.Defeated, "both ended");
        bytes32 c = _proposeSet(7, 0, 240);
        assertEq(gov.proposal(c).bond, 50e6, "1 x bondS with zero live proposals");
        assertEq(gov.openCount(1), 1, "");
    }
}
