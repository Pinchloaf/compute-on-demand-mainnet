// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-2 deploy-ordering PoC. Flipped by redteam-fixes-2: asserts the attack is BLOCKED.
import "../gov/GovBase.sol";

contract Audit2DeployTest is GovBase {
    address legacyPauser = address(0x9A05E);

    /// Same stack as GovBase, but the core set was deployed with `cod deploy --pauser ADDR` (chain.js deployAll) before
    /// governance took it over - the launch plan's emergency key.
    function setUp() public override {
        T = 1_700_000_000;
        vm.warp(T);
        vm.roll(100);
        buyer = vm.addr(buyerKey);
        usdc = new MockUSDC();
        snap = new StakeSnapshot();
        v1 = _deployV1();
        v1.esc.setPauser(legacyPauser);
        v1.reg.setPauser(legacyPauser);
        _deployGov(address(snap));
        _people(v1);
        _age(3 hours);
    }

    /// A2-11 BLOCKED: ParamRegistry.adopt clears the core contracts' pauser, so the legacy key cannot pause after the hand-over,
    /// and governance still has no way to set a pauser (setPauser is not governable). A2-17: no bootstrap admin is left.
    function test_A2_11_legacy_pauser_cleared_on_adopt_BLOCKED() public {
        assertTrue(v1.esc.owner() == address(pr) && v1.reg.owner() == address(pr), "governance owns the set");
        assertTrue(v1.esc.pauser() == address(0) && v1.reg.pauser() == address(0), "legacy pauser cleared");
        vm.startPrank(legacyPauser);
        vm.expectRevert(bytes("not owner/pauser"));
        v1.esc.setPaused(true);
        vm.expectRevert(bytes("not owner/pauser"));
        v1.reg.setPaused(true);
        vm.stopPrank();
        (address[] memory ts, bytes[] memory ds) = _one(address(v1.esc), abi.encodeWithSignature("setPauser(address)", address(0xBAD)));
        usdc.mint(voters[6], 100e6);
        vm.startPrank(voters[6]);
        usdc.approve(address(gov), 100e6);
        vm.expectRevert(bytes("target not governable"));
        gov.propose(ts, ds, bytes32(0));
        vm.stopPrank();
        assertTrue(gov.admin() == address(0) && pr.admin() == address(0) && rr.admin() == address(0) && book.admin() == address(0) && snap.admin() == address(0), "A2-17: no admin left");
    }
}
