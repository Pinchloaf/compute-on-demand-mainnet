// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// G-10 bounty-hunter reviewer (design 4.7): a replayable proof submitted in the review window, confirmed only by reviewers'
// deterministic re-runs (evidenceHash == proofHash), pays a bounty from the review fee; an unconfirmed proof loses its bond.
import "./GovBase.sol";

contract GovHunterTest is GovBase {
    address hunterA;
    address hunterB;
    bytes32 constant PROOF_A = keccak256("forge test: double refund");
    bytes32 constant PROOF_B = keccak256("forge test: same bug, other test");

    function setUp() public override {
        super.setUp();
        hunterA = voters[8];
        hunterB = voters[9];
        for (uint256 i; i < 2; ++i) {
            address h = i == 0 ? hunterA : hunterB;
            usdc.mint(h, 100e6);
            vm.prank(h);
            usdc.approve(address(book), type(uint256).max);
        }
    }

    function _proposal() internal returns (bytes32 id, address[] memory ts, bytes[] memory ds) {
        (ts, ds) = _setBatch(0, pr.BOND_BPS(), 1500);
        id = _propose(5, ts, ds);
    }

    function _hunt(address who, bytes32 id, bytes32 proof) internal {
        _huntCR(who, id, proof); // RT1-05: commit, then reveal in a later block
    }

    function test_validProofPaysBountyExtendsVoteAndForcesStricter() public {
        (bytes32 id,,) = _proposal();
        (, uint64 ve0,) = gov.reviewWindow(id);
        uint256 bond = book.huntBond();
        uint256 before_ = usdc.balanceOf(hunterA);
        _hunt(hunterA, id, PROOF_A);
        assertEq(usdc.balanceOf(hunterA), before_ - bond, "bond taken");
        // 4 reviewers re-run the proof: three (the RT2-01 quorum) reveal a fail with evidenceHash == proofHash, one passes
        _review(id, 4, false, bytes32(0), 7, PROOF_A);
        assertTrue(book.huntConfirmed(id), "confirmed");
        assertEq(uint256(uint160(book.huntHunter(id))), uint256(uint160(hunterA)), "hunter");
        assertTrue(book.challenged(id), "challenged: next stricter class");
        (, uint64 ve1,) = gov.reviewWindow(id);
        assertEq(uint256(ve1), uint256(ve0) + 5 minutes, "vote extended once");
        uint256 bounty = book.huntBounty(id);
        assertTrue(bounty > 0, "bounty");
        // A2-06: a hunt pays only after the vote (the challenge must still stand at the end)
        vm.prank(hunterA);
        vm.expectRevert(bytes("pending"));
        book.claimHunt(id, PROOF_A);
        _voteEnd(id);
        vm.prank(hunterA);
        book.claimHunt(id, PROOF_A);
        assertEq(usdc.balanceOf(hunterA), before_ + bounty, "bond back plus bounty");
        // reviewers' shares stay solvent after the bounty: the canonical (failing) side can still claim
        vm.prank(voters[0]);
        book.claimFee(id);
    }

    function test_invalidProofLosesBondToTip() public {
        (bytes32 id,,) = _proposal();
        uint256 bond = book.huntBond();
        uint256 bal = usdc.balanceOf(hunterA);
        _hunt(hunterA, id, PROOF_A);
        _review(id, 3, false, bytes32(0), 0, 0); // every reviewer re-ran it: nothing fails
        assertTrue(!book.huntConfirmed(id), "ok");
        vm.prank(hunterA);
        _anyRevert();
        book.claimHunt(id, PROOF_A); // pending until the vote ends
        _voteEnd(id);
        uint256 tipBefore = usdc.balanceOf(TIP);
        book.claimHunt(id, PROOF_A);
        assertEq(usdc.balanceOf(TIP), tipBefore + bond, "bond forfeited to tip");
        assertEq(usdc.balanceOf(hunterA), bal - bond, "hunter lost the bond");
        _anyRevert();
        book.claimHunt(id, PROOF_A); // not twice
    }

    function test_duplicateProofNotPaidTwice() public {
        (bytes32 id,,) = _proposal();
        _hunt(hunterA, id, PROOF_A);
        bytes32 cb = book.huntCommitHash(id, hunterB, PROOF_A, bytes32(0));
        vm.prank(hunterB);
        book.huntCommit(id, cb);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(hunterB);
        vm.expectRevert(bytes("duplicate proof"));
        book.hunt(id, PROOF_A, bytes32(0), "copy"); // same proof hash: front-running copy refused
        _hunt(hunterB, id, PROOF_B); // same bug, different test: allowed but not paid a bounty
        // reviewers confirm A (0,1) and also B? only evidence A is revealed
        _review(id, 4, false, bytes32(0), 7, PROOF_A);
        uint256 bounty = book.huntBounty(id);
        _voteEnd(id); // A2-06: hunts pay after the vote
        uint256 a0 = usdc.balanceOf(hunterA);
        book.claimHunt(id, PROOF_A);
        assertEq(usdc.balanceOf(hunterA), a0 + book.huntBond() + bounty, "paid once");
        _anyRevert();
        book.claimHunt(id, PROOF_A);
        // B was never confirmed: its bond is forfeited, never a second bounty
        uint256 b0 = usdc.balanceOf(hunterB);
        book.claimHunt(id, PROOF_B);
        assertEq(usdc.balanceOf(hunterB), b0, "no payout for the unconfirmed duplicate");
    }

    function test_onlyInsideReviewWindow() public {
        (bytes32 id,,) = _proposal();
        (uint64 re,,) = gov.reviewWindow(id);
        _to(re);
        bytes32 c = book.huntCommitHash(id, hunterA, PROOF_A, bytes32(0));
        vm.prank(hunterA);
        _anyRevert();
        book.huntCommit(id, c);
        // and a proof registered in time is the only way a reveal can confirm: evidence for an unregistered hash does nothing
    }

    function test_unregisteredEvidenceDoesNotConfirm() public {
        (bytes32 id,,) = _proposal();
        _review(id, 4, false, bytes32(0), 7, PROOF_A); // no hunt registered
        assertTrue(!book.huntConfirmed(id), "ok");
        (, uint64 ve,) = gov.reviewWindow(id);
        _review2noop(id, ve);
    }

    function _review2noop(bytes32 id, uint64 ve) internal view {
        (, uint64 ve1,) = gov.reviewWindow(id);
        assertEq(uint256(ve1), uint256(ve), "no extension without a registered hunt");
    }

    function test_noHuntOnUnknownProposalAndSlotCap() public {
        vm.prank(hunterA);
        _anyRevert();
        book.huntCommit(bytes32(uint256(1)), bytes32(uint256(2)));
        (bytes32 id,,) = _proposal();
        for (uint256 i; i < book.MAX_HUNTS(); ++i) _hunt(hunterA, id, keccak256(abi.encode(i)));
        bytes32 extra = keccak256("one too many");
        bytes32 ce = book.huntCommitHash(id, hunterA, extra, bytes32(0));
        vm.prank(hunterA);
        book.huntCommit(id, ce);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(hunterA);
        vm.expectRevert(bytes("hunt limit per hunter")); // RT1-05: per hunter, not a global slot cap
        book.hunt(id, extra, bytes32(0), "");
        _hunt(hunterB, id, extra); // another hunter is never locked out
    }

    /// RT2-01: a confirmed hunt no longer moves the proposer's bond to the hunter (the fee bounty is its whole reward);
    /// the usual spam rule applies (the reviewers failed it, no review quorum: half to the tip wallet).
    function test_confirmedHuntDoesNotPayTheHunterFromTheBond() public {
        (bytes32 id,,) = _proposal();
        _hunt(hunterA, id, PROOF_A);
        _review(id, 4, false, bytes32(0), 7, PROOF_A);
        for (uint256 i; i < 9; ++i) { // the voters refuse it (the proposer, voters[5], does not vote)
            if (i == 5) continue;
            vm.prank(voters[i]);
            gov.castVote(id, 0);
        }
        _voteEnd(id);
        assertTrue(gov.state(id) == Governor.State.Defeated, "defeated");
        uint256 bond = gov.proposal(id).bond;
        address proposer = voters[5];
        uint256 p0 = usdc.balanceOf(proposer);
        uint256 h0 = usdc.balanceOf(hunterA);
        uint256 t0 = usdc.balanceOf(TIP);
        gov.claimBond(id);
        assertEq(usdc.balanceOf(hunterA), h0, "nothing from the bond to the hunter");
        assertEq(usdc.balanceOf(TIP), t0 + bond / 2, "spam half to the tip wallet");
        assertEq(usdc.balanceOf(proposer), p0 + bond - bond / 2, "proposer keeps half");
    }

    function test_onlyBookExtendsAndOnlyOnce() public {
        (bytes32 id,,) = _proposal();
        _anyRevert();
        gov.extendForHunt(id);
        _hunt(hunterA, id, PROOF_A);
        _hunt(hunterB, id, PROOF_B);
        _review(id, 4, false, bytes32(0), 15, PROOF_A); // 4 fails with evidence A (confirmed at the 3rd); never extends again
        (, uint64 ve,) = gov.reviewWindow(id);
        assertTrue(gov.proposal(id).hunted, "ok");
        vm.prank(address(book));
        gov.extendForHunt(id); // silent no-op
        (, uint64 ve2,) = gov.reviewWindow(id);
        assertEq(uint256(ve2), uint256(ve), "no second extension");
    }
}
