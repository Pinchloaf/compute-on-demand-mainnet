// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-2 residual / remedy-path PoCs, flipped by redteam-fixes-2: each test asserts the attack is BLOCKED.
import "../gov/GovBase.sol";
import {IStakeSnapshot} from "../../src/ProviderRegistry.sol";

/// A registry that passed review except for one extra function (stands for any hidden record() path).
contract MintRegistry is ProviderRegistry {
    constructor(address o, IERC20 t) ProviderRegistry(o, t) {}

    function mint(address w, uint256 v) external {
        IStakeSnapshot(snapshot).record(w, v);
    }
}

contract Audit2ResidualTest is GovPlan {
    function _u(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        bytes memory b;
        while (v != 0) { b = abi.encodePacked(bytes1(uint8(48 + v % 10)), b); v /= 10; }
        return string(b);
    }

    function _fails(bytes32 id) internal view returns (uint256 n) {
        (, uint8 fN,,,,) = book.tally(id);
        n = fN;
    }

    uint8 constant I_SWING = 16;

    function _mintPlan() internal view returns (Plan memory p) {
        for (uint256 i; i < 4; ++i) p.salt[i] = bytes32(uint256(0xa2a0 + i));
        p.init[0] = abi.encodePacked(type(MintRegistry).creationCode, abi.encode(address(pr), address(usdc)));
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

    /// A2-04 BLOCKED (was VULNERABLE): a flagged/revoked registry can be unwired by anyone (ParamRegistry.unwire); it
    /// then adds no power (its records only remove), the stake it minted before the revoke is purgeable by anyone, the
    /// 8-slot list frees its slot (A2-12), and it can never be re-added. The quorum denominator is capped per wallet (A2-02).
    function test_A2_04_flagged_registry_unwired_and_purged_BLOCKED() public {
        Plan memory p = _mintPlan();
        (bytes32 rel,,) = _approveRelease(p);
        CoreSet memory s2 = _deployV2(p);
        assertTrue(snap.isRegistry(address(s2.reg)), "wired into StakeSnapshot by addSet");
        vm.expectRevert(bytes("usable"));
        pr.unwire(address(s2.reg)); // a usable release cannot be unwired
        vm.expectRevert(bytes("usable"));
        pr.unwire(address(v1.reg)); // nor the bootstrap registry

        // minted during the flag window (before the remedy)
        address[10] memory sy;
        for (uint256 i; i < 10; ++i) {
            sy[i] = address(uint160(0xA2000 + i));
            MintRegistry(address(s2.reg)).mint(sy[i], 100e6);
        }

        address flagger = voters[7];
        usdc.mint(flagger, gov.proposal(rel).bond);
        vm.startPrank(flagger);
        usdc.approve(address(gov), gov.proposal(rel).bond);
        bytes32 f = gov.proposeFlag(rel, keccak256("hidden mint()"));
        vm.stopPrank();
        _votes(f, 8, 0);
        address[] memory tg = new address[](1);
        bytes[] memory dt = new bytes[](1);
        tg[0] = address(gov);
        dt[0] = abi.encodeCall(Governor.applyFlag, (rel, flagger));
        _queueAndExecute(f, tg, dt);
        assertTrue(!rr.isUsable(address(s2.reg)), "release revoked");

        uint256 n0 = snap.registryCount();
        vm.prank(address(0xBEEF));
        pr.unwire(address(s2.reg)); // permissionless
        assertTrue(!snap.isRegistry(address(s2.reg)), "unwired");
        assertEq(snap.registryCount(), n0 - 1, "slot freed");
        for (uint256 i; i < 5; ++i) snap.purge(address(s2.reg), sy[i]); // anyone purges the pre-revoke mints
        for (uint256 i = 5; i < 10; ++i) MintRegistry(address(s2.reg)).mint(sy[i], 100e6); // a record from it only removes
        address late = address(uint160(0xA2FFF));
        MintRegistry(address(s2.reg)).mint(late, 100e6);
        _age(1 hours);
        uint256 sum;
        for (uint256 i; i < 10; ++i) sum += gov.weightAt(sy[i], T - 1);
        sum += gov.weightAt(late, T - 1);
        assertEq(sum, 0, "no voting weight left from the revoked registry");
        assertEq(snap.stakeOf(late), 0, "");
    }

    /// A2-02 BLOCKED: the quorum denominator sums min(stake, POWER_CAP) per wallet, de-duplicated across registries.
    function test_A2_02_total_is_capped_per_wallet_BLOCKED() public {
        uint256 t0 = snap.totalAt(block.timestamp);
        address w = address(uint160(0xA2C0));
        vm.prank(address(v1.reg));
        snap.record(w, 400e6);
        assertEq(snap.totalAt(block.timestamp), t0 + 100e6, "400 staked counts 100 in the denominator");
        vm.prank(address(v1.reg));
        snap.record(w, 50e6);
        assertEq(snap.totalAt(block.timestamp), t0 + 50e6, "");
        vm.prank(address(v1.reg));
        snap.record(w, 0);
        assertEq(snap.totalAt(block.timestamp), t0, "");
    }

    /// A2-03b BLOCKED: raising SWING is class G, and 3 x SWING can never exceed the shortest (class S) vote, so the
    /// late-swing extensions of any proposal (the remedy included) are bounded by one vote length in absolute time.
    function test_A2_03b_swing_raise_class_G_and_bounded_BLOCKED() public {
        uint256 sw = gov.times(I_SWING);
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(I_SWING), sw * 2)));
        bytes32 id = _propose(5, ts, ds);
        assertEq(gov.proposal(id).cls, 3, "raising SWING is class G");
        assertTrue(3 * gov.times(I_SWING) <= gov.times(5), "3 x SWING <= VOTE_S");
        // the ordering is re-checked on every setTime: with SWING doubled, halving VOTE_S below 3 x SWING is refused
        vm.prank(address(tl));
        gov.setTime(I_SWING, sw * 2);
        uint256 half = gov.times(5) / 2;
        vm.prank(address(tl));
        vm.expectRevert(bytes("swing"));
        gov.setTime(5, half);
    }
}
