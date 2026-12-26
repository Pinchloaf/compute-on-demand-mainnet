// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RED TEAM round 4 (redteam-1). Regression tests: each keeps the attack steps and PASSES when the attack is BLOCKED.

interface VmDeploy {
    function deployCode(string calldata) external returns (address);
}
import "../gov/GovBase.sol";

contract RedTeam4Test is GovPlan {
    address attacker = address(0xBAD);

    // =========================================================== RT4-01 -> REGRESSION
    /// register() binds any peerId to the caller with no proof that the caller holds the libp2p key. Peer ids are public
    /// (DHT / gossip). With minStake 0 the attacker pre-registers known peer ids (e.g. every provider during a V2 migration,
    /// where everyone must register again). Now the real key holder proves possession (Ed25519 signature over
    /// peerBindMessage(wallet), checked by PeerKeyVerifier) and evicts the unproven squatter; a proven binding cannot be
    /// squatted at all.
    bytes32 constant VICTIM_PK = 0x5978072fa64193949e72ddf7555befe81b94af6b62eae564e68310334110b067;
    bytes32 constant SIG_R = 0xc7bdf3576ad4e4ce2afec8afdced85ffb386c619c1a5a57c5f1b4fdc1c7d31f9;
    bytes32 constant SIG_S = 0x68cfd9aa2ef122c711bcc7ab2985a95e848801599c96ef809c80d02e77587c0e; // test-only key, signed over peerBindMessage(0x7177) for this fixture's registry

    function _verifier() internal returns (address v) {
        v = VmDeploy(address(uint160(uint256(keccak256("hevm cheat code"))))).deployCode("PeerKeyVerifier.sol:PeerKeyVerifier");
        vm.prank(v1.reg.owner());
        v1.reg.setPeerVerifier(v);
    }

    function test_RT4_01_peerId_squatting_BLOCKED() public {
        _verifier();
        address victim = address(0x7177);
        bytes memory victimPeer = abi.encodePacked(bytes6(0x002408011220), VICTIM_PK);
        vm.prank(attacker);
        v1.reg.register(victimPeer, "", 0, uint256(1) << CAP_CPU); // stake 0: only gas
        assertTrue(v1.reg.walletForPeer(victimPeer) == attacker, "squat recorded (unproven)");
        // the attacker cannot prove the key: a signature for the victim's wallet does not verify for the attacker
        vm.prank(attacker);
        vm.expectRevert(bytes("bad peer signature"));
        v1.reg.bindPeer(victimPeer, SIG_R, SIG_S);
        // the key holder proves possession, evicts the squatter and registers
        usdc.mint(victim, 10e6);
        vm.startPrank(victim);
        v1.reg.bindPeer(victimPeer, SIG_R, SIG_S);
        usdc.approve(address(v1.reg), 10e6);
        v1.reg.register(victimPeer, "", 10e6, uint256(1) << CAP_CPU);
        vm.stopPrank();
        assertTrue(v1.reg.walletForPeer(victimPeer) == victim && v1.reg.peerProven(keccak256(victimPeer)), "peer id resolves to the key holder");
        // a proven binding cannot be squatted again
        vm.prank(attacker);
        vm.expectRevert(bytes("peerId used by another wallet"));
        v1.reg.updatePeer(victimPeer, "", uint256(1) << CAP_CPU);
    }

    // =========================================================== RT4-02 -> REGRESSION
    /// A wired registry floods a victim's checkpoints (65 records in 130 s) to push it past MAX_SCAN. Records are now
    /// coalesced per BUCKET (lowest value kept), so the victim's aged weight is untouched; power a registry "mints" for a
    /// fresh wallet is worth nothing until it has aged (and stays capped at 100 USDC per wallet in the Governor).
    function test_RT4_02_registry_record_flood_BLOCKED() public {
        StakeSnapshot s = new StakeSnapshot();
        s.bootstrap(address(this), address(0xAA), address(0xBB)); // this test = the (malicious) registry
        address victim = address(0x7177);
        s.record(victim, 50e6);
        uint256 t = T + 1 days;
        vm.warp(t);
        uint256 t0 = t;
        for (uint256 i; i < 65; ++i) {
            t += 2;
            vm.warp(t);
            s.record(victim, 50e6 + (i % 2));
        }
        assertEq(s.minStakeOver(victim, t0 - 12 hours, t), 50e6, "victim's voting weight intact");
        for (uint256 i; i < 400; ++i) { // a year-long flood still cannot overflow the scan of a 7-day window
            t += 3 hours;
            vm.warp(t);
            s.record(victim, 50e6 + (i % 2));
        }
        assertEq(s.minStakeOver(victim, t - 7 days, t), 50e6, "7-day window weight intact after 400 more records");
        s.record(attacker, 100e6);
        assertEq(s.minStakeOver(attacker, t - 10 minutes, t), 0, "minted stake has no aged weight");
    }
}
