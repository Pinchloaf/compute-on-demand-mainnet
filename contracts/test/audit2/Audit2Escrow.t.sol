// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-2 coverage (HANDLED): RT2-03 sequencer-hold bound. For ANY feed answer / startedAt (including future, negative,
// out-of-range answers, a reverting feed and a gas-burning feed), no expiry action is held and no window is open more
// than MAX_SEQ_HOLD (2 days) past its deadline, and a window is always open before its end.
import {Base} from "../Base.sol";
import {MockUSDC} from "../../src/MockUSDC.sol";
import {IERC20} from "../../src/IERC20.sol";
import {ProviderRegistry} from "../../src/ProviderRegistry.sol";
import {Reputation} from "../../src/Reputation.sol";
import {JobEscrow} from "../../src/JobEscrow.sol";

contract FuzzFeed {
    int256 public answer;
    uint256 public startedAt;
    uint8 public mode; // 0 normal, 1 revert, 2 burn all gas

    function set(int256 a, uint256 s, uint8 m) external {
        (answer, startedAt, mode) = (a, s, m);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        if (mode == 1) revert("feed down");
        if (mode == 2) while (true) {}
        return (1, answer, startedAt, block.timestamp, 1);
    }
}

contract Audit2EscrowTest is Base {
    JobEscrow esc;
    FuzzFeed feed;

    function setUp() public {
        vm.warp(1_700_000_000);
        MockUSDC usdc = new MockUSDC();
        ProviderRegistry reg = new ProviderRegistry(address(this), IERC20(address(usdc)));
        Reputation rep = new Reputation(address(this));
        esc = new JobEscrow(address(this), IERC20(address(usdc)), reg, rep, address(0x7117), 200, address(0));
        feed = new FuzzFeed();
        esc.setSequencerFeed(address(feed));
    }

    function testFuzz_A2_seq_hold_bounded_HANDLED(int256 answer, uint256 startedAt, uint8 mode, uint64 deadlineBack, uint64 past) public {
        mode = mode % 2; // the gas-burning mode is covered by test_A2_seq_gasburn_bounded_HANDLED
        uint256 now_ = block.timestamp;
        uint256 deadline = now_ - (uint256(deadlineBack) % 30 days);
        feed.set(answer, startedAt % (now_ * 2), mode);
        if (now_ > deadline + esc.MAX_SEQ_HOLD()) {
            assertTrue(!esc.sequencerHoldAt(deadline), "held past MAX_SEQ_HOLD");
            assertTrue(!esc.windowOpen(deadline), "window open past MAX_SEQ_HOLD");
        }
        uint256 end = now_ + (uint256(past) % 30 days);
        assertTrue(esc.windowOpen(end), "window closed before its end");
    }

    function test_A2_seq_gasburn_bounded_HANDLED() public {
        feed.set(0, 0, 2);
        uint256 d = block.timestamp - esc.MAX_SEQ_HOLD() - 1;
        assertTrue(!esc.sequencerHoldAt(d), "no feed call past the bound");
        assertTrue(!esc.windowOpen(d), "no feed call past the bound");
        assertTrue(esc.windowOpen(block.timestamp + 1), "before end: no feed call");
    }
}
