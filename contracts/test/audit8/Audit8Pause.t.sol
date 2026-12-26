// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// redteam-fixes-8 I8-3: extendPause used to refresh pausedAt but not lastPause, so after a governance-extended pause the
// sentinel could pause again before PAUSE_COOLDOWN had passed since the pause actually ended.
import "../gov/GovBase.sol";

contract Audit8PauseTest is GovPlan {
    function test_I8_3_cooldown_runs_from_the_end_of_an_extended_pause() public {
        address sent = pr.sentinel();
        vm.prank(sent);
        pr.pause();
        vm.warp(block.timestamp + 2 days);
        vm.prank(address(tl)); // the timelock executes the extension vote
        pr.extendPause();
        for (uint256 i; i < 3; ++i) { // governance keeps extending: the pause lasts about 11 days in total
            vm.warp(block.timestamp + 2 days);
            vm.prank(address(tl));
            pr.extendPause();
        }
        vm.warp(block.timestamp + 3 days + 1);
        pr.unpauseIfExpired(); // the extended pause ends about 5 days after it started
        assertEq(pr.pausedAt(), 0, "unpaused");
        assertTrue(block.timestamp - pr.lastPause() < 4 days, "lastPause follows the extension");
        vm.prank(sent);
        vm.expectRevert(bytes("pause cooldown"));
        pr.pause();
        vm.warp(block.timestamp + 7 days);
        vm.prank(sent);
        pr.pause(); // 7 days after the extended pause ended
    }
}
