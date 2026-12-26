// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Lane G test base: a full V1 contract set governed by the real stack (testnet profile), 10 aged verifier voters,
// 4 reviewers, a provider and a buyer, plus helpers for proposals and for a full job + dispute + 2-of-3 appeal flow
// on any set (V1 or an endorsed V2).
import {Base} from "../Base.sol";
import {MockUSDC} from "../../src/MockUSDC.sol";
import {IERC20} from "../../src/IERC20.sol";
import {ProviderRegistry} from "../../src/ProviderRegistry.sol";
import {Reputation} from "../../src/Reputation.sol";
import {JobEscrow} from "../../src/JobEscrow.sol";
import {EscrowBase} from "../../src/EscrowBase.sol";
import {VerdictAppeals} from "../../src/VerdictAppeals.sol";
import {StakeSnapshot} from "../../src/gov/StakeSnapshot.sol";
import {Governor} from "../../src/gov/Governor.sol";
import {Timelock} from "../../src/gov/Timelock.sol";
import {ParamRegistry} from "../../src/gov/ParamRegistry.sol";
import {ReleaseRegistry} from "../../src/gov/ReleaseRegistry.sol";
import {ReviewerBook} from "../../src/gov/ReviewerBook.sol";
import {JobEscrowV2} from "../../src/v2/JobEscrowV2.sol";

interface VmGov {
    function expectRevert() external;
    function recordLogs() external;
}

