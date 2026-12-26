// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// G-10 demo proof: the escrow must stay solvent after a refund. Passes on the live JobEscrow, fails on a release whose
// refund path "rounds up" for big jobs. Written the way a hunter's model would write it; forge decides, not the model.
import {Base} from "../Base.sol";
import {MockUSDC} from "../../src/MockUSDC.sol";
import {IERC20} from "../../src/IERC20.sol";
import {ProviderRegistry} from "../../src/ProviderRegistry.sol";
import {Reputation} from "../../src/Reputation.sol";
import {JobEscrow} from "../../src/JobEscrow.sol";

contract HunterProof is Base {
    address constant TIP = 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3;
    MockUSDC usdc;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    address owner = address(0xA11CE);
    address buyerA = address(0xB0B1);
    address buyerB = address(0xB0B2);
    address provider = address(0xC0DE);

    function setUp() public {
        usdc = new MockUSDC();
        reg = new ProviderRegistry(owner, IERC20(address(usdc)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        vm.startPrank(owner);
        reg.setParams(10e6, 7 days, address(esc));
        rep.setWriter(address(esc));
        vm.stopPrank();
        usdc.mint(provider, 10e6);
        vm.startPrank(provider);
        usdc.approve(address(reg), 10e6);
        reg.register(hex"0024080112201234", "cpu", 10e6, 0xFF);
        vm.stopPrank();
        usdc.mint(buyerA, 40e6);
        usdc.mint(buyerB, 40e6);
        vm.prank(buyerA);
        usdc.approve(address(esc), type(uint256).max);
        vm.prank(buyerB);
        usdc.approve(address(esc), type(uint256).max);
    }

    /// Two buyers fund 20 USDC jobs; buyer A is refunded after the deadline; the escrow must still hold exactly buyer B's 20 USDC.
    function test_refundNeverPaysMoreThanTheJob() public {
        vm.prank(buyerA);
        uint256 a = esc.createJob(provider, 20e6, block.timestamp + 600, keccak256("a"), 3, false);
        vm.prank(buyerB);
        esc.createJob(provider, 20e6, block.timestamp + 600, keccak256("b"), 3, false);
        vm.warp(block.timestamp + 601);
        esc.refund(a);
        assertEq(usdc.balanceOf(buyerA), 40e6, "buyer A got back exactly what it put in");
        assertEq(usdc.balanceOf(address(esc)), 20e6, "buyer B's funds are intact");
    }
}
