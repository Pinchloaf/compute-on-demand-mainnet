// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Minimal cheatcode interface (no forge-std dependency).
interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function expectRevert(bytes calldata) external;
    function roll(uint256) external;
    function chainId(uint256) external;
    function prevrandao(bytes32) external;
    function getBlockNumber() external view returns (uint256);
    function getBlockTimestamp() external view returns (uint256);
    function expectEmit(bool, bool, bool, bool, address) external;
    function recordLogs() external;
}

abstract contract Base {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function assertEq(uint256 a, uint256 b, string memory m) internal pure {
        if (a != b) revert(string.concat(m, ": ", _s(a), " != ", _s(b)));
    }

    function assertTrue(bool c, string memory m) internal pure {
        require(c, m);
    }

    function fail(string memory m) internal pure {
        revert(m);
    }

    function _s(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        bytes memory b;
        while (v > 0) {
            b = abi.encodePacked(bytes1(uint8(48 + (v % 10))), b);
            v /= 10;
        }
        return string(b);
    }
}
