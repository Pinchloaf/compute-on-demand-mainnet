// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Governance fuzz suite (10k runs per property): whatever a passed vote asks for, (1) every parameter stays inside its
// bytecode bounds and the cross-checks hold, (2) no governance action moves user money, (3) time constants never go
// below their profile floors or out of tier order, (4) a sentinel pause always ends after 72 h, (5) the testnet
// profile is pinned off Base mainnet and the mainnet profile refuses short times and small bonds, (6) one wallet never
// weighs more than 100 USDC.
import "./GovBase.sol";

contract GovFuzzTest is GovPlan {
    function _inBounds() internal view {
        for (uint8 p; p < pr.NPARAMS(); ++p) {
            ParamRegistry.Rule memory r = pr.rule(p);
            if (r.kind == 5) continue;
            uint256 v = pr.get(0, p);
            assertTrue(v >= r.min && v <= r.max, "param out of bounds");
        }
        assertTrue(uint256(v1.esc.challengeBondBps()) * uint256(v1.esc.verifierShareBps()) >= 1e6, "fee floor");
        assertTrue(uint256(v1.reg.verifierStake()) * 20 >= uint256(v1.esc.maxJobAmount()), "cover floor");
    }

    function _timesOk() internal view {
        for (uint256 i; i < 18; ++i) {
            uint256 t = gov.times(i);
            assertTrue(t >= gov.floor(i) && t <= gov.MAX_TIME(), "time out of bounds");
        }
        assertTrue(gov.times(9) <= gov.times(10) && gov.times(10) <= gov.times(11) && gov.times(11) <= gov.times(12), "tier order");
    }

    /// Bring every parameter inside its rule first (the V1 set starts with pre-governance values for a few).
    function _normalise() internal {
        for (uint8 p; p < pr.NPARAMS(); ++p) {
            ParamRegistry.Rule memory r = pr.rule(p);
            if (r.kind == 5) continue;
            uint256 v = pr.get(0, p);
            if (v < r.min || v > r.max) {
                vm.prank(address(tl));
                try pr.set(0, p, v < r.min ? r.min : r.max) {} catch {}
            }
        }
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_params_stay_in_bounds(uint256 seed) public {
        _normalise();
        bool clean = true;
        for (uint8 p; p < pr.NPARAMS(); ++p) {
            ParamRegistry.Rule memory r = pr.rule(p);
            if (r.kind == 5) continue;
            uint256 v0 = pr.get(0, p);
            if (v0 < r.min || v0 > r.max) clean = false;
        }
        for (uint256 k; k < 6; ++k) {
            uint256 x = uint256(keccak256(abi.encode(seed, k)));
            uint8 p = uint8(x % 26);
            uint256 mode = (x >> 8) % 4;
            uint256 cur = pr.get(0, p);
            uint256 v = mode == 0 ? x >> 16 : mode == 1 ? cur * 2 : mode == 2 ? cur / 2 : cur + ((x >> 16) % 1000);
            vm.prank(address(tl));
            try pr.set(0, p, v) {
                ParamRegistry.Rule memory r = pr.rule(p);
                if (r.kind != 5) assertTrue(v >= r.min && v <= r.max, "accepted out-of-bounds value");
                else assertTrue(p == 24 || p == 25 || v != 0, "address(0) accepted");
            } catch {}
            _age((x >> 200) % 2 hours);
        }
        assertTrue(clean, "start state not inside the rules");
        _inBounds();
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_no_governance_action_moves_user_funds(uint256 seed) public {
        vm.startPrank(buyer);
        usdc.approve(address(v1.esc), 5e6);
        uint256 id = v1.esc.createJob(provider, 5e6, T + 3 hours, keccak256("s"), CAP_CPU, false);
        vm.stopPrank();
        vm.prank(provider);
        v1.esc.commitResult(id, keccak256("r"));
        uint256 e0 = usdc.balanceOf(address(v1.esc));
        uint256 r0 = usdc.balanceOf(address(v1.reg));
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 p0 = usdc.balanceOf(provider);
        for (uint256 k; k < 8; ++k) {
            uint256 x = uint256(keccak256(abi.encode(seed, k)));
            uint256 a = x % 8;
            vm.prank(address(tl));
            if (a == 0) try pr.set(0, uint8((x >> 8) % 26), x >> 16) {} catch {}
            else if (a == 1) try pr.set(0, uint8((x >> 8) % 26), pr.get(0, uint8((x >> 8) % 26)) * 2) {} catch {}
            else if (a == 2) try pr.endLaunchGuard(0) {} catch {}
            else if (a == 3) try pr.extendPause() {} catch {}
            else if (a == 4) try pr.unpause() {} catch {}
            else if (a == 5) try gov.setTime((x >> 8) % 18, (x >> 16) % 100 days) {} catch {}
            else if (a == 6) {
                bytes32[] memory ih = new bytes32[](1);
                ih[0] = bytes32(x);
                try rr.endorse(uint8(1 + (x >> 8) % 2), uint64(x >> 16), 1, 0, bytes32(x >> 24), bytes32(x >> 32), bytes32(0), ih) {} catch {}
            } else try rr.revoke((x >> 8) % 4) {} catch {}
            if ((x >> 100) % 3 == 0) {
                vm.prank(sentinel);
                try pr.pause() {} catch {}
            }
        }
        assertEq(usdc.balanceOf(address(v1.esc)), e0, "escrow balance moved");
        assertEq(usdc.balanceOf(address(v1.reg)), r0, "registry balance moved");
        assertEq(usdc.balanceOf(buyer), b0, "buyer balance moved");
        assertEq(usdc.balanceOf(provider), p0, "provider balance moved");
        // and the job still pays the provider whatever governance did (payouts work even while paused)
        _age(8 days);
        v1.esc.finalize(id);
        assertTrue(usdc.balanceOf(provider) > p0, "provider not paid");
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_setTime_floors_and_order(uint256 i, uint256 v, uint256 j, uint256 w) public {
        i = i % 18;
        j = j % 18;
        v = v % (100 days);
        w = w % (100 days);
        vm.prank(address(tl));
        try gov.setTime(i, v) {} catch {}
        vm.prank(address(tl));
        try gov.setTime(j, w) {} catch {}
        _timesOk();
        vm.prank(ATTACKER);
        vm.expectRevert(bytes("not timelock"));
        gov.setTime(i, v);
    }

    address constant ATTACKER = address(0xbEEF);

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_pause_always_expires(uint256 dt) public {
        dt = dt % (10 days);
        vm.prank(sentinel);
        pr.pause();
        assertTrue(v1.esc.paused(), "paused");
        _age(dt);
        (bool ok,) = address(pr).call(abi.encodeCall(ParamRegistry.unpauseIfExpired, ()));
        if (dt >= 72 hours) assertTrue(ok && !v1.esc.paused(), "pause must end after 72 h");
        else assertTrue(!ok && v1.esc.paused(), "pause ended early without a vote");
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_profiles_pinned(uint256 cid, uint256 tIdx, uint256 short, uint256 bondCut) public {
        cid = 1 + cid % 100_000;
        if (cid % 7 == 0) cid = 8453;
        vm.chainId(cid);
        uint256[3] memory b = [uint256(50e6), 500e6, 1_000e6];
        uint256[2] memory f = [uint256(2e6), 25e6];
        (bool ok,) = address(this).call(abi.encodeCall(this.deployGov, (true, b, f, _times())));
        assertTrue(ok == (cid != 8453), "testnet profile must be refused exactly on 8453");
        // mainnet profile: any time below its floor or any bond below 50/500/1000 is refused
        uint256[18] memory tm;
        for (uint256 i; i < 18; ++i) tm[i] = Governor(address(gov)).floor(i) == 0 ? 1 : _mainFloor(i);
        tIdx = tIdx % 18;
        uint256[18] memory bad;
        for (uint256 i; i < 18; ++i) bad[i] = tm[i];
        bad[tIdx] = short % _mainFloor(tIdx);
        (ok,) = address(this).call(abi.encodeCall(this.deployGov, (false, b, f, bad)));
        assertTrue(!ok, "mainnet profile accepted a short time");
        uint256[3] memory cut = [b[0], b[1], b[2]];
        cut[bondCut % 3] = (bondCut >> 8) % cut[bondCut % 3];
        (ok,) = address(this).call(abi.encodeCall(this.deployGov, (false, cut, f, tm)));
        assertTrue(!ok, "mainnet profile accepted a small bond");
        (ok,) = address(this).call(abi.encodeCall(this.deployGov, (false, b, f, tm)));
        assertTrue(ok, "mainnet profile with doc values must deploy");
        vm.chainId(31337);
    }

    function _mainFloor(uint256 i) internal pure returns (uint256) {
        uint32[18] memory m = [uint32(30 days), 7 days, 2 days, 5 days, 7 days, 3 days, 5 days, 7 days, 5 days, 24 hours, 2 days, 7 days, 14 days, 30 days, 14 days, 3 days, 24 hours, 7 days];
        return m[i];
    }

    function deployGov(bool tn, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm) external returns (address) {
        return address(new Governor(IERC20(address(usdc)), tn, guardian, 365 days, b, f, tm, TIP));
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_weight_capped(uint256 extra, uint256 dt) public {
        extra = extra % 900e6;
        dt = dt % 5 hours;
        address w = voters[11];
        uint8 ms = pr.MAX_STAKE();
        vm.prank(address(tl));
        try pr.set(0, ms, 100e6) {} catch {}
        _age(1 hours);
        vm.prank(address(tl));
        try pr.set(0, ms, 150e6) {} catch {}
        usdc.mint(w, extra);
        vm.startPrank(w);
        usdc.approve(address(v1.reg), extra);
        try v1.reg.addStake(extra) {} catch {}
        vm.stopPrank();
        _age(dt + 1);
        uint256 now_ = vm.getBlockTimestamp();
        assertTrue(gov.weightAt(w, now_ - 1) <= gov.POWER_CAP(), "weight above 100 USDC");
        assertTrue(gov.weightAt(w, now_ - 1) <= snap.stakeAt(w, now_ - 1), "weight above stake");
    }
}
