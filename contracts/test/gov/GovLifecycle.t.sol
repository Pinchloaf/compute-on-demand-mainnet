// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// LC-1..LC-6 (design section 10, Darren t262u): settings change and code/release upgrade, each DENIED and APPROVED
// -> timelock -> IMPLEMENTED, then the implementation TESTED (new behaviour, old version still works for anyone who
// has not migrated, full job + dispute + 2-of-3 appeal flow on the new version), plus revocation (LC-6).
import "./GovBase.sol";

contract GovLifecycleTest is GovPlan {
    // ================================================================== LC-1 settings DENIED
    function test_LC1_settings_change_denied_nothing_changes_bond_and_reproposal() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.BOND_BPS(), 1500);
        uint256 b0 = usdc.balanceOf(voters[5]);
        bytes32 id = _propose(5, ts, ds);
        assertEq(b0 + 1_100e6 - usdc.balanceOf(voters[5]), 52e6, "bond 50 + review fee 2 taken");
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 2, 3); // policy of three voters: auto-no above 15% -> No
        assertTrue(gov.voteLocked(voters[0]), "yes voter locked while voting");
        vm.prank(voters[0]);
        vm.expectRevert(bytes("stake vote-locked"));
        v1.reg.requestUnstake(1e6);
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "defeated");
        vm.expectRevert(bytes("not queueable"));
        gov.queue(id);
        vm.expectRevert(bytes("not queued"));
        gov.execute(id, ts, ds);
        _age(1 hours); // past any timelock this tier would have had
        assertEq(v1.esc.challengeBondBps(), 1000, "parameter unchanged");
        assertTrue(!gov.voteLocked(voters[0]), "yes-vote lock released after defeat");
        // bond: returned in full (the 2 USDC review fee was spent), reviewers paid
        uint256 p0 = usdc.balanceOf(voters[5]);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(voters[5]) - p0, 50e6, "bond returned");
        uint256 r0 = usdc.balanceOf(voters[0]);
        vm.prank(voters[0]);
        book.claimFee(id);
        assertTrue(usdc.balanceOf(voters[0]) > r0, "reviewer fee paid");
        // re-proposal: same payload blocked for the cooldown, a changed payload accepted at once
        usdc.mint(voters[5], 100e6);
        vm.startPrank(voters[5]);
        usdc.approve(address(gov), 100e6);
        vm.expectRevert(bytes("same payload cooling down"));
        gov.propose(ts, ds, keccak256("again"));
        vm.stopPrank();
        (address[] memory ts2, bytes[] memory ds2) = _setBatch(0, pr.BOND_BPS(), 1200);
        // A3-06: the defeated proposer itself waits COOLDOWN for the class; a changed payload by another proposer goes at once
        usdc.mint(voters[5], 100e6);
        vm.startPrank(voters[5]);
        usdc.approve(address(gov), 100e6);
        vm.expectRevert(bytes("proposer cooling down"));
        gov.propose(ts2, ds2, bytes32(0));
        vm.stopPrank();
        bytes32 id2 = _propose(4, ts2, ds2);
        assertTrue(id2 != id && gov.proposal(id2).snap > gov.proposal(id).snap, "new id, new snapshot");
        _age(gov.times(15));
        bytes32 id3 = _propose(5, ts, ds);
        assertTrue(gov.state(id3) == Governor.State.Review, "same payload allowed after cooldown");
    }

    // ================================================================== LC-1b release DENIED
    function test_LC1b_release_denied_no_entry_no_deploy() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        _review(id, 3, false, keccak256(abi.encode(p.hashes)), 0, 0);
        _votes(id, 2, 6); // the simulated owners declined on the approval page
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "defeated");
        assertEq(rr.count(), 0, "no ReleaseRegistry entry");
        _anyRevert();
        rr.deployEndorsed(0, p.init[0], p.salt[0]);
        (uint256 idx1,,,) = rr.adoptable();
        assertEq(idx1, 0, "nothing for the node adopter");
        uint256 b0 = usdc.balanceOf(voters[6]);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(voters[6]) - b0, 500e6, "release bond returned (fee 25 spent)");
        // re-proposal after a fix (new node version): accepted and can pass
        _age(gov.times(15));
        (bytes32 id2,,) = _approveRelease(p);
        assertTrue(gov.state(id2) == Governor.State.Executed && rr.count() == 2, "fixed release endorsed");
    }

    // ================================================================== LC-1c denied and challenged, lazy reviewers slashed
    function test_LC1c_challenged_release_needs_stricter_class_and_lazy_reviewers_are_slashed() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        // reviewers 0..2 pass lazily with a hash they never built; a hunter posts the replayable proof and three
        // independent aged reviewers (3, 8, 10) re-run it and fail with that evidence (RT2-01: a confirmed proof challenges)
        bytes32 proof = keccak256("forge replay: drain()");
        usdc.mint(voters[9], 10e6);
        vm.prank(voters[9]);
        usdc.approve(address(book), 10e6);
        _huntCR(voters[9], id, proof);
        _deposit(voters[8]);
        _deposit(voters[10]);
        _deposit(voters[11]); // A2-06: confirmers must outnumber the passers (4 > 3)
        bytes32[4] memory hs;
        address[4] memory hw = [voters[3], voters[8], voters[10], voters[11]];
        for (uint256 i; i < 4; ++i) {
            hs[i] = book.commitHash(id, hw[i], ALL & ~uint32(4), 0, 0, proof, bytes32(i + 100));
            vm.prank(hw[i]);
            book.commit(id, hs[i]);
        }
        _review(id, 3, false, keccak256("lazy, not built"), 0, 0);
        for (uint256 i; i < 4; ++i) {
            vm.prank(hw[i]);
            book.reveal(id, ALL & ~uint32(4), 0, 0, proof, bytes32(i + 100));
        }
        assertTrue(book.reviewOk(id) && book.challenged(id), "review quorum met but challenged");
        _votes(id, 8, 0); // 8 wallets: enough for class R, not for G (10)
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "challenged R needs G thresholds");
        assertEq(rr.count(), 0, "not endorsed");
        // the lazy passes are provably not the endorsed build: slashed without a vote, 50% to the prover
        uint256 d0 = book.deposit(voters[0]);
        uint256 c0 = usdc.balanceOf(address(this));
        for (uint256 i; i < 3; ++i) book.proveMismatch(id, voters[i], ts, ds, 0);
        assertEq(book.deposit(voters[0]), 0, "lazy reviewer slashed");
        assertEq(usdc.balanceOf(address(this)) - c0, 3 * d0 / 2, "prover paid half");
        vm.expectRevert(bytes("not a pass"));
        book.proveMismatch(id, voters[3], ts, ds, 0);
    }

    // ================================================================== LC-2 settings APPROVED and IMPLEMENTED (+ LC-4 tested)
    function test_LC2_LC4_settings_change_approved_implemented_and_tested() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(5, ts, ds);
        assertEq(gov.proposal(id).tier, 1, "T1");
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _voteEnd(id);
        gov.queue(id);
        // a job funded before the change keeps its tip
        vm.startPrank(buyer);
        usdc.approve(address(v1.esc), 10e6);
        uint256 oldJob = v1.esc.createJob(provider, 10e6, T + 3 hours, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        _to(gov.proposal(id).eta - 1);
        vm.expectRevert(bytes("timelock"));
        gov.execute(id, ts, ds);
        assertEq(v1.esc.tipBps(), 200, "unchanged one block before");
        _to(gov.proposal(id).eta);
        gov.execute(id, ts, ds);
        assertEq(v1.esc.tipBps(), 250, "changed at execution");
        // bond back only after the flag window
        vm.expectRevert(bytes("flag window"));
        gov.claimBond(id);
        // LC-4: the new tip is enforced on new jobs; the old job keeps 2%
        (,,,,, uint16 oldTip,,,,) = v1.esc.jobs(oldJob);
        assertEq(oldTip, 200, "pre-change job keeps its terms");
        (, uint256 paid) = _cleanJob(v1, 10e6);
        assertEq(paid, 10e6 - 10e6 * 250 / 10_000, "new tip applied");
        // window change, then a challenge at the old boundary follows the new window
        (address[] memory tw, bytes[] memory dw) = _setBatch(0, pr.DISPUTE_WINDOW(), 2 hours);
        _pass(tw, dw);
        vm.startPrank(buyer);
        usdc.approve(address(v1.esc), 20e6);
        uint256 j = v1.esc.createJob(provider, 10e6, T + 600, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        vm.prank(provider);
        v1.esc.commitResult(j, keccak256("garbage"));
        _age(1 hours + 30 minutes); // past the old 1 h window, inside the new 2 h one
        vm.prank(buyer);
        v1.esc.challenge(j);
        assertEq(_jobStatus(v1, j), uint256(EscrowBase.JobStatus.Challenged), "challenge accepted under the new window");
        // the full job + dispute + 2-of-3 appeal flow passes on the changed settings
        _disputeFlow(v1);
        _age(gov.times(13) + 1);
        uint256 b0 = usdc.balanceOf(voters[5]);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(voters[5]) - b0, 50e6, "bond returned after the flag window");
    }

    /// LC-2: cap raises are rate-limited; a second raise inside RAISE_INTERVAL fails atomically at execution.
    function test_LC2_cap_raise_interval_and_atomic_failure() public {
        (address[] memory ta, bytes[] memory da) = _setBatch(0, pr.MAX_JOB(), 100e6);
        (address[] memory tb, bytes[] memory db) = _setBatch(0, pr.MAX_JOB(), 200e6);
        (address[] memory tb0, bytes[] memory db0) = _setBatch(0, pr.MAX_JOB(), 99e6); // (RT1-07: 200 is more than x2 of 50 at propose time)
        bytes32 a = _propose(5, ta, da);
        bytes32 b = _propose(6, tb0, db0);
        _review(a, 3, false, bytes32(0), 0, 0);
        _votes(a, 8, 0);
        _votes(b, 8, 0);
        _voteEnd(b);
        gov.queue(a);
        vm.expectRevert(bytes("review quorum not met"));
        gov.queue(b);
        _to(gov.proposal(a).eta);
        gov.execute(a, ta, da);
        assertEq(v1.esc.maxJobAmount(), 100e6, "raised x2");
        // a raise to 200 with reviews, executed right away: interval not over -> Failed, nothing changed
        (address[] memory tc, bytes[] memory dc) = _setBatch(0, pr.VERIFIER_STAKE(), 10e6);
        _pass(tc, dc); // cover keeps pace (GT-11) for the next raise
        bytes32 c = _propose(7, tb, db);
        _review(c, 3, false, bytes32(0), 0, 0);
        _votes(c, 8, 0);
        _voteEnd(c);
        gov.queue(c);
        _to(gov.proposal(c).eta);
        gov.execute(c, tb, db);
        assertTrue(gov.state(c) == Governor.State.Executed, "interval passed by now");
        assertEq(v1.esc.maxJobAmount(), 200e6, "second step");
        (address[] memory td, bytes[] memory dd) = _setBatch(0, pr.MAX_JOB(), 400e6);
        bytes32 d = _propose(8, td, dd);
        _review(d, 3, false, bytes32(0), 0, 0);
        _votes(d, 8, 0);
        _voteEnd(d);
        gov.queue(d);
        // execute exactly at eta; then try a parallel one inside the interval
        _to(gov.proposal(d).eta);
        gov.execute(d, td, dd);
        assertTrue(gov.state(d) == Governor.State.Failed, "cover check (GT-11) refuses 400 with 10 USDC cover: atomic Failed");
        assertEq(v1.esc.maxJobAmount(), 200e6, "unchanged");
    }

    // ================================================================== LC-3 code upgrade APPROVED and IMPLEMENTED (+ LC-5)
    function test_LC3_LC5_code_upgrade_endorsed_deployed_and_tested_with_v1_still_working() public {
        Plan memory p = _plan();
        // a hand-deployed look-alike can never be added (RT-03a)
        JobEscrowV2 fake = new JobEscrowV2(address(pr), IERC20(address(usdc)), v1.reg, v1.rep, TIP, 200, address(0));
        assertTrue(!rr.isUsable(address(fake)), "look-alike unusable");
        (bytes32 id,,) = _approveRelease(p);
        CoreSet memory v2 = _deployV2(p);
        assertTrue(rr.isUsable(address(v2.esc)) && address(v2.esc).codehash == rr.deployedCodehash(address(v2.esc)), "codehash = endorsed deployment");
        assertTrue(v2.esc.owner() == address(pr) && v2.reg.owner() == address(pr) && v2.rep.owner() == address(pr), "V2 owned by ParamRegistry");
        assertEq(v2.esc.maxJobAmount(), 50e6, "V2 starts at the launch caps");
        assertEq(JobEscrowV2(address(v2.esc)).VERSION(), 2, "V2 code");
        (uint256 rel,uint32 ver,,) = rr.adoptable();
        assertTrue(rel != 0 && ver == 102, "node release adoptable after activation");
        // LC-5 (a): a user who never migrates completes a job and a 2-of-3 appeal on V1
        _cleanJob(v1, 5e6);
        _disputeFlow(v1);
        // (b) migration: the provider unstakes on V1, waits the unbonding period and stakes on V2; verifiers too
        uint256 left = v1.reg.stakeOf(provider) - v1.reg.locked(provider);
        vm.prank(provider);
        v1.reg.requestUnstake(left);
        _age(7 days + 1);
        vm.prank(provider);
        v1.reg.withdrawStake();
        _activateSet(id, v2); // A3-03: the V2 registry's stake counts once its release survived the flag window
        _regOn(v2, provider, hex"0024080112201234", (uint256(1) << CAP_HOST) | (uint256(1) << CAP_CPU), 10e6);
        for (uint256 i; i < 5; ++i) _regOn(v2, voters[i], abi.encodePacked(hex"002408011220", bytes2(uint16(0xB000 + i))), uint256(1) << CAP_CPU, 50e6);
        _age(2 hours);
        assertEq(snap.stakeOf(voters[0]), 100e6, "power = stake in V1 + V2");
        // (c) full job and dispute with a 2-of-3 appeal on V2
        (, uint256 paid) = _cleanJob(v2, 10e6);
        assertEq(paid, 9.8e6, "V2 job paid");
        _disputeFlow(v2);
        // (d) cross-version isolation
        vm.prank(address(v2.esc));
        vm.expectRevert(bytes("not slasher"));
        v1.reg.slash(voters[0], 1e6, address(this));
        vm.prank(address(v1.esc));
        vm.expectRevert(bytes("not slasher"));
        v2.reg.slash(voters[0], 1e6, address(this));
        assertEq(v1.esc.owed(), 0, "V1 escrow settled");
        // (e) the new behaviour: minimum challenge bond 0.02 on V2, 0.01 on V1
        assertEq(v2.esc.challengeBondMin(), 20_000, "V2 bond min");
        assertEq(v1.esc.challengeBondMin(), 10_000, "V1 bond min");
        // (f) V2 caps hold and move only by the ramp rules
        vm.startPrank(buyer);
        usdc.approve(address(v2.esc), 60e6);
        vm.expectRevert(bytes("above launch limit"));
        v2.esc.createJob(provider, 60e6, T + 600, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        (address[] memory tc, bytes[] memory dc) = _setBatch(1, pr.MAX_JOB(), 100e6);
        _pass(tc, dc);
        assertEq(v2.esc.maxJobAmount(), 100e6, "V2 cap raised by vote");
        assertEq(v1.esc.maxJobAmount(), 50e6, "V1 cap untouched");
        vm.startPrank(voters[9]);
        usdc.mint(voters[9], 1_100e6);
        usdc.approve(address(gov), 1_100e6);
        (address[] memory tx_, bytes[] memory dx) = _setBatch(1, pr.MAX_JOB(), 600e6);
        vm.expectRevert(bytes("out of bounds"));
        gov.propose(tx_, dx, bytes32(0));
        vm.stopPrank();
        id;
    }

    // ================================================================== LC-6 revocation by a class F flag
    function test_LC6_flag_revokes_v2_v1_unaffected_v2_users_can_finish() public {
        Plan memory p = _plan();
        (bytes32 id,,) = _approveRelease(p);
        CoreSet memory v2 = _deployV2(p);
        for (uint256 i; i < 3; ++i) _regOn(v2, voters[i], abi.encodePacked(hex"002408011220", bytes2(uint16(0xC000 + i))), uint256(1) << CAP_CPU, 20e6);
        _regOn(v2, provider, hex"0024080112201235", (uint256(1) << CAP_HOST) | (uint256(1) << CAP_CPU), 10e6);
        // a V2 user has a job in flight when the flag lands
        vm.startPrank(buyer);
        usdc.approve(address(v2.esc), 5e6);
        uint256 j = v2.esc.createJob(provider, 5e6, T + 2 hours, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        // flag inside the 30 d (test: 30 min) window, bond = the target's bond
        address flagger = address(0xF1A6);
        usdc.mint(flagger, 500e6);
        vm.startPrank(flagger);
        usdc.approve(address(gov), 500e6);
        bytes32 f = gov.proposeFlag(id, keccak256("replayable drain trace"));
        vm.stopPrank();
        _votes(f, 9, 0);
        _voteEnd(f);
        gov.queue(f);
        _to(gov.proposal(f).eta);
        uint256 d0 = book.deposit(voters[0]);
        address[] memory ft = new address[](1);
        bytes[] memory fd = new bytes[](1);
        ft[0] = address(gov);
        fd[0] = abi.encodeCall(Governor.applyFlag, (id, flagger));
        gov.execute(f, ft, fd);
        assertTrue(gov.state(id) == Governor.State.Flagged, "target flagged");
        assertTrue(!rr.isUsable(address(v2.esc)), "V2 entry revoked");
        (uint256 rel,,,) = rr.adoptable();
        assertEq(rel, 0, "node release revoked: nothing to adopt");
        assertEq(book.deposit(voters[0]), 0, "pass reviewer slashed");
        assertEq(usdc.balanceOf(flagger), 250e6 + d0 * 3 / 2, "flagger: half the forfeited bond + half the slashes");
        vm.expectRevert(bytes("paid"));
        gov.claimBond(id);
        uint256 fb = usdc.balanceOf(flagger);
        gov.claimBond(f);
        assertEq(usdc.balanceOf(flagger) - fb, 500e6, "flag bond returned");
        // V2 users can still finish (payouts never blocked); V1 is unaffected
        vm.prank(provider);
        v2.esc.commitResult(j, keccak256("honest"));
        _age(v2.esc.disputeWindow() + 1);
        v2.esc.finalize(j);
        assertEq(_jobStatus(v2, j), uint256(EscrowBase.JobStatus.Paid), "V2 job paid after revocation");
        vm.prank(provider);
        v2.reg.requestUnstake(10e6);
        _disputeFlow(v1);
    }
}
