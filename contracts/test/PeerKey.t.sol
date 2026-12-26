// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PeerKeyVerifier} from "../src/PeerKeyVerifier.sol";

contract PeerKeyVerifierTest {
    function test_ed25519_vector() public {
        PeerKeyVerifier v = new PeerKeyVerifier();
        bytes32 k = 0xc4c44b754a472389e43a5e30f3d1cdc7fbd8665f22fa88cf1e2233149fd83d81;
        bytes32 r = 0x641f46785dbdbb4d8938f48a939af94a72a06ed8ce4c74fbf5f1196d3494d24a;
        bytes32 s = 0xa55286b0c46b2ea0e4030705060fa3afb8bcdda1a368373d416f4ff3a1fc9105;
        bytes32 m = 0x331ca60dc312378652f4ddefb84b10718c1016888af2bd082b1b48b4770bdc15;
        uint256 g = gasleft();
        require(v.verify(k, r, s, m), "valid signature rejected");
        g -= gasleft();
        require(g < 3_000_000, "too much gas");
        require(!v.verify(k, r, s, bytes32(uint256(m) ^ 1)), "wrong message accepted");
        require(!v.verify(k, s, r, m), "swapped r/s accepted");
    }
}