contract GovBase is Base {
    struct CoreSet {
        ProviderRegistry reg;
        Reputation rep;
        JobEscrow esc;
        VerdictAppeals app;
    }

    address constant TIP = 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3;
    uint8 constant CAP_CPU = 3;
    uint8 constant CAP_HOST = 4;
    uint32 constant ALL = (1 << 10) - 1;
    uint256 constant NV = 12;

    MockUSDC usdc;
    CoreSet v1;
    StakeSnapshot snap;
    Governor gov;
    Timelock tl;
    ParamRegistry pr;
    ReleaseRegistry rr;
    ReviewerBook book;
    address guardian = address(0x6A2D);
    address sentinel = address(0x5E47);
    address provider = address(0xC0DE);
    uint256 buyerKey = 0xB0B;
    address buyer;
    address[NV] voters;
    uint256[NV] vkeys;
    uint256 T;
    uint256 saltN;

    function setUp() public virtual {
        _build();
    }

    /// Fresh stack (red-team tests call it again after choosing a mutant).
    function _build() internal {
        T = 1_700_000_000;
        vm.warp(T);
        vm.roll(100);
        buyer = vm.addr(buyerKey);
        usdc = new MockUSDC();
        snap = new StakeSnapshot();
        v1 = _deployV1();
        _deployGov(address(snap));
        _people(v1);
        _age(3 hours);
    }

    // ------------------------------------------------------------------ deployment
    function _deployV1() internal returns (CoreSet memory s) {
        s.reg = new ProviderRegistry(address(this), IERC20(address(usdc)));
        s.rep = new Reputation(address(this));
        s.esc = new JobEscrow(address(this), IERC20(address(usdc)), s.reg, s.rep, TIP, 200, address(0));
        s.app = new VerdictAppeals(s.esc);
        s.reg.setAppeals(address(s.app));
        s.reg.setParams(0, 7 days, address(s.esc));
        s.rep.setWriter(address(s.esc));
        s.reg.setVerifierParams(5e6, 1 hours);
        s.reg.setSnapshot(address(snap));
    }

    function _times() internal pure virtual returns (uint256[18] memory t) {
        // proposerAge, stakeAge, review S/R/G, vote S/R/G/F, timelock T0..T3, flag window, grace, cooldown, swing, raise interval
        t = [uint256(30 minutes), 10 minutes, 10 minutes, 10 minutes, 10 minutes, 15 minutes, 15 minutes, 15 minutes, 15 minutes, 10 minutes, 15 minutes, 20 minutes, 30 minutes, 30 minutes, 30 minutes, 10 minutes, 2 minutes, 10 minutes];
    }

    function _newGovernor() internal virtual returns (Governor) {
        return new Governor(IERC20(address(usdc)), true, guardian, 365 days, [uint256(50e6), 500e6, 1_000e6], [uint256(2e6), 25e6], _times(), TIP);
    }

    function _newTimelock(address g, address[] memory t, bytes4[] memory s) internal virtual returns (Timelock) {
        return new Timelock(g, 5 minutes, t, s);
    }

    function _newParams() internal virtual returns (ParamRegistry) {
        return new ParamRegistry(true);
    }

    function _newReleases() internal virtual returns (ReleaseRegistry) {
        return new ReleaseRegistry();
    }

    function _newBook() internal virtual returns (ReviewerBook) {
        return new ReviewerBook(IERC20(address(usdc)), 10e6);
    }

    function _deployGov(address snapshot_) internal {
        gov = _newGovernor();
        pr = _newParams();
        rr = _newReleases();
        book = _newBook();
        address[] memory t = new address[](11);
        bytes4[] memory s = new bytes4[](11);
        (t[0], s[0]) = (address(pr), ParamRegistry.set.selector);
        (t[1], s[1]) = (address(pr), ParamRegistry.endLaunchGuard.selector);
        (t[2], s[2]) = (address(pr), ParamRegistry.extendPause.selector);
        (t[3], s[3]) = (address(pr), ParamRegistry.unpause.selector);
        (t[4], s[4]) = (address(pr), ParamRegistry.handOver.selector);
        (t[5], s[5]) = (address(rr), ReleaseRegistry.endorse.selector);
        (t[6], s[6]) = (address(rr), ReleaseRegistry.revoke.selector);
        (t[7], s[7]) = (address(rr), ReleaseRegistry.setSignerKey.selector);
        (t[8], s[8]) = (address(gov), Governor.setTime.selector);
        (t[9], s[9]) = (address(gov), Governor.applyFlag.selector);
        (t[10], s[10]) = (address(pr), ParamRegistry.unwire.selector); // A3-01: unwire after a plain revoke = class G
        tl = _newTimelock(address(gov), t, s);
        StakeSnapshot(snapshot_).bootstrap(address(v1.reg), address(pr), address(gov));
        gov.bootstrap(address(tl), address(pr), address(rr), address(book), snapshot_, address(v1.reg));
        pr.bootstrap(address(tl), address(gov), snapshot_, address(rr), sentinel, [address(v1.esc), address(v1.reg), address(v1.rep), address(v1.app)]);
        rr.bootstrap(address(tl), address(gov), address(pr));
        book.bootstrap(address(gov), snapshot_, TIP, guardian);
        v1.esc.transferOwnership(address(pr));
        v1.reg.transferOwnership(address(pr));
        v1.rep.transferOwnership(address(pr));
        pr.adopt(0);
    }

    function _people(CoreSet memory s) internal {
        for (uint256 i; i < NV; ++i) {
            vkeys[i] = 0x1001 + i;
            voters[i] = vm.addr(vkeys[i]);
            _regOn(s, voters[i], abi.encodePacked(hex"002408011220", bytes2(uint16(0xA000 + i))), uint256(1) << CAP_CPU, 50e6);
        }
        _regOn(s, provider, hex"0024080112201234", (uint256(1) << CAP_HOST) | (uint256(1) << CAP_CPU), 10e6);
        for (uint256 i; i < 4; ++i) {
            usdc.mint(voters[i], 10e6);
            vm.startPrank(voters[i]);
            usdc.approve(address(book), 10e6);
            book.depositFor(10e6);
            vm.stopPrank();
        }
        usdc.mint(buyer, 1_000e6);
    }

    function _regOn(CoreSet memory s, address who, bytes memory pid, uint256 caps, uint256 stake) internal {
        usdc.mint(who, stake);
        vm.startPrank(who);
        usdc.approve(address(s.reg), stake);
        s.reg.register(pid, "", stake, caps);
        vm.stopPrank();
    }

    function _age(uint256 d) internal {
        T += d;
        vm.warp(T);
        vm.roll(vm.getBlockNumber() + 10);
    }

    function _to(uint256 t) internal {
        if (t > T) T = t;
        vm.warp(T);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function _anyRevert() internal {
        VmGov(address(vm)).expectRevert();
    }

    // ------------------------------------------------------------------ proposals
    function _one(address t, bytes memory d) internal pure returns (address[] memory ts, bytes[] memory ds) {
        ts = new address[](1);
        ds = new bytes[](1);
        ts[0] = t;
        ds[0] = d;
    }

    function _setBatch(uint256 setId, uint8 p, uint256 v) internal view returns (address[] memory, bytes[] memory) {
        return _one(address(pr), abi.encodeCall(ParamRegistry.set, (setId, p, v)));
    }

    function _propose(uint256 who, address[] memory ts, bytes[] memory ds) internal returns (bytes32 id) {
        address w = voters[who];
        usdc.mint(w, 1_100e6);
        vm.startPrank(w);
        usdc.approve(address(gov), 1_100e6);
        id = gov.propose(ts, ds, keccak256("description"));
        vm.stopPrank();
    }

    /// n reviewers (voters 0..n-1) commit then reveal; families alternate 0/1 unless one=true; bits per reviewer.
    function _review(bytes32 id, uint256 n, bool oneFamily, bytes32 buildHash, uint32 failMask, bytes32 failEvidence) internal {
        bytes32[] memory salts = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            salts[i] = keccak256(abi.encode(id, i, ++saltN));
            uint32 bits = (failMask >> i) & 1 == 1 ? ALL & ~uint32(4) : ALL;
            bytes32 ev = (failMask >> i) & 1 == 1 ? failEvidence : bytes32(0);
            uint8 fam = oneFamily ? 0 : uint8(i % 2);
            bytes32 h = book.commitHash(id, voters[i], bits, fam, buildHash, ev, salts[i]);
            vm.prank(voters[i]);
            book.commit(id, h);
        }
        (uint64 re,,) = gov.reviewWindow(id);
        _to(re);
        for (uint256 i; i < n; ++i) {
            uint32 bits = (failMask >> i) & 1 == 1 ? ALL & ~uint32(4) : ALL;
            bytes32 ev = (failMask >> i) & 1 == 1 ? failEvidence : bytes32(0);
            vm.prank(voters[i]);
            book.reveal(id, bits, oneFamily ? 0 : uint8(i % 2), buildHash, ev, salts[i]);
        }
    }

    /// RT1-05 hunt: commit, next block reveal (the caller has approved the book for the bond).
    function _huntCR(address who, bytes32 id, bytes32 proof) internal {
        bytes32 salt = keccak256(abi.encode(who, proof));
        bytes32 c = book.huntCommitHash(id, who, proof, salt);
        vm.prank(who);
        book.huntCommit(id, c);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(who);
        book.hunt(id, proof, salt, "ipfs://proof");
    }

    /// Give an (aged, staked) voter a reviewer deposit.
    function _deposit(address w) internal {
        usdc.mint(w, 10e6);
        vm.startPrank(w);
        usdc.approve(address(book), 10e6);
        book.depositFor(10e6);
        vm.stopPrank();
    }

    function _votes(bytes32 id, uint256 yes, uint256 no) internal {
        for (uint256 i; i < yes + no; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, i < yes ? 1 : 0);
        }
    }

    function _voteEnd(bytes32 id) internal {
        (, uint64 ve,) = gov.reviewWindow(id);
        _to(uint256(gov.proposal(id).voteEnd) > ve ? gov.proposal(id).voteEnd : ve);
    }

    function _queueAndExecute(bytes32 id, address[] memory ts, bytes[] memory ds) internal {
        _voteEnd(id);
        gov.queue(id);
        _to(gov.proposal(id).eta);
        gov.execute(id, ts, ds);
    }

    /// Full settings proposal that passes: propose, 3 passing reviews (2 families), 6 yes votes, queue, execute.
    function _pass(address[] memory ts, bytes[] memory ds) internal returns (bytes32 id) {
        id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _queueAndExecute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Executed, "executed");
    }

    function _st(bytes32 id) internal view returns (uint256) {
        return uint256(gov.state(id));
    }

    // ------------------------------------------------------------------ job + dispute flow on any set
    function _jobStatus(CoreSet memory s, uint256 id) internal view returns (uint256) {
        (,,,,,,, EscrowBase.JobStatus st,,) = s.esc.jobs(id);
        return uint256(st);
    }

    function _verifierOf(CoreSet memory s, uint256 id) internal view returns (address v) {
        (v,,,,,,,) = s.esc.challenges(id);
    }

    function _roundVerifier(CoreSet memory s, uint256 id) internal view returns (address v) {
        (,,,,,,,,, v,,) = s.app.rounds(id);
    }

    /// Clean job paid after the dispute window; returns the provider's net payout.
    function _cleanJob(CoreSet memory s, uint256 amount) internal returns (uint256 id, uint256 paid) {
        vm.startPrank(buyer);
        usdc.approve(address(s.esc), amount);
        id = s.esc.createJob(provider, amount, T + 600, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        vm.prank(provider);
        s.esc.commitResult(id, keccak256("honest"));
        _age(s.esc.disputeWindow() + 1);
        uint256 b0 = usdc.balanceOf(provider);
        s.esc.finalize(id);
        paid = usdc.balanceOf(provider) - b0;
    }

    /// Garbage result -> challenge -> V1 rules provider wrong -> provider appeals -> V2 dissents -> V3 upholds V1
    /// (2-of-3). Asserts the round closed and the escrow owes nothing for the job.
    function _disputeFlow(CoreSet memory s) internal returns (uint256 id) {
        vm.startPrank(buyer);
        usdc.approve(address(s.esc), 1_000e6);
        id = s.esc.createJob(provider, 20e6, T + 600, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        vm.prank(provider);
        s.esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        s.esc.challenge(id);
        vm.roll(vm.getBlockNumber() + 1);
        s.esc.assignVerifier(id);
        address first = _verifierOf(s, id);
        assertTrue(first != address(0), "V1 drawn");
        vm.prank(first);
        s.esc.submitVerdict(id, false, bytes32(0));
        usdc.mint(provider, 10e6);
        vm.startPrank(provider);
        usdc.approve(address(s.app), 10e6);
        s.app.appeal(id);
        vm.stopPrank();
        vm.roll(vm.getBlockNumber() + 1);
        s.app.assignVerifier(id);
        address second = _roundVerifier(s, id);
        vm.prank(second);
        s.app.submitVerdict(id, true, bytes32(0)); // dissent
        vm.roll(vm.getBlockNumber() + 1);
        s.app.assignVerifier(id);
        address third = _roundVerifier(s, id);
        assertTrue(third != first && third != second, "V3 new");
        vm.prank(third);
        s.app.submitVerdict(id, false, bytes32(0));
        (uint8 state,,,,,,,,,,,) = s.app.rounds(id);
        assertEq(state, 2, "appeal closed 2-of-3");
        assertEq(_jobStatus(s, id), uint256(EscrowBase.JobStatus.Resolved), "resolved");
    }
}

/// V2 contract-set plan (CREATE2 through ReleaseRegistry) shared by the lifecycle and red-team suites.
abstract contract GovPlan is GovBase {
    // ------------------------------------------------------------------ V2 plan (CREATE2 through ReleaseRegistry)
    struct Plan {
        bytes[4] init; // registry, reputation, escrow, appeals
        bytes32[4] salt;
        address[4] a; // escrow, registry, reputation, appeals (ParamRegistry.addSet order)
        uint256[4] w; // minStake, unbonding, verifierStake, verifierMinAge
        bytes32[] hashes;
    }

    function _plan() internal view returns (Plan memory p) {
        for (uint256 i; i < 4; ++i) p.salt[i] = bytes32(uint256(0x5e70 + i));
        p.init[0] = abi.encodePacked(type(ProviderRegistry).creationCode, abi.encode(address(pr), address(usdc)));
        address reg2 = rr.predict(keccak256(p.init[0]), p.salt[0]);
        p.init[1] = abi.encodePacked(type(Reputation).creationCode, abi.encode(address(pr)));
        address rep2 = rr.predict(keccak256(p.init[1]), p.salt[1]);
        p.init[2] = abi.encodePacked(type(JobEscrowV2).creationCode, abi.encode(address(pr), address(usdc), reg2, rep2, TIP, uint16(200), address(0)));
        address esc2 = rr.predict(keccak256(p.init[2]), p.salt[2]);
        p.init[3] = abi.encodePacked(type(VerdictAppeals).creationCode, abi.encode(esc2));
        address app2 = rr.predict(keccak256(p.init[3]), p.salt[3]);
        p.a = [esc2, reg2, rep2, app2];
        p.w = [uint256(0), 7 days, 5e6, 1 hours];
        p.hashes = new bytes32[](4);
        for (uint256 i; i < 4; ++i) p.hashes[i] = keccak256(p.init[i]);
    }

    function _releaseBatch(Plan memory p, uint32 nodeVersion) internal view returns (address[] memory ts, bytes[] memory ds) {
        ts = new address[](2);
        ds = new bytes[](2);
        ts[0] = address(rr);
        ts[1] = address(rr);
        ds[0] = abi.encodeCall(ReleaseRegistry.endorse, (uint8(1), uint64(0), uint32(2), uint32(0), keccak256("V2 set: commit, recipe, selectors, layout, notes"), bytes32(0), keccak256(abi.encode(p.a, p.w)), p.hashes));
        ds[1] = abi.encodeCall(ReleaseRegistry.endorse, (uint8(2), uint64(0), nodeVersion, uint32(101), keccak256("node release notes"), sha256("manifest v0.3.0"), bytes32(0), new bytes32[](0)));
    }

    function _deployV2(Plan memory p) internal returns (CoreSet memory s) {
        uint256 idx = rr.count() - 2;
        for (uint256 i; i < 4; ++i) {
            address got = rr.deployEndorsed(idx, p.init[i], p.salt[i]);
            assertTrue(got == (i == 0 ? p.a[1] : i == 1 ? p.a[2] : i == 2 ? p.a[0] : p.a[3]), "CREATE2 prediction");
        }
        pr.addSet(p.a, p.w);
        s = CoreSet(ProviderRegistry(p.a[1]), Reputation(p.a[2]), JobEscrow(p.a[0]), VerdictAppeals(p.a[3]));
    }

    /// Approved release: 3 reviewers (2 families) attest the real build hash, 8 of 12 vote yes, 7 d tier.
    /// @dev A3-03: end the probation of a wired set's registry (past its release's flag window + TL_T1, unflagged).
    function _activateSet(bytes32 rel, CoreSet memory s) internal {
        uint256 at = uint256(gov.proposal(rel).doneAt) + gov.flagWindow() + gov.times(10) + 1;
        if (block.timestamp < at) _to(at);
        pr.activate(address(s.reg));
    }

    function _approveRelease(Plan memory p) internal returns (bytes32 id, address[] memory ts, bytes[] memory ds) {
        (ts, ds) = _releaseBatch(p, 102);
        id = _propose(6, ts, ds);
        assertEq(gov.proposal(id).cls, 2, "class R from the target");
        _review(id, 3, false, keccak256(abi.encode(p.hashes)), 0, 0);
        _votes(id, 8, 0);
        _queueAndExecute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Executed, "release executed");
    }

}
