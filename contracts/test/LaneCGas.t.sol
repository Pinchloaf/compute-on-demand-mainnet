// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Lane C (fix plan 2026-12-12), batch 2, C-19: gas of the verifier-pool iteration (drawVerifier / hasVerifiers and the
// escrow paths that call them) at pools of 50, 200, 500 and 1000 wallets, worst case (every slot fully checked and
// rejected). Pass: under 10M gas at every size (the registry samples 32 slots and scans at most 256).
import {Base} from "./Base.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC20} from "../src/IERC20.sol";
import {ProviderRegistry} from "../src/ProviderRegistry.sol";
import {Reputation} from "../src/Reputation.sol";
import {JobEscrow} from "../src/JobEscrow.sol";

contract LaneCGasTest is Base {
    event PoolGas(string what, uint256 pool, uint256 gasUsed);

    uint256 constant LIMIT = 10_000_000;
    uint8 constant CAP_CPU = 3;
    MockUSDC usdc;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    address owner = address(0xA11CE);
    address buyer = address(0xB0B);
    address provider = address(0xC0DE);
    uint256 T;

    function setUp() public {
        T = 1_700_000_000;
        vm.warp(T);
        vm.roll(100);
        usdc = new MockUSDC();
        reg = new ProviderRegistry(owner, IERC20(address(usdc)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, address(0x7177), 200, address(0));
        vm.startPrank(owner);
        reg.setParams(0, 7 days, address(esc));
        rep.setWriter(address(esc));
        reg.setVerifierParams(5e6, 1 days);
        vm.stopPrank();
    }

    function _fill(uint256 n) internal {
        for (uint256 i = 0; i < n; i++) {
            address w = address(uint160(0x100000 + i));
            usdc.mint(w, 5e6);
            vm.startPrank(w);
            usdc.approve(address(reg), 5e6);
            reg.register(abi.encodePacked(uint32(0x100000 + i)), "", 5e6, uint256(1) << CAP_CPU);
            vm.stopPrank();
        }
        T += 1 days + 1;
        vm.warp(T);
        vm.roll(vm.getBlockNumber() + 5);
    }

    function _measure(uint256 n) internal {
        _fill(n);
        address[4] memory ex = [buyer, provider, address(0), address(0)];
        // worst case: every candidate passes the cheap checks and fails on free stake (minFree above any stake)
        uint256 g = gasleft();
        address w = reg.drawVerifier(keccak256(abi.encode(n)), n, CAP_CPU, ex, T, type(uint128).max);
        uint256 used = g - gasleft();
        assertTrue(w == address(0), "nobody qualifies");
        emit PoolGas("drawVerifier", n, used);
        assertTrue(used < LIMIT, "C-19: drawVerifier above 10M gas");
        g = gasleft();
        bool ok = reg.hasVerifiers(CAP_CPU, ex, T, type(uint128).max, 15);
        used = g - gasleft();
        // beyond 256 slots the count is optimistic by design (live count minus the scanned slots), so only check below
        if (n <= 256) assertTrue(!ok, "none");
        emit PoolGas("hasVerifiers", n, used);
        assertTrue(used < LIMIT, "C-19: hasVerifiers above 10M gas");
        // escrow view used by the node and by createJob
        g = gasleft();
        esc.verifierAvailable(CAP_CPU, buyer, provider);
        used = g - gasleft();
        emit PoolGas("verifierAvailable", n, used);
        assertTrue(used < LIMIT, "C-19: verifierAvailable above 10M gas");
    }

    function test_C19_pool_gas_50() public { _measure(50); }
    function test_C19_pool_gas_200() public { _measure(200); }
    function test_C19_pool_gas_500() public { _measure(500); }
    function test_C19_pool_gas_1000() public { _measure(1000); }
}
