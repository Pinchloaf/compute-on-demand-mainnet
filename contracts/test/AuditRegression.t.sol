// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Regression tests for the 2026-12-03 external review (proof-of-concept file AuditPoC.t.sol, kept verbatim in
// docs/audits/2026-12-03-AuditPoC.t.sol). Each PoC passed on 745809c (weakness present); each test here runs the
// same attack against the fixed contracts and asserts it no longer works. Uses the production default of 2
// third-party verifiers per disputable job (AttackTest's setUp lowers it to 1 for the older tests).
import {AttackTest} from "./Attacks.t.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EscrowBase} from "../src/EscrowBase.sol";
import {VerdictAppeals} from "../src/VerdictAppeals.sol";

contract AuditRegression is AttackTest {
    address v1 = address(0x7E2);
    address v2 = address(0x7E3);
    VerdictAppeals appeals;

    function _strict() internal {
        vm.startPrank(owner);
        esc.setDisputeParams(1 hours, 2);
        appeals = new VerdictAppeals(esc);
        reg.setAppeals(address(appeals));
        vm.stopPrank();
    }

    /// @dev Next block (via_ir may cache block.number across vm.roll).
    function _nextBlock() internal {
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _other(address a, address x, address y) internal pure returns (address) {
        return a == x ? y : x;
    }

    // ================================================================== F-1
    /// PoC: provider unstakes its whole deposit during a 30-day job, commits garbage; the buyer wins but pays the
    /// verifier fee out of its own escrow. Fixed: the deposit is locked per disputable job until the job ends.
    function test_fix_F1_deposit_locked_until_job_ends() public {
        _strict();
        vm.prank(owner);
        reg.setMaxStake(200e6); // H1: a 50 USDC job needs 110 USDC of verifier cover
        _reg(honest, hex"00240801122077", 0xFF, 120e6); // H1 cover for a 50 USDC job: 2 x 50 + 2 x 5 (bond)
        _reg(v1, hex"00240801122078", 0xFF, 120e6); // H1 cover for a 50 USDC job: 2 x 50 + 2 x 5 (bond)
        _age();
        uint256 b0 = usdc.balanceOf(buyer);
        vm.prank(buyer);
        uint256 id = esc.createJob(provider, 50e6, T + 29 days, keccak256("spec"), CAP_CPU, false);
        assertTrue(esc.disputable(id), "job should start disputable");
        (,,, uint128 dep,) = esc.terms(id);
        assertEq(dep, 2_500_000, "deposit = verifier fee of the bond");
        assertEq(reg.locked(provider), 0, "SWEEP-C2: nothing locked until the provider commits");

        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage"));
        assertEq(reg.locked(provider), 2_500_000, "deposit locked at commit");
        vm.prank(provider);
        vm.expectRevert(bytes("stake locked by open jobs"));
        reg.requestUnstake(10e6);
        vm.prank(provider);
        reg.requestUnstake(7_500_000); // only the free part
        assertEq(reg.stakeOf(provider), 2_500_000, "locked deposit stays");
        vm.prank(buyer);
        esc.challenge(id);
        address v = _assign(id);
        assertTrue(v == honest || v == v1, "third-party verifier drawn");
        uint256 v0 = usdc.balanceOf(v);
        vm.prank(v);
        esc.submitVerdict(id, false, bytes32(uint256(1)));

        assertEq(usdc.balanceOf(buyer), b0, "FIXED: buyer made whole (job amount + bond back)");
        assertEq(usdc.balanceOf(v) - v0, 2_500_000, "verifier fee paid from the provider's locked deposit");
        assertEq(reg.stakeOf(provider), 0, "deposit slashed");
        assertEq(reg.locked(provider), 0, "lock released");
    }

    /// A deposit backs one job at a time: two concurrent disputable jobs need two deposits.
    function test_fix_F1_one_deposit_is_not_reused_across_jobs() public {
        _strict();
        _reg(honest, hex"00240801122077", 0xFF, 20e6);
        _reg(v1, hex"00240801122078", 0xFF, 20e6);
        _age();
        vm.startPrank(owner);
        esc.setProviderDisputeStake(6e6); // 6 USDC per job; the provider has 10
        vm.stopPrank();
        uint256 a = _job(1e6, CAP_CPU);
        _commit(a); // SWEEP-C2: the deposit is locked when the provider commits
        assertEq(reg.locked(provider), 6e6, "first job's deposit locked at commit");
        uint256 b = _job(1e6, CAP_CPU);
        assertTrue(!esc.disputable(b), "second job: only 4 free");
        vm.prank(buyer);
        esc.release(a);
        assertEq(reg.locked(provider), 0, "released when the job ends");
        assertTrue(esc.disputable(_job(1e6, CAP_CPU)), "deposit free again");
    }

    // ================================================================== F-2 / audit #9 (2026-12-12)
    /// The provider's own verifiers switch off after commit. Old fix (F-2) refunded the buyer in full; audit #9 showed
    /// the mirror attack (BUYER-controlled verifiers leave -> free work). Now: the challenge goes ahead with a bond,
    /// empty draws are retried for the job's verifyWindow, then the job is split 50/50 (bond back). Neither side wins
    /// everything by making verifiers vanish.
    function test_fix_F2_verifiers_switched_off_after_commit_retry_then_split() public {
        _strict();
        _reg(v1, hex"00240801122088", uint256(1) << CAP_CPU, 12e6);
        _reg(v2, hex"00240801122089", uint256(1) << CAP_CPU, 12e6);
        _age();
        assertTrue(esc.verifierAvailable(CAP_CPU, buyer, provider), "buyer sees verifiers at hire time");
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 p0 = usdc.balanceOf(provider);
        uint256 id = _job(5e6, CAP_CPU);
        assertTrue(esc.disputable(id), "disputable");
        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage"));
        vm.prank(v1);
        reg.deactivate();
        vm.prank(v2);
        reg.deactivate();
        vm.prank(buyer);
        esc.challenge(id);
        uint256 bond = esc.bondFor(buyer, 5e6);
        assertTrue(_status(id) == EscrowBase.JobStatus.Challenged, "challenge goes ahead (no instant refund)");
        assertEq(b0 - usdc.balanceOf(buyer), 5e6 + bond, "amount + bond locked");
        for (uint256 i = 0; i < 5; i++) {
            _assign(id); // empty -> retried inside the window
            assertTrue(_status(id) == EscrowBase.JobStatus.Challenged, "retrying");
        }
        T += 1 hours + 1; // past the job's verifyWindow
        vm.warp(T);
        _assign(id); // empty after the window -> 50/50
        assertTrue(_status(id) == EscrowBase.JobStatus.Resolved, "split");
        uint256 half = 5e6 / 2;
        assertEq(usdc.balanceOf(provider) - p0, half - esc.tipOf(half, 200), "provider gets half (minus tip)");
        assertEq(b0 - usdc.balanceOf(buyer), half, "buyer pays half; bond back");
        assertEq(reg.locked(provider), 0, "deposit unlocked (no verdict, no slash)");
    }

    /// A verifier that frees up during the retry window is drawn and judges normally.
    function test_audit9_retry_finds_a_verifier_inside_the_window() public {
        _strict();
        _reg(v1, hex"00240801122088", uint256(1) << CAP_CPU, 12e6);
        _reg(v2, hex"00240801122089", uint256(1) << CAP_CPU, 12e6);
        _age();
        uint256 id = _job(5e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        esc.challenge(id);
        // both verifiers' stake is tied up (locked as cover of other disputes) when the draw happens
        vm.startPrank(address(esc));
        reg.lock(v1, 8e6);
        reg.lock(v2, 8e6);
        vm.stopPrank();
        assertTrue(_assign(id) == address(0), "empty draw");
        assertTrue(_status(id) == EscrowBase.JobStatus.Challenged, "retry pending");
        vm.prank(address(esc));
        reg.unlock(v1, 8e6); // the other dispute ends: v1's stake is free again
        address v = _assign(id);
        assertTrue(v == v1, "drawn on retry");
        vm.prank(v);
        esc.submitVerdict(id, false, bytes32(0));
        assertTrue(_status(id) == EscrowBase.JobStatus.Resolved, "judged");
    }

    /// Hire-time rule: one third-party verifier is not enough by default (no second verifier for an appeal).
    function test_fix_F2_single_verifier_job_is_not_disputable() public {
        _strict();
        _reg(v1, hex"00240801122088", uint256(1) << CAP_CPU, 12e6);
        _age();
        assertTrue(!esc.verifierAvailable(CAP_CPU, buyer, provider), "needs 2");
        uint256 id = _job(5e6, CAP_CPU);
        assertTrue(!esc.disputable(id), "not disputable");
        assertEq(reg.locked(provider), 0, "nothing locked");
    }

    // ================================================================== F-3
    /// PoC: a buyer-controlled sole verifier rules against an honest provider for free. Fixed: (a) a verifier
    /// needs free stake >= job amount + 2 bonds (its cover) and a second verifier must exist, so the PoC's
    /// 5 USDC sybil cannot judge a 20 USDC job at all...
    function test_fix_F3_sole_underfunded_sybil_cannot_judge() public {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 5e6);
        _age();
        uint256 id = _job(20e6, CAP_CPU);
        assertTrue(!esc.disputable(id), "FIXED: no eligible verifier with enough cover -> not disputable");
        _commit(id);
        vm.prank(buyer);
        vm.expectRevert(bytes("provider has no deposit: job not disputable"));
        esc.challenge(id);
    }

    /// (b) Audit #1 / CO-1 (2026-12-12): an appeal is decided 2-of-3. The buyer's accomplice is drawn first and lies;
    /// the provider appeals; an honest second verifier disagrees, so a third is drawn and agrees with it. The liar's
    /// whole cover (job + 2 bonds) is slashed; both honest verifiers get a fee; the appellant gets the rest.
    function test_fix_F3_false_verdict_overturned_2of3_slashes_cover() public {
        _strict();
        address h2 = address(0x7E5);
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 50e6);
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"0024080112209b", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 id = _job(20e6, CAP_CPU);
        assertTrue(esc.disputable(id), "disputable");
        (,,,, uint128 cover) = esc.terms(id);
        assertEq(cover, 44e6, "cover = 2 x amount + 2 x bond (H1)");
        _commit(id); // honest result
        vm.prank(buyer);
        esc.challenge(id);
        address liar = _assign(id); // whoever is drawn plays the buyer's accomplice
        assertEq(reg.locked(liar), 44e6, "cover locked at the draw");
        uint256 coalition0 = usdc.balanceOf(buyer) + usdc.balanceOf(liar) + reg.stakeOf(liar);
        uint256 prov0 = usdc.balanceOf(provider) + reg.stakeOf(provider);
        vm.prank(liar);
        esc.submitVerdict(id, false, bytes32(0)); // false: the result was honest
        usdc.mint(provider, 2e6);
        vm.startPrank(provider);
        usdc.approve(address(appeals), 2e6);
        appeals.appeal(id);
        vm.stopPrank();
        _nextBlock();
        appeals.assignVerifier(id);
        (,,,,,,,,, address second,,) = appeals.rounds(id);
        assertTrue(second != liar && second != address(0), "second verifier is never the first");
        assertEq(reg.locked(second), 44e6, "AUDIT#1: the appeal verifier's own cover is locked");
        vm.prank(second);
        appeals.submitVerdict(id, true, bytes32(uint256(2)));
        assertEq(reg.stakeOf(liar), 50e6, "one disagreeing verdict slashes nobody");
        (uint8 state, uint8 stage,,,,,,,,,,) = appeals.rounds(id);
        assertTrue(state == 1 && stage == 3, "tiebreak stage");
        _nextBlock();
        appeals.assignVerifier(id);
        (,,,,,,,,, address third,,) = appeals.rounds(id);
        assertTrue(third != liar && third != second && third != address(0), "third verifier is a new one");
        uint256 s0 = usdc.balanceOf(second);
        uint256 t0 = usdc.balanceOf(third);
        vm.prank(third);
        appeals.submitVerdict(id, true, bytes32(uint256(2)));
        uint256 coalition1 = usdc.balanceOf(buyer) + usdc.balanceOf(liar) + reg.stakeOf(liar);
        uint256 prov1 = usdc.balanceOf(provider) + reg.stakeOf(provider);
        assertEq(reg.stakeOf(liar), 6e6, "FIXED: liar 44 USDC cover slashed (2 of 3 against it)");
        assertEq(reg.locked(liar) + reg.locked(second) + reg.locked(third), 0, "every lock released");
        assertEq(usdc.balanceOf(second) - s0, 1e6, "second verifier fee");
        assertEq(usdc.balanceOf(third) - t0, 1e6, "third verifier fee");
        assertTrue(coalition1 + 1e6 <= coalition0, "FIXED: buyer + lying verifier lose money");
        assertTrue(prov1 >= prov0 + 20e6, "provider compensated at least the job amount");
    }


    /// An appeal that the second verifier upholds costs the appellant its bond; the first verifier is unlocked.
    function test_fix_F3_upheld_appeal_costs_the_appellant() public {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 50e6);
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 id = _job(20e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        esc.challenge(id);
        address first = _assign(id);
        address second = _other(first, sybil, honest);
        vm.prank(first);
        esc.submitVerdict(id, false, bytes32(0)); // correct: garbage
        usdc.mint(provider, 2e6);
        vm.startPrank(provider);
        usdc.approve(address(appeals), 2e6);
        appeals.appeal(id);
        vm.stopPrank();
        vm.prank(buyer);
        vm.expectRevert(bytes("no appeal open"));
        appeals.appeal(id);
        vm.roll(block.number + 1);
        appeals.assignVerifier(id);
        uint256 f0 = usdc.balanceOf(first);
        uint256 s0 = usdc.balanceOf(second);
        vm.prank(second);
        appeals.submitVerdict(id, false, bytes32(0));
        assertEq(usdc.balanceOf(second) - s0, 1e6, "second verifier fee");
        assertEq(usdc.balanceOf(first) - f0, 1e6, "rest of the bond to the first verifier");
        assertEq(reg.stakeOf(first), 50e6, "first verifier not slashed");
        assertEq(reg.locked(first), 0, "cover released");
    }

    /// Only the losing side may appeal, only inside the window; afterwards anyone releases the cover.
    function test_fix_F3_appeal_window_and_release() public {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 50e6);
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 id = _job(20e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        esc.challenge(id);
        address first = _assign(id);
        vm.prank(first);
        esc.submitVerdict(id, true, bytes32(0));
        vm.prank(provider);
        vm.expectRevert(bytes("not the losing side"));
        appeals.appeal(id);
        vm.expectRevert(bytes("appeal window open"));
        appeals.release(id);
        T += 1 hours + 1;
        vm.warp(T);
        vm.prank(buyer);
        vm.expectRevert(bytes("no appeal open"));
        appeals.appeal(id);
        appeals.release(id);
        assertEq(reg.locked(first), 0, "cover released after the window");
    }

    /// A silent verifier gets its cover back when it is replaced (only verdicts keep it locked).
    function test_fix_F3_timeout_unlocks_cover() public {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 50e6);
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 id = _job(20e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        esc.challenge(id);
        address first = _assign(id);
        assertEq(reg.locked(first), 44e6, "locked");
        T += 1 hours + 1;
        vm.warp(T);
        esc.verifierTimeout(id);
        assertEq(reg.locked(first), 0, "unlocked on timeout");
    }

    // ================================================================== F-5
    /// PoC: the owner shortens claimWindow and the buyer reclaims a hold the provider had earned.
    function test_fix_F5_claim_window_snapshotted_per_session() public {
        vm.prank(buyer);
        uint256 sid = esc.openSession(provider, 10e6, 3600, bytes32(0));
        T += 3600 + 2 hours;
        vm.warp(T); // provider still inside its 1-day claim window
        vm.prank(owner);
        esc.setWindows(1 hours, 1 hours, 1 hours, 1 hours);
        vm.expectRevert(bytes("not expired"));
        esc.closeExpired(sid);
        bytes memory v = _sig(buyerKey, esc.voucherDigest(sid, 4e6));
        vm.prank(provider);
        esc.claimSession(sid, 4e6, v);
        assertEq(usdc.balanceOf(provider), 4e6 - esc.tipOf(4e6, 200), "FIXED: provider still claims inside its original window");
    }

    /// Same for jobs: a shorter dispute window set later does not cut a running job's window.
    function test_fix_F5_job_windows_snapshotted() public {
        uint256 id = _job(1e6, CAP_CPU);
        _commit(id);
        vm.prank(owner);
        esc.setWindows(5 minutes, 1 hours, 1 days, 1 hours);
        T += 10 minutes;
        vm.warp(T);
        vm.expectRevert(bytes("dispute window open"));
        esc.finalize(id);
        T += 1 hours;
        vm.warp(T);
        esc.finalize(id);
    }

    // ================================================================== F-6
    /// PoC: one sequential nonce; a withheld request N blocks every later one. Fixed: unordered nonces, and
    /// the buyer can cancel a withheld request (gasless, through any relayer).
    function test_fix_F6_withheld_request_blocks_nothing_and_can_be_cancelled() public {
        bytes32 th = esc.JOB_REQUEST_TYPEHASH();
        uint256 exp = T + 1 days;
        // request A (nonce 7) is withheld by a relayer; request B (nonce 8) goes through another relayer
        bytes memory sigA = _sig(buyerKey, _escDigest(keccak256(abi.encode(th, buyer, provider, uint256(1e6), T + 600, keccak256("a"), CAP_CPU, false, uint256(0), uint256(7), exp))));
        bytes memory sigB = _sig(buyerKey, _escDigest(keccak256(abi.encode(th, buyer, provider, uint256(1e6), T + 600, keccak256("b"), CAP_CPU, false, uint256(0), uint256(8), exp))));
        vm.prank(relayer);
        uint256 idB = esc.createJobWithSig(buyer, provider, 1e6, T + 600, keccak256("b"), CAP_CPU, false, 0, 8, exp, sigB, 0, 0, 0, 0, bytes32(0), bytes32(0));
        assertTrue(idB > 0, "FIXED: a later request is not blocked by a withheld one");
        // buyer cancels A gaslessly
        bytes memory c = _sig(buyerKey, _escDigest(keccak256(abi.encode(esc.CANCEL_TYPEHASH(), buyer, uint256(7)))));
        vm.prank(address(0xBEEF));
        esc.cancelNonceWithSig(buyer, 7, c);
        assertTrue(esc.nonceUsed(buyer, 7), "cancelled");
        vm.prank(relayer);
        vm.expectRevert(bytes("nonce used"));
        esc.createJobWithSig(buyer, provider, 1e6, T + 600, keccak256("a"), CAP_CPU, false, 0, 7, exp, sigA, 0, 0, 0, 0, bytes32(0), bytes32(0));
        // a cancel signature cannot be forged for someone else, and direct cancel works too
        vm.prank(address(0xBEEF));
        vm.expectRevert(bytes("bad buyer signature"));
        esc.cancelNonceWithSig(buyer, 9, c);
        vm.prank(buyer);
        esc.cancelNonce(9);
        assertTrue(esc.nonceUsed(buyer, 9), "direct cancel");
    }

    // ================================================================== launch caps unchanged
    function test_launch_caps_unchanged() public view {
        assertEq(esc.maxJobAmount(), 50e6, "50 USDC per job");
        assertEq(esc.maxSessionHold(), 50e6, "50 USDC per session");
        assertEq(esc.maxEscrowBalance(), 10_000e6, "10,000 USDC in escrow");
        assertEq(reg.maxStakePerWallet(), 100e6, "100 USDC stake per wallet");
        assertEq(esc.minDisputeVerifiers(), 1, "AttackTest setUp value (production default is 2)");
    }
}
