// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RED TEAM round 5 (redteam-1) -> REGRESSION: blast radius of one class G vote. Asserted BLOCKED.
import "../gov/GovBase.sol";

interface IOwnedX {
    function acceptOwnership() external;
}

contract StuckFeed5 {
    function latestRoundData() external pure returns (uint80, int256, uint256, uint256, uint80) {
        return (1, 0, type(uint64).max, 0, 1);
    }
}

/// the "next ParamRegistry" an attacker proposes
contract FakeNextRegistry {
    uint256 public constant CEIL_JOB = 1;
    uint256 public constant CEIL_HOLD = 1;
    uint256 public constant CEIL_BALANCE = 1;
    uint256 public constant CEIL_STAKE = 1;
    uint256 public constant PAUSE_MAX = 1;

    function take(JobEscrow esc, address reg, address rep, address me) external {
        esc.acceptOwnership();
        IOwnedX(reg).acceptOwnership();
        IOwnedX(rep).acceptOwnership();
        esc.setArbiter(me);
        esc.setLimits(type(uint128).max, type(uint128).max, type(uint128).max);
        esc.setSequencerFeed(address(new StuckFeed5()));
    }
}

contract RedTeam5Test is GovPlan {
    address attacker = address(0xBAD);

    function test_RT5_01_handOver_to_arbitrary_contract_BLOCKED() public {
        vm.startPrank(buyer);
        usdc.approve(address(v1.esc), 20e6);
        uint256 jid = v1.esc.createJob(provider, 20e6, T + 600, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        vm.prank(provider);
        v1.esc.commitResult(jid, keccak256("honest"));
        FakeNextRegistry evil = new FakeNextRegistry();
        (address[] memory ts, bytes[] memory ds) = _one(address(pr), abi.encodeCall(ParamRegistry.handOver, (address(evil))));
        bytes32 id = _propose(5, ts, ds);
        assertEq(gov.proposal(id).cls, 3, "class G");
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 10, 0);
        _queueAndExecute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Failed, "handOver refuses a contract that is not an endorsed deployment");
        assertTrue(pr.pendingNext() == address(0), "nothing scheduled");
        _anyRevert();
        evil.take(v1.esc, address(v1.reg), address(v1.rep), attacker);
        assertTrue(v1.esc.owner() == address(pr), "escrow still owned by ParamRegistry");
        vm.expectRevert(bytes("hand-over not ready"));
        pr.completeHandOver();
        _age(30 days);
        v1.esc.finalize(jid);
    }
}
