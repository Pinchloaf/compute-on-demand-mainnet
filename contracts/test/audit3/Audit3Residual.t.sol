// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-3 residual PoCs on top of redteam-fixes-2 (8555ce8). Flipped by redteam-fixes-3: BLOCKED.
import "../gov/GovBase.sol";
import {IStakeSnapshot} from "../../src/ProviderRegistry.sol";

/// A registry that passed review except for one extra function (stands for any hidden record() path).
contract MintRegistry3 is ProviderRegistry {
    constructor(address o, IERC20 t) ProviderRegistry(o, t) {}

    function mint(address w, uint256 v) external {
        IStakeSnapshot(snapshot).record(w, v);
    }
}

contract Audit3ResidualTest is GovPlan {
    address[40] sy;

    function _mintPlan3() internal view returns (Plan memory p) {
        return _mintPlan3s(0xa3a0);
    }

    function _mintPlan3s(uint256 base) internal view returns (Plan memory p) {
        for (uint256 i; i < 4; ++i) p.salt[i] = bytes32(uint256(base + i));
        p.init[0] = abi.encodePacked(type(MintRegistry3).creationCode, abi.encode(address(pr), address(usdc)));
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

    function _settledAt(bytes32 rel) internal view returns (uint256) {
        return uint256(gov.proposal(rel).doneAt) + gov.flagWindow() + gov.times(10) /* TL_T1 */;
    }

    function _flag(bytes32 rel, address flagger) internal returns (bytes32 f) {
        usdc.mint(flagger, gov.proposal(rel).bond);
        vm.startPrank(flagger);
        usdc.approve(address(gov), gov.proposal(rel).bond);
        f = gov.proposeFlag(rel, keccak256("hidden mint()"));
        vm.stopPrank();
    }

    /// A3-03 (exact PoC race): stake minted by a registry wired after genesis is not voting power while its release can
    /// still be flagged. The minted wallets cannot review or vote; activation is refused; once the flag passes it never comes.
    function test_A3_03_minted_power_outruns_flag_unwire_purge_BLOCKED() public {
        for (uint256 i; i < 6; ++i) {
            uint256 v = gov.times(7) * 2;
            vm.prank(address(tl));
            gov.setTime(7, v);
        }
        Plan memory p = _mintPlan3();
        (bytes32 rel,,) = _approveRelease(p);
        CoreSet memory s2 = _deployV2(p);
        for (uint256 i; i < 40; ++i) {
            sy[i] = address(uint160(0xA3300 + i));
            MintRegistry3(address(s2.reg)).mint(sy[i], 100e6);
        }
        assertEq(snap.stakeIn(address(s2.reg), sy[0]), 100e6, "recorded");
        assertEq(snap.stakeOf(sy[0]), 0, "on probation: not voting power");
        vm.expectRevert(bytes("not active"));
        snap.sync(address(s2.reg), sy[0]);
        vm.expectRevert(bytes("flag window"));
        pr.activate(address(s2.reg));
        bytes32 f = _flag(rel, voters[7]);
        _votes(f, 11, 0);
        _age(gov.times(1) + 2);
        // the attacker's G proposal: the minted wallets are not aged verifiers and have no weight
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 1, uint256(uint160(voters[11])));
        bytes32 g = _propose(11, ts, ds);
        _deposit(sy[0]);
        bytes32 h = book.commitHash(g, sy[0], ALL, 0, bytes32(0), bytes32(0), bytes32("s"));
        vm.prank(sy[0]);
        vm.expectRevert(bytes("not an aged verifier"));
        book.commit(g, h);
        assertEq(gov.weightAt(sy[0], gov.proposal(g).snap), 0, "no weight at the G snapshot");
        _voteEnd(f);
        gov.queue(f);
        address[] memory tg = new address[](1);
        bytes[] memory dt = new bytes[](1);
        tg[0] = address(gov);
        dt[0] = abi.encodeCall(Governor.applyFlag, (rel, voters[7]));
        _to(gov.proposal(f).eta);
        gov.execute(f, tg, dt);
        (, uint8 st,) = rr.releaseOf(address(s2.reg));
        assertEq(st, 3, "FLAGGED");
        _to(_settledAt(rel) + 1 days);
        vm.expectRevert(bytes("not usable"));
        pr.activate(address(s2.reg));
        // a flagged release: anyone unwires it; the stake recorded during probation is purged without new checkpoints
        vm.prank(address(0xBEEF));
        pr.unwire(address(s2.reg));
        snap.purge(address(s2.reg), sy[0]);
        assertEq(snap.stakeIn(address(s2.reg), sy[0]), 0, "purged");
        vm.prank(sy[0]);
        vm.expectRevert(bytes("not voting"));
        gov.castVote(g, 1);
    }

    /// A3-03 (b): a vote cast after the voter's stake was purged / unwired carries no weight, even though the snapshot
    /// predates the purge (min(snapshot weight, current stake)).
    function test_A3_03_vote_after_purge_counts_nothing() public {
        Plan memory p = _mintPlan3s(0xa3b0);
        (bytes32 rel,,) = _approveRelease(p);
        CoreSet memory s2 = _deployV2(p);
        _to(_settledAt(rel) + 1);
        pr.activate(address(s2.reg));
        address w = address(0xA33E1);
        MintRegistry3(address(s2.reg)).mint(w, 100e6);
        assertEq(snap.stakeOf(w), 100e6, "active registry: counts at once");
        _age(gov.times(1) + gov.times(0) + 2);
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, 0, v1.esc.tipBps() + 50);
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, true, bytes32(0), 0, 0);
        assertEq(gov.weightAt(w, gov.proposal(id).snap), 100e6, "aged weight at the snapshot");
        // the release is revoked by an R vote: unwiring now needs class G (here: the timelock executing it)
        uint256 entryIdx = rr.entryOf(address(s2.reg));
        vm.prank(address(tl));
        rr.revoke(entryIdx);
        vm.prank(address(0xBEEF));
        vm.expectRevert(bytes("flag or G vote"));
        pr.unwire(address(s2.reg));
        vm.prank(address(tl));
        pr.unwire(address(s2.reg));
        snap.purge(address(s2.reg), w);
        vm.prank(w);
        vm.expectRevert(bytes("no voting power"));
        gov.castVote(id, 1);
    }

    /// A3-03 variant: minting just before the window closes. Stake recorded during probation counts only after
    /// activation + sync, and ages from the sync (not from the mint). A flag filed at the last moment blocks activation
    /// until it ends.
    function test_A3_03_mint_just_before_window_closes_BLOCKED() public {
        Plan memory p = _mintPlan3s(0xa3c0);
        (bytes32 rel,,) = _approveRelease(p);
        CoreSet memory s2 = _deployV2(p);
        uint256 doneAt = gov.proposal(rel).doneAt;
        _to(doneAt + gov.flagWindow() - 1); // last second a flag can be filed
        address w = address(0xA33E2);
        MintRegistry3(address(s2.reg)).mint(w, 100e6);
        bytes32 f = _flag(rel, voters[7]);
        _votes(f, 0, 11); // honest voters reject the flag
        _voteEnd(f);
        assertTrue(gov.state(f) == Governor.State.Defeated, "flag defeated");
        if (block.timestamp <= _settledAt(rel)) {
            vm.expectRevert(bytes("flag window"));
            pr.activate(address(s2.reg));
            _to(_settledAt(rel) + 1);
        }
        pr.activate(address(s2.reg));
        assertEq(snap.stakeOf(w), 0, "probation stake needs a sync");
        snap.sync(address(s2.reg), w);
        assertEq(snap.stakeOf(w), 100e6, "counts from now");
        assertEq(gov.weightAt(w, block.timestamp), 0, "not aged yet: age starts at the sync");
        _age(gov.times(1) + 1);
        assertEq(gov.weightAt(w, block.timestamp), 100e6, "aged");
    }

    /// A3-03 variant: minted just before the window closes AND a flag filed at the last second passes: the flag still
    /// open (passed, not yet executed) blocks activation past the window; once executed the release is FLAGGED for ever.
    function test_A3_03_mint_before_close_flag_passes_BLOCKED() public {
        Plan memory p = _mintPlan3s(0xa3f0);
        (bytes32 rel,,) = _approveRelease(p);
        CoreSet memory s2 = _deployV2(p);
        _to(uint256(gov.proposal(rel).doneAt) + gov.flagWindow() - 1);
        address w = address(0xA33E4);
        MintRegistry3(address(s2.reg)).mint(w, 100e6);
        bytes32 f = _flag(rel, voters[7]);
        _votes(f, 11, 0);
        _voteEnd(f);
        if (block.timestamp <= _settledAt(rel)) _to(_settledAt(rel) + 1);
        vm.expectRevert(bytes("flag window"));
        pr.activate(address(s2.reg)); // flag passed but not executed: not settled
        gov.queue(f);
        address[] memory tg = new address[](1);
        bytes[] memory dt = new bytes[](1);
        tg[0] = address(gov);
        dt[0] = abi.encodeCall(Governor.applyFlag, (rel, voters[7]));
        _to(gov.proposal(f).eta);
        gov.execute(f, tg, dt);
        vm.expectRevert(bytes("not usable"));
        pr.activate(address(s2.reg));
        assertEq(snap.stakeOf(w), 0, "never counted");
    }

    /// A3-03 variant: several registries. Each is on probation on its own clock; activating one does not activate another.
    function test_A3_03_several_registries_each_on_probation() public {
        Plan memory p1 = _mintPlan3s(0xa3d0);
        (bytes32 rel1,,) = _approveRelease(p1);
        CoreSet memory s1 = _deployV2(p1);
        _age(gov.flagWindow() / 2);
        Plan memory p2 = _mintPlan3s(0xa3e0);
        (address[] memory ts2, bytes[] memory ds2) = _releaseBatch(p2, 103);
        bytes32 rel2 = _propose(6, ts2, ds2);
        _review(rel2, 3, false, keccak256(abi.encode(p2.hashes)), 0, 0);
        _votes(rel2, 8, 0);
        _queueAndExecute(rel2, ts2, ds2);
        CoreSet memory s2 = _deployV2(p2);
        address w = address(0xA33E3);
        MintRegistry3(address(s1.reg)).mint(w, 60e6);
        MintRegistry3(address(s2.reg)).mint(w, 60e6);
        assertEq(snap.stakeOf(w), 0, "");
        if (block.timestamp <= _settledAt(rel1)) _to(_settledAt(rel1) + 1);
        assertTrue(block.timestamp <= _settledAt(rel2), "rel2 still in its window");
        pr.activate(address(s1.reg));
        vm.expectRevert(bytes("flag window"));
        pr.activate(address(s2.reg));
        snap.sync(address(s1.reg), w);
        vm.expectRevert(bytes("not active"));
        snap.sync(address(s2.reg), w);
        assertEq(snap.stakeOf(w), 60e6, "only the active registry counts");
        _to(_settledAt(rel2) + 1);
        pr.activate(address(s2.reg));
        snap.sync(address(s2.reg), w);
        assertEq(snap.stakeOf(w), 120e6, "both");
        vm.expectRevert(bytes("activate"));
        pr.activate(address(s2.reg));
    }
}
