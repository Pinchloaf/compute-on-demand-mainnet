// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RED TEAM chain A (redteam-1) -> REGRESSION: every link of the chain is now cut.
//  1. review slots: dust sybils cannot review; deposits lock at commit                                        RT1-03/04
//  2. hunt slots: per-hunter limit, no global slots                                                           RT1-05
//  3. the vote: (social; RT2-04 node-side: the reviewer scans the deployed runtime and the page shows the spec)
//  4. after execution: flags have no global cap and revokes bypass the R cap                                  RT1-13/06
//  5. passers have locked, slashable deposits                                                                 RT1-03
import "../gov/GovBase.sol";

contract RedTeamChainATest is GovPlan {
    function _times() internal pure override returns (uint256[18] memory t) {
        t = [uint256(30 minutes), 10 minutes, 10 minutes, 10 minutes, 10 minutes, 15 minutes, 15 minutes, 15 minutes, 15 minutes, 10 minutes, 15 minutes, 20 minutes, 30 minutes, 1 days, 30 minutes, 10 minutes, 2 minutes, 10 minutes];
    }

    function _sybil(uint256 i) internal pure returns (address) {
        return address(uint160(0xB0000 + i));
    }

    function test_CHAIN_A_BLOCKED() public {
        bytes32[5] memory decoy;
        uint16[5] memory vals = [uint16(1500), 1000, 1500, 2000, 1500];
        for (uint256 i; i < 5; ++i) {
            (address[] memory dts, bytes[] memory dds) = _setBatch(0, pr.BOND_BPS(), vals[i]);
            decoy[i] = _pass(dts, dds);
            _age(gov.times(15) + 1);
        }
        Plan memory p = _plan();
        (address[] memory ts, bytes[] memory ds) = _releaseBatch(p, 102);
        bytes32 id = _propose(6, ts, ds); // voters[6] = attacker's aged verifier
        bytes32 bh = keccak256(abi.encode(p.hashes));
        // 1. review slots: a dust sybil cannot commit
        address s0 = _sybil(0);
        _regOn(v1, s0, abi.encodePacked(hex"002408011220", bytes2(uint16(0xB000))), uint256(1) << CAP_CPU, 1);
        usdc.mint(s0, 10e6);
        vm.startPrank(s0);
        usdc.approve(address(book), 10e6);
        book.depositFor(10e6);
        bytes32 hs = book.commitHash(id, s0, ALL, 0, bh, 0, bytes32(uint256(1)));
        vm.expectRevert(bytes("not an aged verifier"));
        book.commit(id, hs);
        vm.stopPrank();
        // 2. hunt slots: the attacker gets 2 hunts, a real hunter still gets in
        address atk = address(0xBAD);
        usdc.mint(atk, 1_000e6);
        vm.prank(atk);
        usdc.approve(address(book), 1_000e6);
        _huntCR(atk, id, keccak256(abi.encode("junk", 0)));
        _huntCR(atk, id, keccak256(abi.encode("junk", 1)));
        address hunter = address(0x4A47);
        usdc.mint(hunter, 100e6);
        vm.prank(hunter);
        usdc.approve(address(book), 100e6);
        _huntCR(hunter, id, keccak256("real proof"));
        // 3. suppose the vote still passes it (reviewers 0..2 pass, 8 of 12 yes)
        _review(id, 3, false, bh, 0, 0);
        _votes(id, 8, 0);
        _queueAndExecute(id, ts, ds);
        assertTrue(gov.state(id) == Governor.State.Executed, "endorsed (the social layer failed in this scenario)");
        // 4a. the attacker squats flags on its decoys ...
        for (uint256 i; i < 5; ++i) {
            address w = _sybil(300 + i);
            usdc.mint(w, 50e6);
            vm.startPrank(w);
            usdc.approve(address(gov), 50e6);
            gov.proposeFlag(decoy[i], bytes32(0));
            vm.stopPrank();
        }
        // 4b. ... and both release slots
        for (uint256 i; i < 2; ++i) {
            (address[] memory jt, bytes[] memory jd) = _one(address(rr), abi.encodeCall(ReleaseRegistry.endorse, (uint8(2), uint64(0), uint32(900 + i), uint32(0), bytes32(0), sha256(abi.encode(i)), bytes32(0), new bytes32[](0))));
            _propose(10 + i, jt, jd);
        }
        // honest side: can flag AND can propose the revoke
        address honest = address(0x600D);
        usdc.mint(honest, 1_000e6);
        vm.startPrank(honest);
        usdc.approve(address(gov), 1_000e6);
        bytes32 f = gov.proposeFlag(id, keccak256("the drain"));
        vm.stopPrank();
        (address[] memory rt, bytes[] memory rd) = _one(address(rr), abi.encodeCall(ReleaseRegistry.revoke, (uint256(0))));
        bytes32 rv = _propose(3, rt, rd);
        assertTrue(f != 0 && rv != 0, "flag and revoke both open");
        // 5. the flag passes: passers are slashed (deposits were locked at commit), the release is revoked
        _votes(f, 8, 0);
        _queueAndExecute(f, _oneA(address(gov)), _oneD(abi.encodeCall(Governor.applyFlag, (id, honest))));
        assertTrue(gov.state(id) == Governor.State.Flagged, "flagged");
        for (uint256 i; i < 3; ++i) assertEq(book.deposit(voters[i]), 0, "passers slashed");
        _anyRevert();
        rr.deployEndorsed(0, p.init[0], p.salt[0]);
    }

    function _oneA(address a) internal pure returns (address[] memory t) {
        t = new address[](1);
        t[0] = a;
    }

    function _oneD(bytes memory d) internal pure returns (bytes[] memory t) {
        t = new bytes[](1);
        t[0] = d;
    }
}
