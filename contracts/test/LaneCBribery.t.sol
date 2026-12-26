// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Lane C (fix plan 2026-12-12), batch 2, C-01: verifier bribery (p + epsilon) on dispute and 2-of-3 appeal verdicts.
// No contract change: this measures, on the real contracts, what a bribed verifier gains and loses, and checks the
// launch parameters (per-job cap, D1 guard) against it. A Briber contract pays a verifier only if the escrow records
// the bought verdict (a credible on-chain bribe).
import {ContractBatchTest} from "./ContractBatch.t.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {JobEscrow} from "../src/JobEscrow.sol";

contract Briber {
    MockUSDC immutable usdc;
    JobEscrow immutable esc;
    mapping(uint256 => mapping(address => uint256)) public offer;

    constructor(MockUSDC u, JobEscrow e) {
        usdc = u;
        esc = e;
    }

    function bribe(uint256 id, address v, uint256 amount) external {
        offer[id][v] = amount;
    }

    /// Pays V1 once the escrow has recorded its "provider wrong" verdict on job id.
    function claim(uint256 id) external {
        (address v, , bool pc) = esc.verdicts(id);
        require(v == msg.sender && !pc, "verdict not bought");
        uint256 a = offer[id][msg.sender];
        offer[id][msg.sender] = 0;
        usdc.transfer(msg.sender, a);
    }

    /// Pays an appeal verifier that sided with V1 (appeal stage 2 agreement).
    function claimAppeal(uint256 id, address v, uint256 a) external {
        require(msg.sender == v && offer[id][v] == a, "no offer");
        offer[id][v] = 0;
        usdc.transfer(v, a);
    }
}

contract LaneCBriberyTest is ContractBatchTest {
    uint256 constant A = 20e6;
    Briber briber;

    function _bribed(uint256 bribeAmt) internal returns (uint256 id, address v1) {
        briber = new Briber(usdc, esc);
        usdc.mint(address(briber), 100e6);
        id = _job(A, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("honest result"));
        vm.prank(buyer);
        esc.challenge(id);
        v1 = _assign(id);
        briber.bribe(id, v1, bribeAmt);
        vm.prank(v1);
        esc.submitVerdict(id, false, bytes32(0)); // the bought verdict
        vm.prank(v1);
        briber.claim(id);
    }

    /// Bribed V1, provider appeals, honest V2 and V3 overturn: V1 keeps fee + bribe but loses its cover (2.2A).
    /// Then the launch table: for an attacker share of V2/V3 <= 30% and the provider auto-appealing (q = 95%),
    /// no bribe up to A makes the false verdict worth more to V1 than ruling honestly.
    function test_C01_bribed_first_verifier_loses_more_than_any_bribe_up_to_A() public {
        _three();
        uint256 v1s0;
        (uint256 id, address v1) = _bribed(A / 2);
        v1s0 = reg.stakeOf(v1);
        uint256 v1b0 = usdc.balanceOf(v1); // after fee + bribe
        _appeal(provider, id);
        address v2 = _drawAppeal(id);
        vm.prank(v2);
        appeals.submitVerdict(id, true, bytes32(0));
        address v3 = _drawAppeal(id);
        vm.prank(v3);
        appeals.submitVerdict(id, true, bytes32(0));
        uint256 cover = v1s0 - reg.stakeOf(v1);
        uint256 fee = esc.verifierFee(2e6);
        assertEq(cover, 2 * A + 2 * 2e6, "slashed the whole cover (2A + 2b)");
        assertEq(usdc.balanceOf(v1), v1b0, "nothing more for V1");
        // V1's result vs ruling honestly (fee either way): bribe - cover
        assertTrue(A / 2 + fee < cover + fee, "caught: the bribe never covers the slash");
        // expected value over the draw of V2 / V3 (closed form from the measured cover and fee)
        uint256 q = 95; // % provider auto-appeals
        for (uint256 p = 10; p <= 30; p += 10) {
            uint256 caughtPpm = (q * (100 - p) * (100 - p)); // q * (1-p)^2 in 1e-6
            uint256 expectedSlash = (cover * caughtPpm) / 1e6;
            for (uint256 b = A / 4; b <= A; b += A / 4) {
                assertTrue(b < expectedSlash, "C-01: a bribe <= A pays V1 at attacker share <= 30%");
            }
        }
    }

    /// The p + epsilon panel bribe without the guard: V1 and V2 both bought, V2 agrees, the appeal closes at once and
    /// nobody is slashed. With the D1 guard on, the arbiter overturns inside the window and BOTH covers are slashed,
    /// so a panel bribe has to cover 2 x 2.2A > A: never worth it under the per-job cap.
    function test_C01_panel_bribe_beats_the_2of3_but_not_the_guard() public {
        _three();
        (uint256 id, address v1) = _bribed(1e6);
        _appeal(provider, id);
        address v2 = _drawAppeal(id);
        briber.bribe(id, v2, 1e6);
        uint256 s1 = reg.stakeOf(v1);
        uint256 s2 = reg.stakeOf(v2);
        vm.prank(v2);
        appeals.submitVerdict(id, false, bytes32(0)); // bought agreement
        vm.prank(v2);
        briber.claimAppeal(id, v2, 1e6);
        assertEq(reg.stakeOf(v1), s1, "no guard: V1 keeps its stake");
        assertEq(reg.stakeOf(v2), s2, "no guard: V2 keeps its stake");
        // same attack with the D1 launch guard
        vm.prank(owner);
        esc.setArbiter(address(0xA4B));
        vm.prank(address(0xA4B));
        (bool ok,) = address(appeals).call(abi.encodeWithSignature("arbitrate(uint256,bool)", id, true));
        assertTrue(ok, "D1 guard overturns the bought agreement inside the window");
        assertEq(s1 - reg.stakeOf(v1), 44e6, "V1 slashed 2.2A");
        assertEq(s2 - reg.stakeOf(v2), 44e6, "V2 slashed 2.2A");
    }
}
