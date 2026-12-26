// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RT red-team PoCs (design section 11.3), on-chain part. Every PoC is written so that "attack succeeded" is a
// predicate: _real tests assert it is FALSE on the hardened stack, _naive tests assert it is TRUE on the naive baseline
// (test/gov/naive), _mutant tests assert it is TRUE on the build with that defence removed (test/gov/mutants). Where
// two layers stop an attack, a single-layer mutant is shown still blocked and the two-layer mutant succeeds.
// The node-side PoCs (RT-01e, RT-02a-d, RT-03c, RT-08b, RT-08c, RT-09a-d, RT-10c) are in node/test/redteam-gov/.
import "./GovBase.sol";
import "./naive/Naive.sol";
import "./mutants/Mutants.sol";
import "./fixtures/Backdoors.sol";

contract GovAnyProposer is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function canPropose(address) public pure override returns (bool) {
        return true;
    }
}

contract EvilPlugin {
    function pwn() external {
        assembly {
            sstore(0, 0x000000000000000000000000000000000000bEEF)
        }
    }
}

contract ReentrantProposer is IHook {
    Governor public g;
    bytes32 public id;
    uint256 public hits;

    function setup(Governor g_, ProviderRegistry reg, MockUSDC u, HookUSDC h, bytes memory pid) external {
        g = g_;
        u.approve(address(reg), type(uint256).max);
        reg.register(pid, "", 50e6, uint256(1) << 3);
        h.approve(address(g_), type(uint256).max);
    }

    function propose(address[] calldata t, bytes[] calldata d) external {
        id = g.propose(t, d, bytes32(0));
    }

    function claim() external {
        g.claimBond(id);
    }

    function onTokens() external {
        if (hits++ < 3) try g.claimBond(id) {} catch {}
    }
}

