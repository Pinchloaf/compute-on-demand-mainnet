// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RT1-14 -> REGRESSION: a low-gas Governor.execute can no longer force Failed / Expired: when the inner timelock call runs
// out of the caller's gas the whole execute reverts. Run with: forge test --isolate --match-contract RedTeamGas
import "../gov/GovBase.sol";

contract RedTeamGasTest is GovPlan {
    event Probe(string what, uint256 gasUsedLimit, uint256 state);

    function _sweep(bytes32 id, address[] memory ts, bytes[] memory ds) internal returns (uint256 g, uint256 st) {
        for (g = 60_000; g < 8_000_000; g += 5_000) {
            (bool ok,) = address(gov).call{gas: g}(abi.encodeCall(Governor.execute, (id, ts, ds)));
            if (ok) return (g, uint256(gov.state(id)));
        }
    }

    /// the lowest non-reverting execute now always EXECUTES the batch (never Failed by gas)
    function _attack(bytes32 id, address[] memory ts, bytes[] memory ds, string memory what) internal returns (uint256 st) {
        _voteEnd(id);
        gov.queue(id);
        _to(gov.proposal(id).eta);
        uint256 g1;
        (g1, st) = _sweep(id, ts, ds);
        emit Probe(string.concat(what, ": first non-reverting execute"), g1, st);
        assertTrue(!gov.proposal(id).failedOnce, "never forced into Failed");
        assertEq(st, uint256(Governor.State.Executed), "executed");
    }

    function test_RT1_14a_release_batch_low_gas_BLOCKED() public {
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds);
        _review(id, 3, false, keccak256(abi.encode(p.hashes)), 0, 0);
        _votes(id, 8, 0);
        _attack(id, ts, ds, "release");
    }

    function test_RT1_14d_heavy_batch_low_gas_BLOCKED() public {
        address[] memory ts = new address[](8);
        bytes[] memory ds = new bytes[](8);
        for (uint256 i; i < 8; ++i) {
            bytes32[] memory h = new bytes32[](8);
            for (uint256 j; j < 8; ++j) h[j] = keccak256(abi.encode(i, j));
            ts[i] = address(rr);
            ds[i] = abi.encodeCall(ReleaseRegistry.endorse, (uint8(1), uint64(0), uint32(2), uint32(0), keccak256(abi.encode(i)), bytes32(0), keccak256(abi.encode(i, "w")), h));
        }
        bytes32 id = _propose(6, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _attack(id, ts, ds, "heavy");
        assertEq(rr.count(), 8, "all 8 endorsed");
    }

    function test_RT1_14b_single_setting_low_gas_BLOCKED() public {
        (address[] memory ts, bytes[] memory ds) = _setBatch(0, pr.BOND_BPS(), 1500);
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _attack(id, ts, ds, "setting");
    }

    function test_RT1_14c_big_settings_batch_low_gas_BLOCKED() public {
        address[] memory ts = new address[](12);
        bytes[] memory ds = new bytes[](12);
        for (uint256 i; i < 12; ++i) {
            ts[i] = address(gov);
            ds[i] = abi.encodeCall(Governor.setTime, (uint256(13), 30 minutes + 60 + i)); // raise the flag window 12x (within x2; class G since A3-01)
        }
        bytes32 id = _propose(5, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 11, 0);
        _attack(id, ts, ds, "12-action settings");
    }

    /// a real failure (an action that reverts) is still marked Failed when the caller gave enough gas
    function test_RT1_14e_real_failure_still_fails() public {
        // A2-01b: revoke(5) of a missing entry is refused at propose; T0 above T1 reverts at execution ("tier order")
        (address[] memory ts, bytes[] memory ds) = _one(address(gov), abi.encodeCall(Governor.setTime, (uint256(9), gov.times(9) * 2)));
        bytes32 id = _propose(6, ts, ds);
        _review(id, 3, false, bytes32(0), 0, 0);
        _votes(id, 8, 0);
        _voteEnd(id);
        gov.queue(id);
        _to(gov.proposal(id).eta);
        gov.execute{gas: 4_000_000}(id, ts, ds); // (the timelock needs a full 3M action cap per action)
        assertTrue(gov.state(id) == Governor.State.Failed, "revert inside the batch = Failed");
    }
}
