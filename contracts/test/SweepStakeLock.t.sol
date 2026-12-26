// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Sweep 2026-12-12 (SWEEP-C1/C2/C3) regressions. The PoCs (sweep-pocs 90de100, adapted copy in
// /workspace/cod-work/contracts/SweepStakeLockOrig.t.sol) fail on this branch. Root cause was createJob locking the provider's
// deposit without its consent; it is now locked at commitResult (the provider's own act), disputable jobs need
// amount >= minDisputableAmount, the draw seed no longer includes block.number (the caller could grind it), and the
// repeat-offender slash goes to the tip recipient instead of the buyer.
import {AuditRegression} from "./AuditRegression.t.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

contract SweepStakeLock is AuditRegression {
    address h1 = address(0x1111);
    address h2 = address(0x2222);
    address h3 = address(0x3333);
    address s1 = address(0x5555); // attacker-controlled (aged, staked) verifier wallet

    /// Opens n disputable-sized jobs (and n dust jobs) to target; none may lock its stake.
    function _tryLock(address target, uint256 n, uint256 deadline) internal {
        uint256 f0 = reg.freeStake(target);
        usdc.mint(buyer, 10e6);
        vm.prank(buyer);
        usdc.approve(address(esc), type(uint256).max);
        uint256 min = esc.minDisputableAmount();
        for (uint256 i = 0; i < n; i++) {
            vm.prank(buyer);
            esc.createJob(target, 1, deadline, keccak256(abi.encode("dust", target, i)), CAP_CPU, false);
            vm.prank(buyer);
            esc.createJob(target, min, deadline, keccak256(abi.encode("min", target, i)), CAP_CPU, false);
        }
        assertEq(reg.freeStake(target), f0, "SWEEP fixed: a buyer cannot lock someone else's stake");
        assertEq(reg.locked(target), 0, "no lock");
    }

    function test_SWEEP_C1_fixed_locks_cannot_empty_the_pool_challenge_gets_a_verifier() public {
        _strict();
        _reg(h1, hex"00240801122011", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"00240801122022", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 p0 = usdc.balanceOf(provider);
        uint256 id = _job(20e6, CAP_CPU);
        assertTrue(esc.disputable(id), "disputable");
        _commit(id);
        _tryLock(h1, 15, T + 30 days);
        _tryLock(h2, 15, T + 30 days);
        vm.prank(buyer);
        esc.challenge(id);
        address v = _assign(id);
        assertTrue(v == h1 || v == h2, "an honest verifier is drawn");
        vm.prank(v);
        esc.submitVerdict(id, true, bytes32(0));
        assertTrue(usdc.balanceOf(provider) > p0, "honest provider paid; the work was not free");
    }

    function test_SWEEP_C2_fixed_attacker_cannot_change_the_draw_after_the_seed() public {
        _strict();
        _reg(h1, hex"00240801122011", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"00240801122022", uint256(1) << CAP_CPU, 50e6);
        _reg(h3, hex"00240801122033", uint256(1) << CAP_CPU, 50e6);
        _reg(s1, hex"00240801122055", uint256(1) << CAP_CPU, 50e6);
        _age();
        // find a dispute whose fair draw is an honest verifier (else the attacker needs nothing)
        uint256 id;
        address w;
        for (uint256 k = 0; k < 12; k++) {
            id = _job(1e6, CAP_CPU);
            _commit(id);
            vm.prank(buyer);
            esc.challenge(id);
            (,,,, uint64 seedBlock, uint64 challengedAt, uint32 poolN,) = esc.challenges(id);
            vm.roll(vm.getBlockNumber() + 1);
            w = reg.drawVerifier(keccak256(abi.encode(blockhash(seedBlock), id, uint8(1))), poolN, CAP_CPU, [buyer, provider, address(0), address(0)], challengedAt, 2 * 1e6 + 2 * esc.bondFor(buyer, 1e6));
            if (w != s1 && w != address(0)) break;
            esc.assignVerifier(id);
            address v0 = _verifierOf(id);
            vm.prank(v0);
            esc.submitVerdict(id, true, bytes32(0));
            T += 30 days; // the buyer's challenge cooldown grows with each lost challenge
            vm.warp(T);
        }
        assertTrue(w != s1 && w != address(0), "found an honest-first draw");
        _tryLock(w, 20, T + 1);
        vm.roll(vm.getBlockNumber() + 5); // a later draw block changes nothing either (no block.number in the seed)
        esc.assignVerifier(id);
        assertTrue(_verifierOf(id) == w, "SWEEP-C2 fixed: the fair draw stands");
    }

    function test_SWEEP_C3_fixed_nobody_can_freeze_a_providers_stake() public {
        _strict();
        _reg(h1, hex"00240801122011", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"00240801122022", uint256(1) << CAP_CPU, 50e6);
        _age();
        _tryLock(provider, 10, T + 30 days);
        vm.prank(buyer);
        uint256 real = esc.createJob(provider, 5e6, T + 600, keccak256("real"), CAP_CPU, false);
        assertTrue(esc.disputable(real), "real jobs stay disputable");
        vm.prank(provider);
        reg.requestUnstake(1e6); // free stake can still be unbonded
    }

    function test_SWEEP_dust_jobs_are_not_disputable() public {
        _strict();
        _reg(h1, hex"00240801122011", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"00240801122022", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 min = esc.minDisputableAmount();
        vm.prank(buyer);
        uint256 a = esc.createJob(provider, min - 1, T + 600, keccak256("a"), CAP_CPU, false);
        assertTrue(!esc.disputable(a), "below the minimum: not disputable");
        vm.prank(buyer);
        vm.expectRevert(bytes("job would not be disputable"));
        esc.createJob(provider, min - 1, T + 600, keccak256("b"), CAP_CPU, true);
        vm.prank(owner);
        vm.expectRevert(bytes("bounds"));
        esc.setMinDisputableAmount(0);
    }

    function test_SWEEP_deposit_locked_at_commit_and_commit_needs_it_free() public {
        _strict();
        _reg(h1, hex"00240801122011", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"00240801122022", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 id = _job(5e6, CAP_CPU);
        (,,, uint128 dep,) = esc.terms(id);
        assertEq(reg.locked(provider), 0, "nothing locked at createJob");
        _commit(id);
        assertEq(reg.locked(provider), dep, "deposit locked at commit");
        // a provider that unbonded its deposit before committing cannot commit (buyer refunded at the deadline)
        uint256 id2 = _job(5e6, CAP_CPU);
        uint256 free = reg.freeStake(provider);
        vm.prank(provider);
        reg.requestUnstake(free);
        vm.prank(provider);
        vm.expectRevert(bytes("stake not free"));
        esc.commitResult(id2, keccak256("junk"));
    }

    function test_SWEEP_repeat_offender_slash_goes_to_tip_recipient_not_buyer() public {
        _strict();
        _reg(h1, hex"00240801122011", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"00240801122022", uint256(1) << CAP_CPU, 50e6);
        _age();
        vm.prank(owner);
        reg.setMaxStake(100e6);
        usdc.mint(provider, 20e6);
        vm.startPrank(provider);
        usdc.approve(address(reg), 20e6);
        reg.addStake(20e6);
        vm.stopPrank();
        uint256 lastBuyerGain;
        uint256 lastTipGain;
        for (uint256 k = 0; k < 2; k++) {
            uint256 id = _job(2e6, CAP_CPU);
            vm.prank(provider);
            esc.commitResult(id, keccak256(abi.encode("junk", k)));
            uint256 b0 = usdc.balanceOf(buyer);
            vm.prank(buyer);
            esc.challenge(id);
            uint256 bond = b0 - usdc.balanceOf(buyer);
            address v = _assign(id);
            uint256 t0 = usdc.balanceOf(esc.tipRecipient());
            vm.prank(v);
            esc.submitVerdict(id, false, bytes32(0));
            lastBuyerGain = usdc.balanceOf(buyer) - (b0 - bond);
            lastTipGain = usdc.balanceOf(esc.tipRecipient()) - t0;
            T += 2 hours; // challenge cooldown
            vm.warp(T);
        }
        assertTrue(lastBuyerGain <= 2e6 + 1e6, "buyer gets the amount + bond back, no repeat-offender extra");
        assertEq(lastTipGain, 2e6, "SWEEP: repeat-offender slash (job amount) goes to the tip recipient");
    }
}
