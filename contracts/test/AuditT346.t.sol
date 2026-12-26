// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AttackTest} from "./Attacks.t.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

interface VmMock {
    function mockCall(address, bytes calldata, bytes calldata) external;
    function clearMockedCalls() external;
}

/// Second external audit (t346) #6: a verifier draw over an empty pool divided by zero, so assignVerifier reverted until the
/// seed expired. It must find nobody and let the dispute run its normal course (redraw, then the 50/50 split).
contract AuditT346Test is AttackTest {
    VmMock constant mock = VmMock(address(uint160(uint256(keccak256("hevm cheat code")))));

    function test_t346_draw_from_empty_pool_returns_nobody() public view {
        address[4] memory ex;
        for (uint256 i = 0; i < 50; i++) {
            assertTrue(reg.drawVerifier(keccak256(abi.encode(i)), 0, CAP_CPU, ex, T, 0) == address(0), "n == 0 draws nobody");
        }
    }

    function test_t346_draw_still_finds_the_only_other_verifier() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _age();
        address[4] memory ex = [buyer, provider, address(0), address(0)];
        assertTrue(reg.drawVerifier(keccak256("s"), reg.poolSize(), CAP_CPU, ex, T, 1) == honest, "non-empty pool unchanged");
    }

    function test_t346_dispute_seeded_over_an_empty_pool_splits_without_reverting() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _age();
        uint256 id = _job(2e6, CAP_CPU);
        _commit(id);
        mock.mockCall(address(reg), abi.encodeWithSelector(reg.poolSize.selector), abi.encode(uint256(0)));
        vm.prank(buyer);
        esc.challenge(id);
        mock.clearMockedCalls();
        (,,,,,, uint32 poolN,) = esc.challenges(id);
        assertEq(uint256(poolN), 0, "seeded over an empty pool");
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 p0 = usdc.balanceOf(provider);
        uint256 bn = block.number;
        for (uint256 i = 0; i < 60 && _status(id) == EscrowBase.JobStatus.Challenged; i++) {
            vm.roll(++bn);
            esc.assignVerifier(id); // used to revert here: division by zero
            assertTrue(_verifierOf(id) == address(0), "nobody to assign");
            T += 1 hours;
            vm.warp(T);
        }
        assertTrue(_status(id) != EscrowBase.JobStatus.Challenged, "the dispute settles");
        assertTrue(usdc.balanceOf(buyer) >= b0 + 1e6 - 1e5, "the buyer gets about half back");
        assertTrue(usdc.balanceOf(provider) <= p0 + 1e6, "the provider is not paid in full for a job nobody could judge");
    }
}
