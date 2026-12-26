// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Lane G hook in ProviderRegistry (docs/governance-design.md 2.2, added by lane C): StakeSnapshot is told the new stake on
// register, addStake, requestUnstake, withdrawStake and slash; a vote-locked wallet cannot request unstake; setSnapshot
// is a one-time owner call; a failing snapshot never blocks a slash. New functions are called with low-level calls so
// the file runs on the pre-hook registry (red baseline).
import {AttackTest} from "./Attacks.t.sol";

contract SnapshotSpy {
    mapping(address => uint256) public last;
    mapping(address => uint256) public count;
    mapping(address => bool) public locked;
    bool public broken;
    function record(address w, uint256 s) external {
        require(!broken, "snapshot broken");
        last[w] = s;
        count[w]++;
    }
    function voteLocked(address w) external view returns (bool) {
        return locked[w];
    }
    function setLocked(address w, bool l) external {
        locked[w] = l;
    }
    function setBroken(bool b) external {
        broken = b;
    }
}

contract RegistrySnapshotHookTest is AttackTest {
    SnapshotSpy spy;

    function _hook() internal returns (bool ok) {
        spy = new SnapshotSpy();
        vm.prank(owner);
        (ok,) = address(reg).call(abi.encodeWithSignature("setSnapshot(address)", address(spy)));
    }

    function test_G_hook_records_every_stake_change() public {
        assertTrue(_hook(), "G: no setSnapshot");
        address w = address(0x5A1);
        _reg(w, hex"5a01", uint256(1) << CAP_CPU, 10e6);
        assertEq(spy.last(w), 10e6, "register");
        usdc.mint(w, 5e6);
        vm.startPrank(w);
        usdc.approve(address(reg), 5e6);
        reg.addStake(5e6);
        assertEq(spy.last(w), 15e6, "addStake");
        reg.requestUnstake(4e6);
        assertEq(spy.last(w), 11e6, "requestUnstake: unbonding stake has no power");
        vm.stopPrank();
        T += 8 days;
        vm.warp(T);
        vm.prank(w);
        reg.withdrawStake();
        assertEq(spy.count(w), 4, "withdrawStake recorded too");
        vm.prank(address(esc));
        reg.slash(w, 3e6, address(this));
        assertEq(spy.last(w), 8e6, "slash");
    }

    function test_G_hook_vote_lock_and_failsafe() public {
        assertTrue(_hook(), "G: no setSnapshot");
        vm.prank(owner);
        (bool ok,) = address(reg).call(abi.encodeWithSignature("setSnapshot(address)", address(0xBEEF)));
        assertTrue(!ok, "set once");
        address w = address(0x5A2);
        _reg(w, hex"5a02", uint256(1) << CAP_CPU, 10e6);
        spy.setLocked(w, true);
        vm.prank(w);
        vm.expectRevert(bytes("stake vote-locked"));
        reg.requestUnstake(1e6);
        spy.setLocked(w, false);
        spy.setBroken(true);
        vm.prank(address(esc));
        reg.slash(w, 1e6, address(this)); // never blocked by the snapshot
        assertEq(reg.stakeOf(w), 9e6, "slashed");
        vm.prank(w);
        vm.expectRevert(bytes("snapshot broken"));
        reg.requestUnstake(1e6); // other stake changes must not skip a checkpoint
    }

    function test_G_only_owner_sets_snapshot() public {
        vm.prank(sybil);
        (bool ok,) = address(reg).call(abi.encodeWithSignature("setSnapshot(address)", address(0xBEEF)));
        assertTrue(!ok, "owner only");
        assertTrue(_hook(), "G: no setSnapshot");
    }
}