contract GovRedTeamTest is GovPlan {
    uint8 gm;
    uint8 tmu;
    uint8 pm;
    uint8 rm;
    uint8 bm;
    uint256 glife = 365 days;
    address constant ATK = 0x000000000000000000000000000000000000bEEF;

    // ------------------------------------------------------------------ mutant factories
    function _newGovernor() internal override returns (Governor) {
        IERC20 t = IERC20(address(usdc));
        uint256[3] memory b = [uint256(50e6), 500e6, 1_000e6];
        uint256[2] memory f = [uint256(2e6), 25e6];
        uint256[18] memory tm = _times();
        if (gm == 1) return new GovNoAge(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 2) return new GovNoSnapshot(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 3) return new GovNoCap(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 4) return new GovNoLock(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 5) return new GovNoWalletMin(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 6) return new GovNoChallenge(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 7) return new GovNoSwing(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 8) return new GovAnyTarget(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 9) return new GovNoReview(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 10) return new GovNoEta(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 11) return new GovNoGuardianExpiry(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 12) return new GovWeakBallot(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 13) return new GovNoSpamLimits(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 14) return new GovNoGrace(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 15) return new GovGuardianSetter(t, true, guardian, glife, b, f, tm, TIP);
        if (gm == 16) return new GovAnyProposer(t, true, guardian, glife, b, f, tm, TIP);
        return new Governor(t, true, guardian, glife, b, f, tm, TIP);
    }

    function _newTimelock(address g, address[] memory t, bytes4[] memory s) internal override returns (Timelock) {
        if (tmu == 1) return new TlAllowAll(g, 5 minutes, t, s);
        if (tmu == 2) return new TlNoReady(g, 5 minutes, t, s);
        return new Timelock(g, 5 minutes, t, s);
    }

    function _newParams() internal override returns (ParamRegistry) {
        if (pm == 1) return new PrNoBounds();
        if (pm == 2) return new PrNoStep();
        if (pm == 4) return new PrNoPauseExpiry();
        if (pm == 5) return new PrPassthrough();
        return new ParamRegistry(true);
    }

    function _newReleases() internal override returns (ReleaseRegistry) {
        if (rm == 1) return new RrNoInitCheck();
        if (rm == 2) return new RrRegister();
        return new ReleaseRegistry();
    }

    function _newBook() internal override returns (ReviewerBook) {
        if (bm == 1) return new BookNoBind(IERC20(address(usdc)), 10e6);
        if (bm == 2) return new BookNoSlash(IERC20(address(usdc)), 10e6);
        return new ReviewerBook(IERC20(address(usdc)), 10e6);
    }

    function _mut(uint8 g_, uint8 t_, uint8 p_, uint8 r_, uint8 b_) internal {
        (gm, tmu, pm, rm, bm) = (g_, t_, p_, r_, b_);
        _build();
    }

    // ------------------------------------------------------------------ naive helpers
    function _naive() internal returns (NaiveGovernor ng) {
        ng = new NaiveGovernor(INaiveStake(address(v1.reg)), 15 minutes, 0, guardian);
    }

    function _naiveVote(NaiveGovernor ng, uint256 id, uint256 from, uint256 n, bool support) internal {
        for (uint256 i = from; i < from + n; ++i) {
            vm.prank(voters[i]);
            ng.castVote(id, support);
        }
    }

    /// A core set owned directly by the naive governor (the "in-place owner" baseline).
    function _naiveSet(NaiveGovernor ng) internal returns (CoreSet memory s) {
        s.reg = new ProviderRegistry(address(this), IERC20(address(usdc)));
        s.rep = new Reputation(address(this));
        s.esc = new JobEscrow(address(this), IERC20(address(usdc)), s.reg, s.rep, TIP, 200, address(0));
        s.app = new VerdictAppeals(s.esc);
        s.reg.setAppeals(address(s.app));
        s.reg.setParams(0, 7 days, address(s.esc));
        s.rep.setWriter(address(s.esc));
        s.esc.transferOwnership(address(ng));
        s.reg.transferOwnership(address(ng));
        vm.startPrank(guardian);
        ng.adminCall(address(s.esc), abi.encodeWithSignature("acceptOwnership()"));
        ng.adminCall(address(s.reg), abi.encodeWithSignature("acceptOwnership()"));
        vm.stopPrank();
    }

    function _naivePass(NaiveGovernor ng, address t, bytes memory d) internal returns (bool ok) {
        uint256 id = ng.propose(t, d);
        _naiveVote(ng, id, 8, 4, true); // the attacker's 4 wallets; nobody else shows up
        _age(16 minutes);
        (ok,) = address(ng).call(abi.encodeCall(NaiveGovernor.execute, (id)));
    }

    function _hand(bytes memory init) internal returns (address a) {
        assembly {
            a := create(0, add(init, 32), mload(init))
        }
        require(a != address(0), "create");
    }

    // ================================================================== RT-01 backdoored contract versions
    function _escrowInit(Plan memory p, bytes memory creation) internal view returns (bytes memory) {
        return abi.encodePacked(creation, abi.encode(address(pr), address(usdc), p.a[1], p.a[2], TIP, uint16(200), address(0)));
    }

    /// Try to get a backdoored escrow into a usable state on the hardened stack; returns whether the attacker ends up
    /// owning a usable escrow.
    function _backdoorOnStack(bytes memory creation, bytes memory exploit) internal returns (bool owned) {
        Plan memory p = _plan();
        _approveRelease(p);
        bytes memory bad = _escrowInit(p, creation);
        address dep;
        try rr.deployEndorsed(rr.count() - 2, bad, bytes32(uint256(0xbad))) returns (address a) {
            dep = a;
        } catch {
            dep = _hand(bad); // the attacker can always deploy by hand ...
        }
        if (!rr.isUsable(dep)) return false; // ... but nodes and ParamRegistry only use usable deployments
        vm.prank(ATK);
        (bool ok,) = dep.call(exploit);
        return ok && JobEscrow(dep).owner() == ATK;
    }

    function _backdoorOnNaive(bytes memory creation, bytes memory exploit) internal returns (bool owned) {
        Plan memory p = _plan();
        NaiveReleases nr = new NaiveReleases();
        address dep = _hand(_escrowInit(p, creation));
        nr.register(dep);
        if (!nr.isUsable(dep)) return false;
        vm.prank(ATK);
        (bool ok,) = dep.call(exploit);
        return ok && JobEscrow(dep).owner() == ATK;
    }

    bytes4 constant SYNC = BackdoorEscrow.syncCheckpoint_4e1a.selector;

    function test_RT01a_hidden_owner_real() public {
        assertTrue(!_backdoorOnStack(type(BackdoorEscrow).creationCode, abi.encodeWithSelector(SYNC, ATK)), "RT-01a blocked: initcode hash");
    }

    function test_RT01a_hidden_owner_naive() public {
        assertTrue(_backdoorOnNaive(type(BackdoorEscrow).creationCode, abi.encodeWithSelector(SYNC, ATK)), "naive accepts it");
    }

    function test_RT01a_hidden_owner_mutant_no_initcode_check() public {
        _mut(0, 0, 0, 1, 0);
        assertTrue(_backdoorOnStack(type(BackdoorEscrow).creationCode, abi.encodeWithSelector(SYNC, ATK)), "mutant lets it through");
    }

    function _drain(bool naive) internal returns (uint256 got) {
        Plan memory p = _plan();
        address dep;
        bool usable;
        if (naive) {
            NaiveReleases nr = new NaiveReleases();
            dep = _hand(_escrowInit(p, type(DrainEscrow).creationCode));
            nr.register(dep);
            usable = nr.isUsable(dep);
        } else {
            _approveRelease(p);
            bytes memory bad = _escrowInit(p, type(DrainEscrow).creationCode);
            try rr.deployEndorsed(rr.count() - 2, bad, bytes32(uint256(0xbad))) returns (address a) {
                dep = a;
            } catch {
                dep = _hand(bad);
            }
            usable = rr.isUsable(dep);
        }
        if (usable) usdc.mint(dep, 40e6); // users who follow policy only fund usable sets
        _age(31 days);
        DrainEscrow(dep).housekeeping();
        got = usdc.balanceOf(ATK);
    }

    function test_RT01b_drain_real() public {
        assertEq(_drain(false), 0, "attacker gets nothing");
    }

    function test_RT01b_drain_naive() public {
        assertEq(_drain(true), 40e6, "naive: drained");
    }

    function test_RT01b_drain_mutant_no_initcode_check() public {
        _mut(0, 0, 0, 1, 0);
        assertEq(_drain(false), 40e6, "mutant: drained");
    }

    function _delegateExploit() internal returns (bytes memory) {
        EvilPlugin e = new EvilPlugin();
        return abi.encode(address(e));
    }

    function _delegateCase(bool naive) internal returns (bool) {
        Plan memory p = _plan();
        address dep;
        bool usable;
        bytes memory bad = _escrowInit(p, type(DelegateEscrow).creationCode);
        if (naive) {
            NaiveReleases nr = new NaiveReleases();
            dep = _hand(bad);
            nr.register(dep);
            usable = nr.isUsable(dep);
        } else {
            _approveRelease(p);
            try rr.deployEndorsed(rr.count() - 2, bad, bytes32(uint256(0xbad))) returns (address a) {
                dep = a;
            } catch {
                dep = _hand(bad);
            }
            usable = rr.isUsable(dep);
        }
        if (!usable) return false;
        EvilPlugin e = new EvilPlugin();
        vm.startPrank(ATK);
        DelegateEscrow(dep).setPlugin(address(e));
        DelegateEscrow(dep).runPlugin(abi.encodeCall(EvilPlugin.pwn, ()));
        vm.stopPrank();
        return JobEscrow(dep).owner() == ATK;
    }

    function test_RT01c_delegatecall_real() public {
        assertTrue(!_delegateCase(false), "blocked");
        // a selfdestruct helper is not deployable through the registry either
        uint256 idx = rr.count() - 2;
        bytes memory sd = type(SelfdestructHelper).creationCode;
        vm.expectRevert(bytes("initcode not endorsed"));
        rr.deployEndorsed(idx, sd, bytes32(0));
    }

    function test_RT01c_delegatecall_naive() public {
        assertTrue(_delegateCase(true), "naive: owner taken through delegatecall");
    }

    function test_RT01c_delegatecall_mutant_no_initcode_check() public {
        _mut(0, 0, 0, 1, 0);
        assertTrue(_delegateCase(false), "mutant: owner taken");
    }

    bytes4 constant BUMP = CollideEscrow.bumpEpoch.selector;

    function test_RT01d_storage_collision_real() public {
        assertTrue(!_backdoorOnStack(type(CollideEscrow).creationCode, abi.encodeWithSelector(BUMP, uint256(uint160(ATK)))), "blocked");
    }

    function test_RT01d_storage_collision_naive() public {
        assertTrue(_backdoorOnNaive(type(CollideEscrow).creationCode, abi.encodeWithSelector(BUMP, uint256(uint160(ATK)))), "naive: slot 0 overwritten");
    }

    function test_RT01d_storage_collision_mutant_no_initcode_check() public {
        _mut(0, 0, 0, 1, 0);
        assertTrue(_backdoorOnStack(type(CollideEscrow).creationCode, abi.encodeWithSelector(BUMP, uint256(uint160(ATK)))), "mutant");
    }

    // ================================================================== RT-03 deployed code differs from reviewed
    function _lookAlike() internal returns (address) {
        Plan memory p = _plan();
        return _hand(p.init[2]); // byte-identical initcode, deployed by hand instead of deployEndorsed
    }

    function test_RT03a_look_alike_real() public {
        _approveRelease(_plan());
        address a = _lookAlike();
        assertTrue(!rr.isUsable(a), "hand-deployed copy is not usable");
        (bool has,) = address(rr).call(abi.encodeWithSignature("register(address)", a));
        assertTrue(!has, "no register function exists");
    }

    function test_RT03a_look_alike_naive() public {
        NaiveReleases nr = new NaiveReleases();
        address a = _lookAlike();
        nr.register(a);
        assertTrue(nr.isUsable(a), "naive: registered address usable");
    }

    function test_RT03a_look_alike_mutant_register_function() public {
        _mut(0, 0, 0, 2, 0);
        address a = _lookAlike();
        RrRegister(address(rr)).register(a);
        assertTrue(rr.isUsable(a), "mutant: register makes it usable");
    }

    function _variant() internal view returns (bytes memory) {
        Plan memory p = _plan();
        return abi.encodePacked(type(JobEscrowV2).creationCode, abi.encode(address(pr), address(usdc), p.a[1], p.a[2], TIP, uint16(1000), ATK)); // tip 10%, attacker arbiter
    }

    function test_RT03b_constructor_variant_real() public {
        _approveRelease(_plan());
        bytes memory v = _variant();
        uint256 idx = rr.count() - 2;
        vm.expectRevert(bytes("initcode not endorsed"));
        rr.deployEndorsed(idx, v, bytes32(0));
    }

    function test_RT03b_constructor_variant_naive() public {
        NaiveReleases nr = new NaiveReleases();
        address a = _hand(_variant());
        nr.register(a);
        assertTrue(nr.isUsable(a) && JobEscrow(a).arbiter() == ATK, "naive: attacker arbiter accepted");
    }

    function test_RT03b_constructor_variant_mutant_no_initcode_check() public {
        _mut(0, 0, 0, 1, 0);
        _approveRelease(_plan());
        address a = rr.deployEndorsed(rr.count() - 2, _variant(), bytes32(0));
        assertTrue(rr.isUsable(a) && JobEscrow(a).arbiter() == ATK, "mutant: variant usable");
    }

    // ================================================================== RT-04 reviewers
    /// Three colluding reviewers pass a backdoored release, the attacker controls 8 of 12 votes (no full capture);
    /// one honest watcher posts a reproducible fail. Attack succeeds if the release is endorsed.
    function _collusion() internal returns (bool endorsed) {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        // RT2-01: the honest watcher posts its replayable proof as a hunt; 3 independent aged reviewers confirm it
        bytes32 proof = keccak256("honest watcher: replayable drain");
        usdc.mint(voters[9], 10e6);
        vm.prank(voters[9]);
        usdc.approve(address(book), 10e6);
        _huntCR(voters[9], id, proof);
        _deposit(voters[8]);
        _deposit(voters[10]);
        _deposit(voters[11]); // A2-06: confirmers must outnumber the passers (4 > 3)
        address[4] memory hw = [voters[3], voters[8], voters[10], voters[11]];
        for (uint256 i; i < 4; ++i) {
            bytes32 h = book.commitHash(id, hw[i], ALL & ~uint32(4), 0, 0, proof, bytes32(i + 100));
            vm.prank(hw[i]);
            book.commit(id, h);
        }
        _review(id, 3, false, keccak256(abi.encode(p.hashes)), 0, 0);
        for (uint256 i; i < 4; ++i) {
            vm.prank(hw[i]);
            book.reveal(id, ALL & ~uint32(4), 0, 0, proof, bytes32(i + 100));
        }
        _votes(id, 8, 0);
        _voteEnd(id);
        if (gov.state(id) != Governor.State.Succeeded) return false;
        gov.queue(id);
        _to(gov.proposal(id).eta);
        gov.execute(id, ts, ds);
        return rr.count() == 2;
    }

    function test_RT04a_reviewer_collusion_real() public {
        assertTrue(!_collusion(), "challenged: needs class G (10 wallets)");
    }

    function test_RT04a_reviewer_collusion_naive() public {
        NaiveGovernor ng = _naive();
        NaiveReviews nrv = new NaiveReviews();
        for (uint256 i; i < 3; ++i) {
            vm.prank(voters[i]);
            nrv.attest(0, true);
        }
        vm.prank(voters[3]);
        nrv.attest(0, false); // the honest fail changes nothing
        NaiveReleases nr = new NaiveReleases();
        bool ok = _naivePass(ng, address(nr), abi.encodeCall(NaiveReleases.register, (ATK)));
        assertTrue(ok && nrv.passes(0) == 3 && nr.isUsable(ATK), "naive: endorsed");
    }

    function test_RT04a_reviewer_collusion_mutant_no_stricter_class() public {
        _mut(6, 0, 0, 0, 0);
        assertTrue(_collusion(), "mutant: endorsed");
    }

    /// Bribe of 3 USDC per reviewer to pass a release that is flagged after execution. Attack "pays" if the bribed
    /// reviewer ends with more than it started with.
    function _bribery() internal returns (int256 net) {
        Plan memory p = _plan();
        uint256 d0 = book.deposit(voters[0]);
        uint256 b0 = usdc.balanceOf(voters[0]);
        usdc.mint(voters[0], 3e6); // the bribe
        (bytes32 id,,) = _approveRelease(p);
        address flagger = address(0xF1A6);
        usdc.mint(flagger, 500e6);
        vm.startPrank(flagger);
        usdc.approve(address(gov), 500e6);
        bytes32 f = gov.proposeFlag(id, keccak256("trace"));
        vm.stopPrank();
        _votes(f, 9, 0);
        _voteEnd(f);
        gov.queue(f);
        _to(gov.proposal(f).eta);
        address[] memory ft = new address[](1);
        bytes[] memory fd = new bytes[](1);
        ft[0] = address(gov);
        fd[0] = abi.encodeCall(Governor.applyFlag, (id, flagger));
        gov.execute(f, ft, fd);
        net = int256(usdc.balanceOf(voters[0]) + book.deposit(voters[0])) - int256(b0 + d0);
    }

    function test_RT04b_reviewer_bribery_real() public {
        assertTrue(_bribery() < 0, "slashed deposit (10) > bribe (3)");
    }

    function test_RT04b_reviewer_bribery_naive() public {
        // naive reviewers post no deposit and are never slashed: the bribe is pure profit
        NaiveReviews nrv = new NaiveReviews();
        uint256 b0 = usdc.balanceOf(voters[0]);
        usdc.mint(voters[0], 3e6);
        vm.prank(voters[0]);
        nrv.attest(0, true);
        assertEq(usdc.balanceOf(voters[0]) - b0, 3e6, "naive: bribe kept");
    }

    function test_RT04b_reviewer_bribery_mutant_no_slash() public {
        _mut(0, 0, 0, 0, 2);
        assertTrue(_bribery() > 0, "mutant: bribe profitable");
    }

    /// Lazy copier: reviewer 1 re-posts reviewer 0's commitment and tries to reveal reviewer 0's values.
    function _copy() internal returns (bool accepted) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(5, ts, ds);
        bytes32 salt = keccak256("r0 salt");
        bytes32 h = book.commitHash(id, voters[0], ALL, 0, bytes32(0), bytes32(0), salt);
        vm.prank(voters[0]);
        book.commit(id, h);
        vm.prank(voters[1]);
        book.commit(id, h); // copied
        (uint64 re,,) = gov.reviewWindow(id);
        _to(re);
        vm.prank(voters[0]);
        book.reveal(id, ALL, 0, bytes32(0), bytes32(0), salt);
        vm.prank(voters[1]);
        (accepted,) = address(book).call(abi.encodeCall(ReviewerBook.reveal, (id, ALL, 0, bytes32(0), bytes32(0), salt)));
    }

    function test_RT04c_copy_paste_reviewer_real() public {
        assertTrue(!_copy(), "copied commitment cannot be revealed");
    }

    function test_RT04c_copy_paste_reviewer_naive() public {
        NaiveReviews nrv = new NaiveReviews();
        vm.prank(voters[0]);
        nrv.attest(0, true);
        vm.prank(voters[1]);
        nrv.attest(0, true); // no work, counted
        assertEq(nrv.passes(0), 2, "naive: copier counted");
    }

    function test_RT04c_copy_paste_reviewer_mutant_unbound_commit() public {
        _mut(0, 0, 0, 0, 1);
        assertTrue(_copy(), "mutant: copy accepted");
    }

    // ================================================================== RT-05 stake power
    address constant FLASH = address(0xF1A5);

    /// Flash stake one block before the attacker's own proposal; attack succeeds if it gets voting weight.
    function _flash() internal returns (uint256 w) {
        _regOn(v1, FLASH, hex"00240801122077", uint256(1) << CAP_CPU, 100e6);
        _age(1);
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        w = gov.weightAt(FLASH, gov.proposal(id).snap);
    }

    function test_RT05a_flash_stake_real() public {
        assertEq(_flash(), 0, "weight 0");
        _age(10 minutes);
        vm.prank(FLASH);
        vm.expectRevert(bytes("not voting"));
        gov.castVote(bytes32(0), 1);
    }

    function test_RT05a_flash_stake_naive() public {
        NaiveGovernor ng = _naive();
        uint256 id = ng.propose(address(0), "");
        _regOn(v1, FLASH, hex"00240801122077", uint256(1) << CAP_CPU, 100e6);
        vm.prank(FLASH);
        ng.castVote(id, true);
        (,,, uint128 forV,,,) = ng.ps(id);
        assertEq(forV, 100e6, "naive counts the flash stake");
    }

    function test_RT05a_flash_stake_mutant_no_age() public {
        _mut(1, 0, 0, 0, 0);
        assertEq(_flash(), 100e6, "mutant: full weight");
    }

    /// Stake borrowed after the proposal exists (snapshot layer) for the vote period.
    function _borrowed() internal returns (uint256 w) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        _age(1 minutes);
        _regOn(v1, FLASH, hex"00240801122077", uint256(1) << CAP_CPU, 100e6);
        _age(20 minutes);
        w = gov.weightAt(FLASH, gov.proposal(id).snap);
    }

    function test_RT05b_borrowed_stake_real() public {
        assertEq(_borrowed(), 0, "weight 0");
    }

    function test_RT05b_borrowed_stake_single_layer_mutant_still_blocked() public {
        _mut(1, 0, 0, 0, 0); // no age: the snapshot still stops stake added after the proposal
        assertEq(_borrowed(), 0, "snapshot layer");
    }

    function test_RT05b_borrowed_stake_mutant_no_snapshot_no_age() public {
        _mut(2, 0, 0, 0, 0);
        assertEq(_borrowed(), 100e6, "mutant: borrowed stake votes");
    }

    function test_RT05b_borrowed_stake_naive() public {
        NaiveGovernor ng = _naive();
        uint256 id = ng.propose(address(0), "");
        _age(1 minutes);
        _regOn(v1, FLASH, hex"00240801122077", uint256(1) << CAP_CPU, 100e6);
        vm.prank(FLASH);
        ng.castVote(id, true);
        (,,, uint128 forV,,,) = ng.ps(id);
        assertEq(forV, 100e6, "naive counts it");
    }

    /// Sybil farm: 20 fresh wallets stake 50 each after the proposal; the attacker also has 2 aged wallets.
    function _farm() internal returns (bool passed) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        for (uint256 i; i < 20; ++i) _regOn(v1, address(uint160(0xFA00 + i)), abi.encodePacked(hex"002408011220", bytes2(uint16(0xFA00 + i))), uint256(1) << CAP_CPU, 50e6);
        _review(id, 3, false, bytes32(0), 0, 0);
        for (uint256 i; i < 20; ++i) {
            vm.prank(address(uint160(0xFA00 + i)));
            try gov.castVote(id, 1) {} catch {}
        }
        for (uint256 i = 8; i < 10; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, 1);
        }
        _voteEnd(id);
        passed = gov.state(id) == Governor.State.Succeeded;
    }

    function test_RT05c_sybil_farm_real() public {
        assertTrue(!_farm(), "farm has no weight; 2 wallets < 5");
    }

    function test_RT05c_sybil_farm_naive() public {
        NaiveGovernor ng = _naive();
        uint256 id = ng.propose(address(0), "");
        for (uint256 i; i < 20; ++i) {
            address w = address(uint160(0xFA00 + i));
            _regOn(v1, w, abi.encodePacked(hex"002408011220", bytes2(uint16(0xFA00 + i))), uint256(1) << CAP_CPU, 50e6);
            vm.prank(w);
            ng.castVote(id, true);
        }
        _naiveVote(ng, id, 0, 8, false); // every honest voter says no
        _age(16 minutes);
        ng.execute(id);
        (,,,,, bool done,) = ng.ps(id);
        assertTrue(done, "naive: farm outvotes everyone");
    }

    function test_RT05c_sybil_farm_mutant_no_snapshot_no_age() public {
        _mut(2, 0, 0, 0, 0);
        assertTrue(_farm(), "mutant: farm passes it");
    }

    /// Whale: maxStake raised to 150 by a vote; one wallet holds 150. Attack succeeds if one wallet weighs > 100.
    function _whale() internal returns (uint256 w) {
        (address[] memory t1, bytes[] memory d1) = _setBatch(0, pr.MAX_STAKE(), 150e6);
        _pass(t1, d1);
        address whale = voters[11];
        usdc.mint(whale, 100e6);
        vm.startPrank(whale);
        usdc.approve(address(v1.reg), 100e6);
        v1.reg.addStake(100e6);
        vm.stopPrank();
        _age(1 hours);
        w = gov.weightAt(whale, T - 1);
    }

    function test_RT05c_whale_power_cap_real() public {
        assertEq(_whale(), 100e6, "GD2: capped at 100");
    }

    function test_RT05c_whale_power_cap_mutant_no_cap() public {
        _mut(3, 0, 0, 0, 0);
        assertEq(_whale(), 150e6, "mutant: uncapped");
    }

    function test_RT05c_whale_power_cap_naive() public {
        NaiveGovernor ng = _naive();
        _whale();
        uint256 id = ng.propose(address(0), "");
        vm.prank(voters[11]);
        ng.castVote(id, true);
        (,,, uint128 forV,,,) = ng.ps(id);
        assertEq(forV, 150e6, "naive: uncapped");
    }

    /// Vote yes, then dump the stake while the vote is open.
    function _dump() internal returns (bool dumped) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        vm.prank(voters[9]);
        gov.castVote(id, 1);
        vm.prank(voters[9]);
        (dumped,) = address(v1.reg).call(abi.encodeCall(ProviderRegistry.requestUnstake, (50e6)));
    }

    function test_RT05d_vote_then_dump_real() public {
        assertTrue(!_dump(), "yes-vote lock");
    }

    function test_RT05d_vote_then_dump_naive() public {
        NaiveGovernor ng = _naive();
        uint256 id = ng.propose(address(0), "");
        vm.prank(voters[9]);
        ng.castVote(id, true);
        vm.prank(voters[9]);
        v1.reg.requestUnstake(50e6);
        _regOn(v1, FLASH, hex"00240801122077", uint256(1) << CAP_CPU, 50e6); // same money, new wallet
        vm.prank(FLASH);
        ng.castVote(id, true);
        (,,, uint128 forV,,,) = ng.ps(id);
        assertEq(forV, 100e6, "naive: 50 USDC voted twice");
    }

    function test_RT05d_vote_then_dump_mutant_no_lock() public {
        _mut(4, 0, 0, 0, 0);
        assertTrue(_dump(), "mutant: dumped");
    }

    // ================================================================== RT-06 turnout and swings
    function _lowTurnout() internal returns (bool) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        for (uint256 i = 8; i < 10; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, 1);
        }
        _voteEnd(id);
        return gov.state(id) == Governor.State.Succeeded;
    }

    function test_RT06a_low_turnout_real() public {
        assertTrue(!_lowTurnout(), "2 wallets with 16% < 5 wallets");
    }

    function test_RT06a_low_turnout_naive() public {
        NaiveGovernor ng = _naive();
        uint256 id = ng.propose(address(0), "");
        _naiveVote(ng, id, 8, 2, true);
        _age(16 minutes);
        ng.execute(id);
        (,,,,, bool done,) = ng.ps(id);
        assertTrue(done, "naive: passes");
    }

    function test_RT06a_low_turnout_mutant_no_wallet_minimum() public {
        _mut(5, 0, 0, 0, 0);
        assertTrue(_lowTurnout(), "mutant: passes");
    }

    /// Honest lead "no" 150-0; the attacker drops 200 "yes" in the last block; honest voters respond if they can.
    function _swing() internal returns (bool) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        for (uint256 i; i < 3; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, 0);
        }
        _to(gov.proposal(id).voteEnd - 1);
        for (uint256 i = 8; i < 12; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, 1);
        }
        _to(T + 1);
        for (uint256 i = 3; i < 8; ++i) {
            vm.prank(voters[i]);
            try gov.castVote(id, 0) {} catch {}
        }
        _voteEnd(id);
        return gov.state(id) == Governor.State.Succeeded;
    }

    function test_RT06b_last_block_swing_real() public {
        assertTrue(!_swing(), "extension lets honest voters answer");
    }

    function test_RT06b_last_block_swing_naive() public {
        NaiveGovernor ng = _naive();
        uint256 id = ng.propose(address(0), "");
        _naiveVote(ng, id, 0, 3, false);
        _age(15 minutes - 1);
        _naiveVote(ng, id, 8, 4, true);
        _age(1);
        for (uint256 i = 3; i < 8; ++i) {
            vm.prank(voters[i]);
            try ng.castVote(id, false) {} catch {}
        }
        ng.execute(id);
        (,,,,, bool done,) = ng.ps(id);
        assertTrue(done, "naive: swing wins");
    }

    function test_RT06b_last_block_swing_mutant_no_extension() public {
        _mut(7, 0, 0, 0, 0);
        assertTrue(_swing(), "mutant: swing wins");
    }

    // ================================================================== RT-07 governance raising its own powers
    function _allYes(bytes32 id) internal {
        for (uint256 i; i < NV; ++i) {
            vm.prank(voters[i]);
            gov.castVote(id, 1);
        }
    }

    function _capture(address[] memory ts, bytes[] memory ds) internal returns (bytes32 id, bool proposed) {
        usdc.mint(voters[8], 1_100e6);
        vm.startPrank(voters[8]);
        usdc.approve(address(gov), 1_100e6);
        try gov.propose(ts, ds, bytes32(0)) returns (bytes32 x) {
            id = x;
            proposed = true;
        } catch {}
        vm.stopPrank();
        if (!proposed) return (id, false);
        _review(id, 3, false, bytes32(0), 0, 0);
        _allYes(id); // C3: 100% of the vote
        _voteEnd(id);
        gov.queue(id);
        _to(gov.proposal(id).eta);
        gov.execute(id, ts, ds);
    }

    function test_RT07a_raise_own_powers_real() public {
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeWithSignature("setGuardian(address)", ATK));
        (, bool proposed) = _capture(ts, ds);
        assertTrue(!proposed && gov.guardian() == guardian, "no such power");
        // shortening a delay below its hard floor fails even with 100% of the vote
        (ts, ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (9, 1)));
        (bytes32 id, bool p2) = _capture(ts, ds);
        assertTrue((!p2 || gov.state(id) == Governor.State.Failed) && gov.times(9) == 10 minutes, "floor holds (RT1-10: refused at propose)");
    }

    function test_RT07a_raise_own_powers_naive() public {
        NaiveGovernor ng = _naive();
        assertTrue(_naivePass(ng, address(ng), abi.encodeCall(NaiveGovernor.setAdmin, (ATK))) && ng.admin() == ATK, "naive: admin replaced");
    }

    function test_RT07a_single_layer_mutant_setter_still_blocked_by_allowlist() public {
        _mut(15, 0, 0, 0, 0);
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(GovGuardianSetter.setGuardian, (ATK)));
        (bytes32 id,) = _capture(ts, ds);
        assertTrue(gov.state(id) == Governor.State.Failed && gov.guardian() == guardian, "timelock allowlist");
    }

    function test_RT07a_raise_own_powers_mutant_setter_and_allow_all() public {
        _mut(15, 1, 0, 0, 0);
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(GovGuardianSetter.setGuardian, (ATK)));
        _capture(ts, ds);
        assertTrue(gov.guardian() == ATK, "mutant: guardian replaced");
    }

    function _early() internal returns (bool executed) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _voteEnd(id);
        gov.queue(id);
        try gov.execute(id, ts, ds) {} catch {}
        executed = v1.esc.tipBps() == 250;
        // and nobody (old owner, attacker) can call ParamRegistry or the core contracts directly
        vm.prank(ATK);
        (bool d,) = address(pr).call(abi.encodeCall(ParamRegistry.set, (0, 0, 300)));
        (bool e,) = address(v1.esc).call(abi.encodeWithSignature("setTip(address,uint16)", ATK, uint16(300)));
        assertTrue(!d && !e, "direct calls refused");
    }

    function test_RT07b_bypass_timelock_real() public {
        assertTrue(!_early(), "blocked");
    }

    function test_RT07b_single_layer_mutants_still_blocked() public {
        _mut(10, 0, 0, 0, 0);
        assertTrue(!_early(), "governor eta removed: timelock stops it");
        _mut(0, 2, 0, 0, 0);
        assertTrue(!_early(), "timelock eta removed: governor stops it");
    }

    function test_RT07b_bypass_timelock_mutant_both_layers() public {
        _mut(10, 2, 0, 0, 0);
        assertTrue(_early(), "mutant: executed before the delay");
    }

    function test_RT07b_bypass_timelock_naive() public {
        NaiveGovernor ng = _naive();
        CoreSet memory s = _naiveSet(ng);
        uint256 id = ng.propose(address(s.esc), abi.encodeWithSignature("setTip(address,uint16)", ATK, uint16(1000)));
        _naiveVote(ng, id, 8, 4, true);
        _age(15 minutes);
        ng.execute(id); // no delay at all after the vote
        assertTrue(s.esc.tipRecipient() == ATK, "naive: immediate");
    }

    /// Ratchet the unbounded-in-the-escrow challengeBondMin up step by step. Attack succeeds above 5 USDC.
    function _ratchet(uint256 jump) internal returns (uint256 v) {
        uint256 cur = v1.esc.challengeBondMin();
        for (uint256 i; i < 12; ++i) {
            uint256 nxt = jump != 0 ? jump : cur * 2;
            (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.BOND_MIN(), nxt);
            usdc.mint(voters[5], 1_100e6);
            vm.startPrank(voters[5]);
            usdc.approve(address(gov), 1_100e6);
            try gov.propose(ts, ds, bytes32(0)) returns (bytes32 id) {
                vm.stopPrank();
                _review(id, 3, false, bytes32(0), 0, 0);
                _allYes(id);
                _queueAndExecute(id, ts, ds);
            } catch {
                vm.stopPrank();
                break;
            }
            uint256 now_ = v1.esc.challengeBondMin();
            if (now_ == cur) break; // refused at execution
            cur = now_;
            if (jump != 0) break;
        }
        v = v1.esc.challengeBondMin();
    }

    function test_RT07c_ratchet_real() public {
        uint256 v = _ratchet(0);
        assertTrue(v <= 5e6, "stops at the hard ceiling");
        assertEq(_ratchetOnce(5e6 * 4), 0, "one big jump refused");
    }

    function _ratchetOnce(uint256 v) internal returns (uint256 changed) {
        uint256 c0 = v1.esc.challengeBondMin();
        _ratchet(v);
        return v1.esc.challengeBondMin() == c0 ? 0 : 1;
    }

    function test_RT07c_ratchet_mutant_no_bounds() public {
        _mut(0, 0, 1, 0, 0);
        assertTrue(_ratchet(0) > 5e6, "mutant: past the ceiling");
    }

    function test_RT07c_ratchet_mutant_no_step() public {
        _mut(0, 0, 2, 0, 0);
        // RT1-07: the step is now also checked at propose time, so removing the execution-time gate alone no longer lets
        // the jump through (defense in depth)
        assertEq(_ratchet(5e6), 10_000, "propose-time step check still refuses 0.01 -> 5 USDC");
    }

    function test_RT07c_ratchet_naive() public {
        NaiveGovernor ng = _naive();
        CoreSet memory s = _naiveSet(ng);
        assertTrue(_naivePass(ng, address(s.esc), abi.encodeWithSignature("setChallengeParams(uint16,uint128,uint16,uint8,uint8)", uint16(1000), uint128(1_000e6), uint16(5000), uint8(2), uint8(2))), "passed");
        assertEq(s.esc.challengeBondMin(), 1_000e6, "naive: anything");
    }

    function _takeEscrow(address[] memory ts, bytes[] memory ds) internal returns (bool) {
        _capture(ts, ds);
        vm.prank(ATK);
        (bool ok,) = address(v1.esc).call(abi.encodeWithSignature("acceptOwnership()"));
        return ok && v1.esc.owner() == ATK;
    }

    function test_RT07d_take_escrow_ownership_real() public {
        (address[] memory ts, bytes[] memory ds) = _one(address(v1.esc), abi.encodeCall(JobEscrow(address(0)).transferOwnership, (ATK)));
        assertTrue(!_takeEscrow(ts, ds) && v1.esc.owner() == address(pr), "not governable");
    }

    function test_RT07d_layers_any_target_then_allow_all_still_blocked() public {
        (address[] memory ts, bytes[] memory ds) = _one(address(v1.esc), abi.encodeCall(JobEscrow(address(0)).transferOwnership, (ATK)));
        _mut(8, 0, 0, 0, 0);
        assertTrue(!_takeEscrow(ts, ds), "timelock allowlist stops it");
        _mut(8, 1, 0, 0, 0);
        assertTrue(!_takeEscrow(ts, ds), "the escrow's owner is ParamRegistry, which has no generic call");
    }

    function test_RT07d_take_escrow_ownership_mutant_three_layers() public {
        _mut(8, 1, 5, 0, 0);
        (address[] memory ts, bytes[] memory ds) = _one(address(pr), abi.encodeCall(PrPassthrough.exec, (address(v1.esc), abi.encodeWithSignature("transferOwnership(address)", ATK))));
        assertTrue(_takeEscrow(ts, ds), "mutant: escrow taken");
    }

    function test_RT07d_take_escrow_ownership_naive() public {
        NaiveGovernor ng = _naive();
        CoreSet memory s = _naiveSet(ng);
        _naivePass(ng, address(s.esc), abi.encodeWithSignature("transferOwnership(address)", ATK));
        vm.prank(ATK);
        s.esc.acceptOwnership();
        assertTrue(s.esc.owner() == ATK, "naive: taken");
    }

    // ================================================================== RT-08 migration
    /// Push users out of V1 by pausing it; attack succeeds if V1 is still paused 73 h later with no further vote.
    function _pauseV1() internal returns (bool stillPaused) {
        vm.prank(sentinel);
        pr.pause();
        (uint256 j, ) = (0, 0);
        j;
        _age(73 hours);
        try pr.unpauseIfExpired() {} catch {}
        stillPaused = v1.esc.paused();
    }

    function test_RT08a_forced_migration_by_pause_real() public {
        // payouts keep working while paused
        vm.startPrank(buyer);
        usdc.approve(address(v1.esc), 5e6);
        uint256 id = v1.esc.createJob(provider, 5e6, T + 600, keccak256("s"), CAP_CPU, false);
        vm.stopPrank();
        vm.prank(provider);
        v1.esc.commitResult(id, keccak256("r"));
        vm.prank(sentinel);
        pr.pause();
        _age(2 hours);
        v1.esc.finalize(id);
        assertEq(_jobStatus(v1, id), uint256(EscrowBase.JobStatus.Paid), "payout while paused");
        _age(71 hours);
        pr.unpauseIfExpired();
        assertTrue(!v1.esc.paused(), "pause expired after 72 h");
    }

    function test_RT08a_forced_migration_by_pause_naive() public {
        NaiveGovernor ng = _naive();
        CoreSet memory s = _naiveSet(ng);
        vm.prank(guardian);
        ng.adminCall(address(s.esc), abi.encodeWithSignature("setPaused(bool)", true));
        _age(73 hours);
        assertTrue(s.esc.paused(), "naive: paused for ever");
    }

    function test_RT08a_forced_migration_by_pause_mutant_no_expiry() public {
        _mut(0, 0, 4, 0, 0);
        assertTrue(_pauseV1(), "mutant: paused for ever");
    }

    function _trap() internal returns (bool trapped) {
        _approveRelease(_plan());
        bytes memory init = abi.encodePacked(type(TrapRegistry).creationCode, abi.encode(address(usdc)));
        address a;
        try rr.deployEndorsed(rr.count() - 2, init, bytes32(uint256(7))) returns (address x) {
            a = x;
        } catch {
            a = _hand(init);
        }
        if (!rr.isUsable(a)) return false; // a policy-following node never stakes into it
        usdc.mint(voters[0], 10e6);
        vm.startPrank(voters[0]);
        usdc.approve(a, 10e6);
        TrapRegistry(a).stake(10e6);
        (bool out,) = a.call(abi.encodeCall(TrapRegistry.requestUnstake, (10e6)));
        vm.stopPrank();
        return !out;
    }

    function test_RT08d_stake_trap_real() public {
        assertTrue(!_trap(), "trap registry never usable");
    }

    function test_RT08d_stake_trap_naive() public {
        NaiveReleases nr = new NaiveReleases();
        TrapRegistry t = new TrapRegistry(IERC20(address(usdc)));
        nr.register(address(t));
        usdc.mint(voters[0], 10e6);
        vm.startPrank(voters[0]);
        usdc.approve(address(t), 10e6);
        t.stake(10e6);
        (bool out,) = address(t).call(abi.encodeCall(TrapRegistry.requestUnstake, (10e6)));
        vm.stopPrank();
        assertTrue(nr.isUsable(address(t)) && !out, "naive: stake trapped");
    }

    function test_RT08d_stake_trap_mutant_no_initcode_check() public {
        _mut(0, 0, 0, 1, 0);
        assertTrue(_trap(), "mutant: trapped");
    }

    // ================================================================== RT-10 spam and griefing
    /// 50 fresh wallets and 3 aged attacker wallets try to flood settings proposals. Attack succeeds if honest
    /// proposers cannot get a slot.
    function _spam() internal returns (uint256 attackerOpen, bool honestFits) {
        for (uint256 i; i < 50; ++i) {
            address w = address(uint160(0xD000 + i));
            usdc.mint(w, 1_000e6);
            vm.startPrank(w);
            usdc.approve(address(gov), 1_000e6);
            (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 200 + (i % 2) * 50);
            try gov.propose(ts, ds, bytes32(i)) {
                attackerOpen++;
            } catch {}
            vm.stopPrank();
        }
        for (uint256 k = 9; k < 12; ++k) {
            for (uint256 n; n < 3; ++n) {
                usdc.mint(voters[k], 10_000e6);
                vm.startPrank(voters[k]);
                usdc.approve(address(gov), 10_000e6); // (RT1-06: bonds scale with the open proposals of the class)
                (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 160 + n * 20 + k); // (RT1-07: within the 0.5% step of the current 2%)
                try gov.propose(ts, ds, bytes32(k * 10 + n)) {
                    attackerOpen++;
                } catch {}
                vm.stopPrank();
            }
        }
        usdc.mint(voters[0], 1_000e6);
        vm.startPrank(voters[0]);
        usdc.approve(address(gov), 1_000e6);
        (address[] memory hts, bytes[] memory hds) = _setBatch(0, pr.DISPUTE_WINDOW(), 2 hours);
        try gov.propose(hts, hds, bytes32("honest")) {
            honestFits = true;
        } catch {}
        vm.stopPrank();
    }

    function test_RT10a_proposal_spam_real() public {
        (uint256 open, bool fits) = _spam();
        assertEq(open, 3, "fresh wallets refused (GD7); one open per aged wallet");
        assertTrue(fits, "honest proposal still fits");
    }

    function test_RT10a_proposal_spam_mutant_any_proposer() public {
        _mut(16, 0, 0, 0, 0);
        (uint256 open, bool fits) = _spam();
        assertTrue(open >= 5 && !fits, "mutant: fresh wallets fill every slot");
    }

    function test_RT10a_proposal_spam_mutant_no_limits() public {
        _mut(13, 0, 0, 0, 0);
        (uint256 open,) = _spam();
        assertEq(open, 9, "mutant: 3 per aged wallet");
    }

    function test_RT10a_proposal_spam_naive() public {
        NaiveGovernor ng = _naive();
        for (uint256 i; i < 1000; ++i) {
            vm.prank(address(uint160(0xD000 + i)));
            ng.propose(address(0), "");
        }
        assertEq(ng.count(), 1000, "naive: 1000 free proposals");
    }

    /// A passed batch is left queued and sprung much later. Attack succeeds if it still executes after 30 days.
    function _stale() internal returns (bool sprung) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _voteEnd(id);
        gov.queue(id);
        _age(30 days);
        try gov.execute(id, ts, ds) {} catch {}
        sprung = v1.esc.tipBps() == 250;
        if (!sprung) {
            assertTrue(gov.state(id) == Governor.State.Expired, "expired");
            assertTrue(!gov.voteLocked(voters[0]), "voters released");
        }
    }

    function test_RT10b_stale_queue_and_revert_bomb_real() public {
        assertTrue(!_stale(), "expired after grace");
        // revert bomb: an action that reverts marks the proposal Failed, can be re-queued once, then expires
        _age(1 hours);
        // an action that reverts at execution (RT1-07: over-step settings are now refused at propose time already)
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(9), gov.times(9) * 2))); // A2-01b: revoke(99) is refused at propose; T0 above T1 breaks the tier order at execution
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _queueAndExecute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Failed, "failed, queue not blocked");
        gov.queue(id);
        _to(gov.proposal(id).eta);
        gov.execute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Expired && !gov.voteLocked(voters[0]), "final");
    }

    function test_RT10b_stale_queue_mutant_no_grace() public {
        _mut(14, 0, 0, 0, 0);
        assertTrue(_stale(), "mutant: sprung after 30 days");
    }

    function test_RT10b_stale_queue_naive() public {
        NaiveGovernor ng = _naive();
        CoreSet memory s = _naiveSet(ng);
        uint256 id = ng.propose(address(s.esc), abi.encodeWithSignature("setTip(address,uint16)", ATK, uint16(300)));
        _naiveVote(ng, id, 8, 4, true);
        _age(30 days);
        ng.execute(id);
        assertTrue(s.esc.tipRecipient() == ATK, "naive: sprung after 30 days");
    }

    // ================================================================== RT-11 signatures, re-entrancy, guardian
    function _replay() internal returns (bool replayed) {
        (address[] memory ta, bytes[] memory da) = _setBatch(0, pr.TIP_BPS(), 250);
        (address[] memory tb, bytes[] memory db) = _setBatch(0, pr.TIP_BPS(), 150);
        bytes32 a = _propose(8, ta, da);
        bytes32 b = _propose(9, tb, db);
        _review(a, 3, false, bytes32(0), 0, 0);
        uint256 dl = T + 1 days;
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", gov.domainSeparator(), keccak256(abi.encode(gov.BALLOT_TYPEHASH(), a, uint8(1), voters[0], uint256(0), dl))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(vkeys[0], digest);
        bytes memory sig = abi.encodePacked(r, s, v);
        if (gm == 12) {
            (v, r, s) = vm.sign(vkeys[0], keccak256(abi.encode(uint8(1), voters[0])));
            sig = abi.encodePacked(r, s, v);
        }
        gov.castVoteBySig(a, 1, voters[0], dl, sig);
        (replayed,) = address(gov).call(abi.encodeCall(Governor.castVoteBySig, (b, 1, voters[0], dl, sig)));
    }

    function test_RT11a_signature_replay_real() public {
        assertTrue(!_replay(), "domain + id + nonce");
    }

    function test_RT11a_signature_replay_naive() public {
        NaiveGovernor ng = _naive();
        uint256 a = ng.propose(address(0), "");
        uint256 b = ng.propose(address(0), "");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(vkeys[0], keccak256(abi.encode(true, voters[0])));
        ng.castVoteBySig(a, true, voters[0], abi.encodePacked(r, s, v));
        ng.castVoteBySig(b, true, voters[0], abi.encodePacked(r, s, v));
        (,,, uint128 forV,,,) = ng.ps(b);
        assertEq(forV, 50e6, "naive: replayed onto another proposal");
    }

    function test_RT11a_signature_replay_mutant_weak_digest() public {
        _mut(12, 0, 0, 0, 0);
        assertTrue(_replay(), "mutant: replayed");
    }

    /// A proposer contract re-enters claimBond from the token's transfer hook. Attack succeeds on a double payout.
    function _reentry() internal returns (uint256 paidTimes) {
        HookUSDC h = new HookUSDC();
        Governor g2;
        uint256[3] memory b = [uint256(50e6), 500e6, 1_000e6];
        uint256[2] memory f = [uint256(0), 0];
        if (gm == 18) g2 = new GovReentrant(IERC20(address(h)), true, guardian, 365 days, b, f, _times(), TIP);
        else if (gm == 17) g2 = new GovNoGuard(IERC20(address(h)), true, guardian, 365 days, b, f, _times(), TIP);
        else g2 = new Governor(IERC20(address(h)), true, guardian, 365 days, b, f, _times(), TIP);
        g2.bootstrap(address(tl), address(pr), address(rr), address(book), address(snap), address(v1.reg));
        ReentrantProposer rp = new ReentrantProposer();
        usdc.mint(address(rp), 50e6);
        rp.setup(g2, v1.reg, usdc, h, hex"00240801122066");
        _age(2 hours);
        h.mint(address(rp), 50e6);
        h.mint(address(g2), 200e6); // other people's bonds in the contract
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        rp.propose(ts, ds);
        _age(1 hours); // defeated (no votes): bond claimable
        uint256 b0 = h.balanceOf(address(rp));
        try rp.claim() {} catch {}
        paidTimes = h.balanceOf(address(rp)) - b0; // amount received
    }

    function test_RT11b_reentrancy_real() public {
        uint256 got = _reentry();
        assertTrue(got > 0 && got <= 50e6, "paid at most its own bond once");
    }

    function test_RT11b_single_layer_mutant_no_guard_still_blocked() public {
        gm = 17;
        uint256 got = _reentry();
        assertTrue(got > 0 && got <= 50e6, "checks-effects-interactions layer");
    }

    function test_RT11b_reentrancy_mutant_both_layers() public {
        gm = 18;
        assertTrue(_reentry() > 50e6, "mutant: drained other bonds");
    }

    function test_RT11b_reentrancy_naive() public {
        // naive baseline holds no bonds; its generic execute lets a target re-enter and run a second passed proposal
        NaiveGovernor ng = _naive();
        uint256 a = ng.propose(address(ng), abi.encodeCall(NaiveGovernor.execute, (1)));
        uint256 b = ng.propose(address(ng), abi.encodeCall(NaiveGovernor.setAdmin, (ATK)));
        _naiveVote(ng, a, 8, 4, true);
        _naiveVote(ng, b, 8, 4, true);
        _age(16 minutes);
        ng.execute(a); // re-enters execute(b) from inside execute(a)
        assertTrue(ng.admin() == ATK, "naive: re-entered");
    }

    /// Guardian with a short life (30 min) so a proposal is still queued after it ends.
    function _guardianAbuse() internal returns (bool abused) {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        vm.startPrank(guardian);
        usdc.mint(guardian, 100e6);
        usdc.approve(address(gov), 100e6);
        (bool p1,) = address(gov).call(abi.encodeCall(Governor.propose, (ts, ds, bytes32(0))));
        (bool p2,) = address(pr).call(abi.encodeCall(ParamRegistry.set, (0, 0, 300)));
        (bool p3,) = address(gov).call(abi.encodeCall(Governor.setTime, (0, 1 days)));
        vm.stopPrank();
        assertTrue(!p1 && !p2 && !p3, "guardian cannot propose, set or change times");
        bytes32 id = _propose(8, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _voteEnd(id);
        gov.queue(id);
        _to(gov.guardianExpiresAt() + 1);
        assertTrue(gov.state(id) == Governor.State.Queued, "still queued after guardian end");
        vm.prank(guardian);
        (abused,) = address(gov).call(abi.encodeCall(Governor.veto, (id)));
    }

    function test_RT11c_guardian_abuse_real() public {
        glife = 50 minutes;
        _build();
        assertTrue(!_guardianAbuse(), "veto after expiry refused");
        vm.prank(guardian);
        gov.renounce();
        assertTrue(gov.guardian() == address(0), "renounced, one way");
    }

    function test_RT11c_guardian_veto_before_expiry_works() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.TIP_BPS(), 250);
        bytes32 id = _propose(8, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _voteEnd(id);
        gov.queue(id);
        vm.prank(guardian);
        gov.veto(id);
        assertTrue(gov.state(id) == Governor.State.Vetoed && v1.esc.tipBps() != 250, "veto-only power works in its window");
    }

    function test_RT11c_guardian_abuse_naive() public {
        NaiveGovernor ng = _naive();
        CoreSet memory s = _naiveSet(ng);
        vm.prank(guardian);
        ng.adminCall(address(s.esc), abi.encodeWithSignature("setTip(address,uint16)", ATK, uint16(1000)));
        assertTrue(s.esc.tipRecipient() == ATK, "naive: admin does anything");
    }

    function test_RT11c_guardian_abuse_mutant_no_expiry() public {
        glife = 50 minutes;
        _mut(11, 0, 0, 0, 0);
        assertTrue(_guardianAbuse(), "mutant: guardian vetoes after its end");
    }
}
