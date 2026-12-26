// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Lane C (fix plan 2026-12-12), batch 1: C-05 draw-seed expiry, C-02 Sybil pool + D1 launch guard (arbiter may overturn
// a verdict inside its appeal window). Functions added by the fix are called with low-level calls so the file also
// compiles and runs against 5399349 for the red baseline (messages starting with "C-05:" / "D1:" / "C-02:").
import {ContractBatchTest} from "./ContractBatch.t.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

contract LaneCBatch1Test is ContractBatchTest {
    address arb = address(0xA4B);

    function _seedOf(uint256 id) internal view returns (uint64 s) {
        (,,,, s,,,) = esc.challenges(id);
    }

    function _challenged(uint256 amount, bytes32 result) internal returns (uint256 id) {
        id = _job(amount, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, result);
        vm.prank(buyer);
        esc.challenge(id);
    }

    /// honest result, V1 (bribed / Sybil) rules "provider wrong": the provider is the wronged side.
    function _falseVerdict() internal returns (uint256 id, address first) {
        id = _challenged(20e6, keccak256("honest result"));
        first = _assign(id);
        vm.prank(first);
        esc.submitVerdict(id, false, bytes32(0));
    }

    function _arbiterOn() internal {
        vm.prank(owner);
        esc.setArbiter(arb);
    }

    function _arb(uint256 id, bool pc) internal returns (bool ok) {
        vm.prank(arb);
        (ok,) = address(appeals).call(abi.encodeWithSignature("arbitrate(uint256,bool)", id, pc));
    }

    // ================================================================== C-05
    /// Nobody draws within 256 blocks (blockhash gone) but the verify window is still open: the draw is re-seeded,
    /// the challenge stays open, and a later draw assigns a verifier. (5399349: the provider was paid at once.)
    function test_C05_expired_seed_reseeds_inside_verify_window() public {
        _three();
        uint256 id = _challenged(20e6, keccak256("garbage"));
        uint256 p0 = usdc.balanceOf(provider);
        vm.roll(vm.getBlockNumber() + 300);
        T += 10 minutes;
        vm.warp(T);
        esc.assignVerifier(id);
        assertTrue(_status(id) == EscrowBase.JobStatus.Challenged, "C-05: expired seed resolved the challenge for the provider");
        assertEq(usdc.balanceOf(provider), p0, "C-05: provider paid on an expired seed");
        assertEq(_seedOf(id), vm.getBlockNumber(), "re-seeded at the current block");
        assertEq(esc.pendingDraws(), 1, "one draw pending");
        address v = _assign(id);
        assertTrue(v != address(0), "a verifier is drawn from the new seed");
        assertEq(esc.pendingDraws(), 0, "draw consumed");
    }

    /// Expired seed after the verify window: 50/50 split (audit #9 rule), bond back; never a provider win.
    function test_C05_expired_seed_after_verify_window_splits() public {
        _three();
        uint256 id = _challenged(20e6, keccak256("garbage"));
        uint256 p0 = usdc.balanceOf(provider);
        uint256 b0 = usdc.balanceOf(buyer);
        vm.roll(vm.getBlockNumber() + 300);
        T += 1 hours + 1;
        vm.warp(T);
        esc.assignVerifier(id);
        assertTrue(_status(id) == EscrowBase.JobStatus.Resolved, "resolved");
        assertEq(usdc.balanceOf(provider) - p0, 10e6 - 200000, "C-05: provider gets half minus the tip, not the whole job");
        assertEq(usdc.balanceOf(buyer) - b0, 10e6 + 2e6, "buyer: other half + its bond");
        assertEq(esc.pendingDraws(), 0, "no draw left");
        assertEq(esc.owed(), 0, "fully paid out");
    }

    /// Same for the appeal draw: an expired seed inside the window is re-seeded instead of lapsing the appeal.
    function test_C05_appeal_expired_seed_reseeds() public {
        _three();
        (uint256 id,) = _garbageVerdict();
        _appeal(provider, id);
        vm.roll(vm.getBlockNumber() + 300);
        T += 10 minutes;
        vm.warp(T);
        appeals.assignVerifier(id);
        (uint8 state,,,, uint64 seed,,,,,,,) = appeals.rounds(id);
        assertTrue(state == 1, "C-05: appeal lapsed because nobody drew within 256 blocks");
        assertEq(seed, vm.getBlockNumber(), "appeal draw re-seeded");
        address v = _drawAppeal(id);
        assertTrue(v != address(0), "V2 drawn from the new seed");
    }

    // ================================================================== D1 launch guard (C-02 option B)
    /// V1 rules falsely against an honest provider; nobody appeals yet. Inside the appeal window the arbiter overturns:
    /// V1's cover is slashed, the provider is made whole (job amount + bond = cover / 2), the rest to the protocol.
    function test_D1_arbiter_overturns_false_verdict_inside_appeal_window() public {
        _three();
        _arbiterOn();
        (uint256 id, address first) = _falseVerdict();
        uint256 p0 = usdc.balanceOf(provider);
        uint256 tip0 = usdc.balanceOf(TIP);
        assertEq(reg.locked(first), 44e6, "V1 cover locked during the window");
        assertTrue(_arb(id, true), "D1: arbiter cannot overturn a verdict inside the appeal window");
        assertEq(reg.stakeOf(first), 6e6, "V1 slashed its 44 USDC cover");
        assertEq(usdc.balanceOf(provider) - p0, 22e6, "provider made whole: job amount + bond");
        assertEq(usdc.balanceOf(TIP) - tip0, 22e6, "rest of the cover to the protocol");
        assertEq(_locks(), 0, "locks released");
        (uint8 state,,,,,,,,,,,) = appeals.rounds(id);
        assertTrue(state == 2, "closed: no appeal, no release afterwards");
        vm.expectRevert(bytes("no appeal open"));
        appeals.appeal(id);
        assertEq(usdc.balanceOf(address(appeals)), 0, "appeals holds nothing");
    }

    /// Arbiter cannot act outside the window, when it is not the arbiter, or once the guard is switched off (one-way).
    function test_D1_arbiter_bounds() public {
        _three();
        _arbiterOn();
        (uint256 id,) = _falseVerdict();
        vm.prank(sybil);
        (bool ok,) = address(appeals).call(abi.encodeWithSignature("arbitrate(uint256,bool)", id, true));
        assertTrue(!ok, "only the arbiter");
        T += 1 hours + 1;
        vm.warp(T);
        assertTrue(!_arb(id, true), "D1: arbiter overturned after the appeal window");
        // a fresh verdict inside its window: works while the guard is on ...
        (uint256 id2,) = _garbageVerdict();
        // ... but not after the owner switched the guard off (and only the owner can)
        vm.prank(arb);
        (ok,) = address(appeals).call(abi.encodeWithSignature("endLaunchGuard()"));
        assertTrue(!ok, "only the owner ends the guard");
        vm.prank(owner);
        (ok,) = address(appeals).call(abi.encodeWithSignature("endLaunchGuard()"));
        assertTrue(ok, "D1: no endLaunchGuard()");
        (bool ok2, bytes memory d) = address(appeals).staticcall(abi.encodeWithSignature("launchGuard()"));
        assertTrue(ok2 && !abi.decode(d, (bool)), "guard off");
        assertTrue(!_arb(id2, false), "guard off: arbiter can no longer overturn");
    }

    /// A captured appeal panel: V1 honest (provider wrong), the provider's Sybil V2 dissents. The arbiter steps in
    /// before V3 rules and upholds: V2's cover is slashed to the protocol, V1 gets the appellant's bond, all unlocked.
    function test_D1_arbiter_upholds_during_captured_appeal() public {
        _three();
        _arbiterOn();
        (uint256 id, address first) = _garbageVerdict();
        _appeal(provider, id);
        address second = _drawAppeal(id);
        vm.prank(second);
        appeals.submitVerdict(id, true, bytes32(0)); // lie
        address third = _drawAppeal(id);
        assertEq(reg.locked(third), 44e6, "V3 drawn and locked");
        uint256 f0 = usdc.balanceOf(first);
        uint256 tip0 = usdc.balanceOf(TIP);
        T += 2 hours; // past the original appeal window: an open appeal can still be ruled on
        vm.warp(T);
        assertTrue(_arb(id, false), "D1: arbiter cannot rule on an open appeal");
        assertEq(reg.stakeOf(second), 6e6, "dissenting V2 slashed");
        assertEq(usdc.balanceOf(TIP) - tip0, 44e6, "slashed cover to the protocol");
        assertEq(usdc.balanceOf(first) - f0, 2e6, "V1 gets the appellant's bond");
        assertEq(_locks(), 0, "V1, V2, V3 unlocked");
        assertEq(appeals.pendingDraws(), 0, "no draw left");
        vm.expectRevert(bytes("not the verifier / too late"));
        vm.prank(third);
        appeals.submitVerdict(id, false, bytes32(0));
    }

    // ================================================================== C-02 (d): liveness floor can be raised
    function test_C02_min_dispute_verifiers_up_to_15() public {
        vm.prank(owner);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("setDisputeParams(uint64,uint8)", uint64(1 hours), uint8(10)));
        assertTrue(ok, "C-02: minDisputeVerifiers capped at 5");
        assertEq(esc.minDisputeVerifiers(), 10, "set");
        vm.prank(owner);
        (ok,) = address(esc).call(abi.encodeWithSignature("setDisputeParams(uint64,uint8)", uint64(1 hours), uint8(16)));
        assertTrue(!ok, "still bounded (15)");
    }

    /// Two captured wallets drawn as V1 and V2: V2 agrees with V1's false verdict and closes the appeal at once. The
    /// arbiter can still overturn inside the appeal window: both covers slashed (stake in unbonding included), the
    /// provider made whole (its appeal bond + job amount + challenge bond), the rest to the protocol.
    function test_D1_arbiter_overturns_after_captured_agreement() public {
        _three();
        _arbiterOn();
        (uint256 id, address first) = _falseVerdict();
        _appeal(provider, id);
        address second = _drawAppeal(id);
        vm.prank(second);
        appeals.submitVerdict(id, false, bytes32(0)); // agrees with V1: appeal closed
        assertEq(_locks(), 0, "covers released by the agreement");
        vm.prank(second);
        reg.requestUnstake(50e6); // tries to run with its stake
        uint256 p0 = usdc.balanceOf(provider);
        uint256 tip0 = usdc.balanceOf(TIP);
        assertTrue(!_arb(id, false), "nothing to uphold");
        assertTrue(_arb(id, true), "D1: two captured wallets outran the guard");
        uint256 unb = reg.getProvider(second).unbonding;
        assertEq(reg.stakeOf(first), 6e6, "V1 slashed");
        assertEq(unb, 6e6, "V2 slashed out of its unbonding stake");
        assertEq(usdc.balanceOf(provider) - p0, 24e6, "provider: appeal bond + job amount + challenge bond");
        assertEq(usdc.balanceOf(TIP) - tip0, 64e6, "rest to the protocol");
        assertTrue(!_arb(id, true), "only once");
        T += 1 hours + 1;
        vm.warp(T);
    }
}
