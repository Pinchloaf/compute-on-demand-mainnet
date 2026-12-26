// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC20} from "../src/IERC20.sol";
import {ProviderRegistry} from "../src/ProviderRegistry.sol";
import {Reputation} from "../src/Reputation.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

contract EscrowTest is Base {
    address constant TIP = 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3;
    MockUSDC usdc;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    address owner = address(0xA11CE);
    uint256 buyerKey = 0xB0B;
    address buyer;
    address provider = address(0xC0DE);
    address relayer = address(0xF00);
    address v1 = address(0x7E1);
    address v2 = address(0x7E2);
    uint8 constant CAP_CPU = 3;

    function setUp() public {
        buyer = vm.addr(buyerKey);
        usdc = new MockUSDC();
        reg = new ProviderRegistry(owner, IERC20(address(usdc)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        vm.startPrank(owner);
        reg.setParams(10e6, 7 days, address(esc));
        rep.setWriter(address(esc));
        // These tests use one third-party verifier; the 2-verifier default (appealable disputes) is covered in AuditRegression.t.sol.
        esc.setDisputeParams(1 hours, 1);
        vm.stopPrank();
        usdc.mint(buyer, 100e6);
        usdc.mint(provider, 50e6);
        vm.startPrank(provider);
        usdc.approve(address(reg), 10e6);
        reg.register(hex"0024080112201234", "gpu:12gb;llm;host", 10e6, 0xFF);
        vm.stopPrank();
        usdc.mint(buyer, 1e6); // for bonds
        vm.prank(buyer);
        usdc.approve(address(esc), 20e6); // owner spend cap as on-chain allowance
    }

    function _job(uint256 amount) internal returns (uint256 id) {
        vm.prank(buyer);
        id = esc.createJob(provider, amount, block.timestamp + 600, keccak256("run_cpu_task:{...}"), CAP_CPU, false);
    }

    function test_registry_requires_min_stake_and_unique_peer() public {
        address p2 = address(0xD00D);
        usdc.mint(p2, 5e6);
        vm.startPrank(p2);
        usdc.approve(address(reg), 5e6);
        vm.expectRevert(bytes("stake below minimum"));
        reg.register(hex"0099", "", 5e6, 0);
        vm.expectRevert(bytes("peerId used by another wallet"));
        reg.register(hex"0024080112201234", "", 0, 0);
        vm.stopPrank();
        assertTrue(reg.isActive(provider), "provider active");
        assertEq(uint160(reg.walletForPeer(hex"0024080112201234")), uint160(provider), "peer->wallet");
    }

    function test_job_happy_path_tip_2pct() public {
        uint256 id = _job(1e6);
        vm.prank(provider);
        esc.commitResult(id, keccak256("result-bytes"));
        vm.prank(buyer);
        esc.release(id);
        assertEq(usdc.balanceOf(TIP), 20000, "tip 2%");
        assertEq(usdc.balanceOf(provider), 40e6 + 980000, "provider net");
        assertEq(usdc.balanceOf(buyer), 100e6, "buyer paid 1 of 101");
        (uint64 c,,,) = rep.reps(provider);
        assertEq(c, 1, "completed");
    }

    function test_finalize_after_window_and_not_before() public {
        uint256 id = _job(1e6);
        vm.prank(provider);
        esc.commitResult(id, keccak256("r"));
        vm.expectRevert(bytes("dispute window open"));
        esc.finalize(id);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(relayer);
        esc.finalize(id);
        assertEq(usdc.balanceOf(TIP), 20000, "tip");
    }

    function test_timeout_refund_no_reputation_hit() public {
        uint256 id = _job(2e6);
        vm.expectRevert(bytes("deadline not passed"));
        vm.prank(buyer);
        esc.refund(id);
        vm.warp(block.timestamp + 601);
        vm.prank(buyer);
        esc.refund(id);
        assertEq(usdc.balanceOf(buyer), 101e6, "refunded");
        (, uint64 f,,) = rep.reps(provider);
        assertEq(f, 0, "a refund alone is not a provider failure (anyone can open unaccepted jobs)");
        vm.prank(provider);
        vm.expectRevert(bytes("not funded"));
        esc.commitResult(id, keccak256("late"));
    }

    function test_tip_cap_enforced_and_snapshotted() public {
        vm.prank(owner);
        vm.expectRevert(bytes("tip above cap"));
        esc.setTip(TIP, 1001);
        uint256 id = _job(1e6);
        vm.prank(owner);
        esc.setTip(TIP, 1000);
        vm.prank(provider);
        esc.commitResult(id, keccak256("r"));
        vm.prank(buyer);
        esc.release(id);
        assertEq(usdc.balanceOf(TIP), 20000, "old 2% applies to an already-locked job");
        vm.expectRevert(bytes("not owner"));
        esc.setTip(address(this), 0);
    }

    function test_tip_floor_half_percent_cannot_be_zero() public {
        assertEq(esc.MIN_TIP_BPS(), 50, "floor 0.5%");
        assertEq(esc.MAX_TIP_BPS(), 1000, "cap 10%");
        vm.startPrank(owner);
        vm.expectRevert(bytes("tip below floor"));
        esc.setTip(TIP, 0);
        vm.expectRevert(bytes("tip below floor"));
        esc.setTip(TIP, 49); // 0.49%
        esc.setTip(TIP, 50); // 0.5% works
        vm.stopPrank();
        assertEq(esc.tipBps(), 50, "0.5% set");
        vm.expectRevert(bytes("tip below floor"));
        new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 0, address(0));
        vm.expectRevert(bytes("tip below floor"));
        new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 49, address(0));
        vm.expectRevert(bytes("tip above cap"));
        new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 1001, address(0));
        JobEscrow ok50 = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 50, address(0));
        assertEq(ok50.tipBps(), 50, "constructor accepts 0.5%");
        uint256 id = _job(1e6);
        vm.prank(provider);
        esc.commitResult(id, keccak256("r"));
        vm.prank(buyer);
        esc.release(id);
        assertEq(usdc.balanceOf(TIP), 5000, "0.5% of $1 = $0.005");
    }

    function test_allowance_is_the_onchain_spend_cap() public {
        vm.prank(buyer);
        vm.expectRevert(bytes("transferFrom failed"));
        esc.createJob(provider, 21e6, block.timestamp + 600, bytes32(0), CAP_CPU, false);
    }

    function test_gasless_job_via_signed_request_and_permit() public {
        vm.prank(buyer);
        usdc.approve(address(esc), 0);
        uint256 deadline = block.timestamp + 600;
        bytes32 spec = keccak256("llm_chat");
        // permit
        bytes32 pd = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), keccak256(abi.encode(usdc.PERMIT_TYPEHASH(), buyer, address(esc), 3e6, 0, deadline))));
        (uint8 pv, bytes32 pr, bytes32 ps) = vm.sign(buyerKey, pd);
        // job request
        bytes32 sh = keccak256(abi.encode(esc.JOB_REQUEST_TYPEHASH(), buyer, provider, 3e6, deadline, spec, CAP_CPU, false, uint256(0), 0, deadline));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, keccak256(abi.encodePacked("\x19\x01", esc.DOMAIN_SEPARATOR(), sh)));
        vm.prank(provider); // provider pays the gas
        uint256 id = esc.createJobWithSig(buyer, provider, 3e6, deadline, spec, CAP_CPU, false, 0, 0, deadline, abi.encodePacked(r, s, v), 0, 3e6, deadline, pv, pr, ps);
        (address b,, uint128 amt,,,,,,,) = esc.jobs(id);
        assertEq(uint160(b), uint160(buyer), "buyer");
        assertEq(amt, 3e6, "amount");
        vm.prank(provider);
        vm.expectRevert(bytes("nonce used")); // replay: nonce consumed
        esc.createJobWithSig(buyer, provider, 3e6, deadline, spec, CAP_CPU, false, 0, 0, deadline, abi.encodePacked(r, s, v), 0, 0, 0, 0, 0, 0);
    }

    function test_session_vouchers_bill_used_minutes_refund_rest() public {
        vm.prank(buyer);
        uint256 id = esc.openSession(provider, 6e6, 3600, keccak256("python:3.12-slim 2cpu 4gb"));
        // buyer signs cumulative vouchers each minute; provider keeps only the latest
        uint256 perMin = 100000;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, esc.voucherDigest(id, 8 * perMin));
        vm.prank(buyer);
        esc.requestClose(id);
        vm.expectRevert(bytes("not provider"));
        esc.claimSession(id, 8 * perMin, abi.encodePacked(r, s, v));
        vm.prank(provider);
        esc.claimSession(id, 8 * perMin, abi.encodePacked(r, s, v));
        assertEq(usdc.balanceOf(TIP), 16000, "tip 2% of 0.8");
        assertEq(usdc.balanceOf(provider), 40e6 + 784000, "provider net");
        assertEq(usdc.balanceOf(buyer), 101e6 - 800000, "refund rest");
    }

    function test_session_forged_voucher_rejected_and_expiry_refund() public {
        vm.prank(buyer);
        uint256 id = esc.openSession(provider, 1e6, 600, bytes32(0));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, esc.voucherDigest(id, 1e6));
        vm.prank(provider);
        vm.expectRevert(bytes("bad voucher"));
        esc.claimSession(id, 1e6, abi.encodePacked(r, s, v));
        vm.warp(block.timestamp + 600 + 1 days + 1);
        esc.closeExpired(id);
        assertEq(usdc.balanceOf(buyer), 101e6, "full refund");
    }


    // ------------------------------------------------------------ challenges
    /// Verifiers need a deposit >= verifierStake (5 USDC) held for verifierMinAge (1 day) before a
    /// challenge; providers themselves may still be unstaked.
    function _verifier(address v, bytes memory pid, uint256 caps, uint256 stake) internal {
        if (stake < reg.verifierStake()) stake = reg.verifierStake();
        if (stake < reg.minStake()) {
            vm.prank(owner);
            reg.setParams(0, 7 days, address(esc)); // deposits are optional
        }
        usdc.mint(v, stake);
        vm.startPrank(v);
        usdc.approve(address(reg), stake);
        reg.register(pid, "", stake, caps);
        vm.stopPrank();
        vm.warp(block.timestamp + 1 days + 1);
        vm.roll(block.number + 5);
    }

    function _committed(uint256 amount) internal returns (uint256 id) {
        id = _job(amount);
        vm.prank(provider);
        esc.commitResult(id, keccak256("result"));
    }

    function _challenge(uint256 id) internal returns (address v) {
        vm.startPrank(buyer);
        usdc.approve(address(esc), 100e6);
        esc.challenge(id);
        vm.stopPrank();
        v = _draw(id);
    }

    /// The verifier is drawn in a later block by anyone (here: a relayer).
    function _draw(uint256 id) internal returns (address v) {
        vm.roll(block.number + 1);
        vm.prank(relayer);
        esc.assignVerifier(id);
        (v,,,,,,,) = esc.challenges(id);
    }

    function test_challenge_provider_wrong_staked_buyer_made_whole() public {
        _verifier(v1, hex"0101", 1 << CAP_CPU, 10e6);
        uint256 id = _committed(2e6);
        uint256 before = usdc.balanceOf(buyer);
        address v = _challenge(id);
        assertEq(uint160(v), uint160(v1), "only eligible verifier picked");
        uint256 bond = 200000; // 10% of 2 USDC
        vm.expectRevert(bytes("not the verifier / too late"));
        esc.submitVerdict(id, false, bytes32(0));
        vm.prank(v1);
        esc.submitVerdict(id, false, keccak256("other"));
        assertEq(usdc.balanceOf(buyer), before + 2e6, "escrow + bond back (bond was taken)");
        assertEq(usdc.balanceOf(v1), bond / 2, "verifier fee (50% of the bond, same as if the buyer lost) slashed from provider stake");
        (,, uint64 lost,) = rep.reps(provider);
        assertEq(lost, 1, "provider dispute lost");
        (uint64 won,,) = rep.buyers(buyer);
        assertEq(won, 1, "buyer won");
    }

    /// Decision 2026-12-03: disputes need a provider deposit. An unstaked provider can still be hired and
    /// paid, but the job is not disputable (the verifier fee could otherwise only come out of the buyer's escrow).
    function test_unstaked_provider_job_works_but_is_not_disputable() public {
        vm.prank(owner);
        reg.setParams(0, 7 days, address(esc));
        address p2 = address(0xBEEF);
        vm.prank(p2);
        reg.register(hex"0202", "", 0, 1 << CAP_CPU);
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0);
        vm.prank(buyer);
        uint256 id = esc.createJob(p2, 1e6, block.timestamp + 600, bytes32(0), CAP_CPU, false);
        assertTrue(!esc.disputable(id), "no deposit -> not disputable");
        vm.prank(p2);
        esc.commitResult(id, keccak256("bad"));
        vm.prank(buyer);
        vm.expectRevert(bytes("provider has no deposit: job not disputable"));
        esc.challenge(id);
        vm.prank(buyer);
        esc.release(id);
        assertEq(usdc.balanceOf(p2), 980000, "non-disputable job still pays (minus tip)");
    }

    /// The deposit must cover max(providerDisputeStake, verifier fee of the buyer's bond); the staked provider
    /// from setUp (10 USDC) qualifies for a 1 USDC job, not for a 300 USDC one (fee 15 USDC).
    function test_dispute_stake_threshold_and_floor() public {
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0); // a job is disputable only if a third-party verifier exists
        uint256 small = _job(1e6);
        assertTrue(esc.disputable(small), "10 USDC deposit covers a 1 USDC job");
        usdc.mint(buyer, 300e6);
        vm.prank(buyer);
        usdc.approve(address(esc), type(uint256).max);
        vm.prank(owner);
        esc.setLimits(1_000e6, 1_000e6, 10_000e6); // above the 50 USDC launch limit
        uint256 big = _job(300e6);
        assertTrue(!esc.disputable(big), "fee 15 USDC > 10 USDC deposit -> not disputable");
        assertEq(esc.disputeStakeFor(buyer, 300e6), 15e6, "need = verifier fee");
        assertEq(esc.disputeStakeFor(buyer, 1e6), 1e6, "need = providerDisputeStake");
        vm.prank(owner);
        vm.expectRevert(bytes("dispute stake floor"));
        esc.setProviderDisputeStake(4999);
        vm.prank(owner);
        esc.setProviderDisputeStake(5000);
        assertEq(esc.providerDisputeStake(), 5000, "floor value accepted");
        vm.prank(owner);
        vm.expectRevert(bytes("verifier stake floor"));
        reg.setVerifierParams(4999, 0);
        vm.prank(owner);
        vm.expectRevert(bytes("verifier stake floor"));
        reg.setVerifierParams(0, 0);
        vm.prank(owner);
        reg.setVerifierParams(5000, 0);
        assertEq(reg.verifierStake(), 5000, "verifier floor value accepted");
    }

    function test_challenge_buyer_wrong_pays_bond_and_gets_rate_limited() public {
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0);
        uint256 id = _committed(1e6);
        uint256 p0 = usdc.balanceOf(provider);
        _challenge(id);
        vm.prank(v1);
        esc.submitVerdict(id, true, keccak256("result"));
        assertEq(usdc.balanceOf(provider), p0 + 980000 + 50000, "provider paid + half the bond");
        assertEq(usdc.balanceOf(v1), 50000, "verifier half the bond");
        assertEq(usdc.balanceOf(TIP), 20000, "tip on fill");
        (, uint64 lost,) = rep.buyers(buyer);
        assertEq(lost, 1, "buyer lost");
        assertEq(esc.bondFor(buyer, 1e6), 200000, "bond doubles after a loss");
        uint256 id2 = _committed(1e6);
        vm.prank(buyer);
        vm.expectRevert(bytes("challenge cooldown"));
        esc.challenge(id2);
        vm.warp(block.timestamp + 1 hours);
        _challenge(id2); // allowed after the cooldown, with a 2x bond
        (,,, uint128 bond,,,,) = esc.challenges(id2);
        assertEq(bond, 200000, "2x bond");
    }

    function test_no_eligible_verifier_job_not_disputable() public {
        _verifier(v1, hex"0101", 1 << 0, 0); // image-only provider cannot verify a CPU job
        uint256 id = _committed(2e6);
        assertTrue(!esc.disputable(id), "no verifier at hire -> not disputable (external review F-2)");
        vm.prank(buyer);
        vm.expectRevert(bytes("provider has no deposit: job not disputable"));
        esc.challenge(id); // no automatic 50/50 discount when nobody could ever verify
    }

    // ---------------------------------------------------------------- outside audit #9
    function _poolFill(uint256 n, uint256 caps) internal {
        vm.prank(owner);
        reg.setParams(0, 7 days, address(esc));
        uint256 stake = reg.verifierStake();
        for (uint256 i = 0; i < n; i++) {
            address w = address(uint160(0x100000 + i));
            usdc.mint(w, stake);
            vm.startPrank(w);
            usdc.approve(address(reg), stake);
            reg.register(abi.encodePacked(uint32(0x100000 + i)), "", stake, caps);
            vm.stopPrank();
        }
        vm.warp(block.timestamp + 1 days + 1);
        vm.roll(block.number + 5);
    }

    /// 300 image-only verifiers fill the pool: the CPU job has no possible verifier even though the pool
    /// is larger than the 256 slots the escrow scans (it used to assume one exists and then split 50/50).
    function test_audit9_large_pool_without_a_capable_verifier_refuses_the_challenge() public {
        _poolFill(300, 1 << 0);
        assertEq(reg.poolSize(), 301, "pool (+ the job's own provider)");
        assertEq(reg.verifierCount(CAP_CPU), 1, "only the job's provider can do CPU");
        assertTrue(reg.verifierCount(0) >= 300, "image verifiers counted");
        uint256 id = _committed(2e6);
        assertTrue(!esc.verifierAvailable(CAP_CPU, buyer, provider), "view: none");
        assertTrue(!esc.disputable(id), "not disputable at hire");
        vm.prank(buyer);
        usdc.approve(address(esc), 100e6);
        vm.prank(buyer);
        vm.expectRevert(bytes("provider has no deposit: job not disputable"));
        esc.challenge(id);
    }

    /// A capable verifier beyond slot 256 is found through the per-capability count; if the draw then misses it, the
    /// challenge is re-drawn for the job's verifyWindow and then split 50/50 (audit #9: the buyer no longer gets
    /// the work for free, the provider no longer gets paid in full for an unverifiable result).
    function test_audit9_verifier_beyond_256_counts_and_empty_draw_splits() public {
        _poolFill(300, 1 << 0);
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0); // slot 300
        assertEq(reg.verifierCount(CAP_CPU), 2, "counted (provider + v1)");
        assertTrue(esc.verifierAvailable(CAP_CPU, buyer, provider), "view: one beyond the scan");
        uint256 id = _committed(2e6);
        vm.startPrank(buyer);
        usdc.approve(address(esc), 100e6);
        esc.challenge(id);
        vm.stopPrank();
        vm.prank(v1);
        reg.deactivate();
        assertEq(reg.verifierCount(CAP_CPU), 1, "uncounted (provider left)");
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 p0 = usdc.balanceOf(provider);
        _draw(id); // empty -> re-draw pending
        (,,,,,,, EscrowBase.JobStatus st,,) = esc.jobs(id);
        assertTrue(st == EscrowBase.JobStatus.Challenged, "re-drawn, not settled");
        vm.warp(block.timestamp + 1 hours + 1);
        _draw(id); // empty after the window -> 50/50
        (,,,,,,, st,,) = esc.jobs(id);
        assertTrue(st == EscrowBase.JobStatus.Resolved, "settled");
        assertEq(usdc.balanceOf(provider) - p0, 1e6 - esc.tipOf(1e6, 200), "provider gets half minus tip");
        assertEq(usdc.balanceOf(buyer) - b0, 1e6 + esc.bondFor(buyer, 2e6), "buyer gets half and the bond back");
        assertEq(reg.locked(provider), 0, "provider deposit unlocked");
        assertEq(esc.owed(), 0, "nothing owed");
    }

    /// Joining, leaving and changing caps keep verifierCount exact.
    function test_audit9_verifier_count_tracks_the_pool() public {
        uint256 c3 = reg.verifierCount(CAP_CPU);
        uint256 c0 = reg.verifierCount(0);
        _verifier(v1, hex"0101", (1 << CAP_CPU) | 1, 0);
        assertEq(reg.verifierCount(CAP_CPU), c3 + 1, "join");
        assertEq(reg.verifierCount(0), c0 + 1, "join bit 0");
        vm.prank(v1);
        reg.updatePeer(hex"0101", "", 1 << 0);
        assertEq(reg.verifierCount(CAP_CPU), c3, "cap dropped");
        assertEq(reg.verifierCount(0), c0 + 1, "cap kept");
        vm.prank(v1);
        reg.deactivate();
        assertEq(reg.verifierCount(0), c0, "left");
    }

    function test_verifier_timeout_reassigns_then_splits() public {
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0);
        _verifier(v2, hex"0102", 1 << CAP_CPU, 0);
        uint256 id = _committed(2e6);
        address first = _challenge(id);
        vm.expectRevert(bytes("not timed out"));
        esc.verifierTimeout(id);
        uint256 t = block.timestamp; // via_ir may cache block.timestamp across warps
        vm.warp(t + 1 hours + 1);
        esc.verifierTimeout(id);
        _draw(id);
        (address second,, uint8 attempts,,,,,) = esc.challenges(id);
        assertTrue(second != first && second != address(0) && attempts == 2, "another verifier");
        (, uint64 silent,,) = rep.reps(first);
        assertEq(silent, 1, "silent verifier gets a failure");
        vm.warp(t + 2 hours + 2);
        esc.verifierTimeout(id);
        (,,,,,,, EscrowBase.JobStatus st,,) = esc.jobs(id);
        assertTrue(st == EscrowBase.JobStatus.Resolved, "split after max attempts");
    }

    function test_repeat_offender_slashed() public {
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0);
        vm.prank(owner);
        reg.setParams(0, 7 days, address(esc));
        for (uint256 i = 0; i < 2; i++) {
            uint256 id = _committed(1e6);
            if (i == 1) vm.warp(block.timestamp + 1); // fresh window
            _challenge(id);
            vm.prank(v1);
            esc.submitVerdict(id, false, bytes32(0));
        }
        // stake 10 - 0.05 (fee #1) - 0.05 (fee #2) - 1 (repeat-offender slash to buyer)
        assertEq(reg.stakeOf(provider), 10e6 - 100000 - 1e6, "slashed");
    }

    function test_arbiter_optional_default_none() public {
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0);
        uint256 id = _committed(1e6);
        _challenge(id);
        vm.prank(owner);
        vm.expectRevert(bytes("no arbiter"));
        esc.arbitrate(id, true);
        vm.prank(owner);
        esc.setArbiter(owner);
        vm.prank(owner);
        esc.arbitrate(id, true);
    }

    function test_gasless_provider_register_commit_and_buyer_release() public {
        uint256 freshKey = 0xF2E5;
        address fresh = vm.addr(freshKey); // no ETH, no USDC
        vm.prank(owner);
        reg.setParams(0, 7 days, address(esc));
        bytes memory pid = hex"002408011234fe";
        uint256 expiry = block.timestamp + 600;
        bytes32 sh = keccak256(abi.encode(reg.REGISTER_TYPEHASH(), fresh, keccak256(pid), keccak256(bytes("cpu")), 0, uint256(1) << CAP_CPU, 0, expiry));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(freshKey, keccak256(abi.encodePacked("\x19\x01", reg.DOMAIN_SEPARATOR(), sh)));
        vm.prank(relayer);
        reg.registerWithSig(fresh, pid, "cpu", 0, uint256(1) << CAP_CPU, expiry, abi.encodePacked(r, s, v));
        assertTrue(reg.hasCap(fresh, CAP_CPU), "registered by relayer");
        assertTrue(reg.walletForPeer(pid) == fresh, "peer id maps to the signer, never the relayer");
        vm.prank(relayer);
        vm.expectRevert(bytes("bad signature"));
        reg.registerWithSig(fresh, pid, "cpu", 0, uint256(1) << CAP_CPU, expiry, abi.encodePacked(r, s, v)); // replay
        vm.prank(buyer);
        uint256 id = esc.createJob(fresh, 1e6, block.timestamp + 600, bytes32(0), CAP_CPU, false);
        bytes32 rh = keccak256("out");
        (v, r, s) = vm.sign(freshKey, keccak256(abi.encodePacked("\x19\x01", esc.DOMAIN_SEPARATOR(), keccak256(abi.encode(esc.COMMIT_TYPEHASH(), id, rh)))));
        vm.prank(relayer);
        esc.commitResultWithSig(id, rh, abi.encodePacked(r, s, v));
        (v, r, s) = vm.sign(buyerKey, keccak256(abi.encodePacked("\x19\x01", esc.DOMAIN_SEPARATOR(), keccak256(abi.encode(esc.RELEASE_TYPEHASH(), id)))));
        vm.prank(relayer);
        esc.releaseWithSig(id, abi.encodePacked(r, s, v));
        assertEq(usdc.balanceOf(fresh), 980000, "fresh agent earned without ever holding ETH");
    }

    // ------------------------------------------------------------------ launch limits / pause (2026-12-03)
    function test_launch_limits_job_session_and_escrow_balance() public {
        assertEq(esc.maxJobAmount(), 50e6, "50 USDC per job at launch");
        usdc.mint(buyer, 200e6);
        vm.prank(buyer);
        usdc.approve(address(esc), type(uint256).max);
        vm.prank(buyer);
        vm.expectRevert(bytes("above launch limit"));
        esc.createJob(provider, 50e6 + 1, block.timestamp + 600, bytes32(0), CAP_CPU, false);
        _job(50e6); // exactly at the limit is fine
        vm.prank(buyer);
        vm.expectRevert(bytes("above launch limit"));
        esc.openSession(provider, 50e6 + 1, 3600, bytes32(0));
        vm.prank(address(0xBAD));
        vm.expectRevert(bytes("not owner"));
        esc.setLimits(1e12, 1e12, 1e12);
        vm.prank(owner);
        vm.expectRevert(bytes("limits"));
        esc.setLimits(100e6, 100e6, 99e6);
        vm.prank(owner);
        esc.setLimits(100e6, 100e6, 120e6); // owner raises per-job, caps the escrow balance at 120
        _job(60e6);
        vm.prank(buyer);
        vm.expectRevert(bytes("escrow at launch limit"));
        esc.createJob(provider, 20e6, block.timestamp + 600, bytes32(0), CAP_CPU, false); // 50 + 60 + 20 > 120
        _job(10e6); // 120 exactly
    }

    function test_pause_blocks_new_money_only() public {
        address pz = address(0x9A05E);
        _verifier(v1, hex"0101", 1 << CAP_CPU, 0);
        uint256 id = _committed(1e6);
        uint256 id2 = _job(1e6);
        vm.prank(pz);
        vm.expectRevert(bytes("not owner/pauser"));
        esc.setPaused(true);
        vm.prank(owner);
        esc.setPauser(pz);
        vm.prank(pz);
        esc.setPaused(true);
        vm.prank(buyer);
        vm.expectRevert(bytes("paused"));
        esc.createJob(provider, 1e6, block.timestamp + 600, bytes32(0), CAP_CPU, false);
        vm.prank(buyer);
        vm.expectRevert(bytes("paused"));
        esc.openSession(provider, 1e6, 3600, bytes32(0));
        // money already locked keeps moving: challenge + verdict, commit, release
        address v = _challenge(id);
        vm.prank(v);
        esc.submitVerdict(id, true, bytes32(0));
        vm.prank(provider);
        esc.commitResult(id2, keccak256("r"));
        vm.prank(buyer);
        esc.release(id2);
        vm.prank(pz);
        vm.expectRevert(bytes("not owner/pauser"));
        esc.setPaused(false); // the pauser cannot unpause
        vm.prank(owner);
        esc.setPaused(false);
        _job(1e6);
        // registry: pause stops new registrations / stake; unstake still works; max stake per wallet
        vm.prank(owner);
        reg.setPauser(pz);
        vm.prank(pz);
        reg.setPaused(true);
        vm.prank(address(0xBEEF));
        vm.expectRevert(bytes("paused"));
        reg.register(hex"0202", "", 0, 1 << CAP_CPU);
        vm.prank(provider);
        vm.expectRevert(bytes("paused"));
        reg.addStake(1e6);
        vm.prank(provider);
        reg.requestUnstake(1e6);
        vm.prank(owner);
        reg.setPaused(false);
    }

    function test_registry_max_stake_per_wallet() public {
        assertEq(reg.maxStakePerWallet(), 100e6, "100 USDC per wallet at launch");
        usdc.mint(provider, 100e6);
        vm.startPrank(provider);
        usdc.approve(address(reg), type(uint256).max);
        reg.addStake(90e6); // 10 + 90 = 100
        vm.expectRevert(bytes("above max stake"));
        reg.addStake(1);
        vm.stopPrank();
        vm.prank(owner);
        vm.expectRevert(bytes("above max stake"));
        reg.setVerifierParams(101e6, 0); // a verifier deposit above the per-wallet max would empty the pool
        vm.prank(owner);
        vm.expectRevert(bytes("max stake"));
        reg.setMaxStake(4e6); // below the verifier deposit (5 USDC)
        vm.prank(owner);
        reg.setMaxStake(200e6);
        vm.prank(provider);
        reg.addStake(1);
    }
}
