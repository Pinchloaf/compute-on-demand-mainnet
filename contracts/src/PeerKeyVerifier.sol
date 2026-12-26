// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ed25519} from "./lib/Ed25519.sol";

/// @title PeerKeyVerifier - Ed25519 signature check for libp2p peer keys (RT4-01).
/// @notice ProviderRegistry deploys one in its constructor. A provider proves it holds the private key of its libp2p peer id
/// by signing the 32-byte bind message; the registry only then lets that peer id resolve to the provider's wallet ahead of
/// an unproven claim. Pure; no state.
/// AUDIT-2 A2-13: keys (and R) that are small-order points or non-canonical encodings (y >= p) are rejected before the
/// curve check, so the identity key cannot "verify" every message.
contract PeerKeyVerifier {
    uint256 internal constant P = 2 ** 255 - 19;

    function verify(bytes32 k, bytes32 r, bytes32 s, bytes32 m) external pure returns (bool) {
        if (!_okPoint(k) || !_okPoint(r)) return false;
        return Ed25519.verify(k, r, s, abi.encodePacked(m));
    }

    /// @dev y of a little-endian Ed25519 point encoding (sign bit cleared) must be canonical and not one of the 8 torsion points.
    function _okPoint(bytes32 enc) internal pure returns (bool) {
        uint256 y;
        for (uint256 i; i < 32; ++i) y |= uint256(uint8(enc[i])) << (8 * i);
        y &= (1 << 255) - 1;
        if (y >= P) return false;
        return y != 0 && y != 1 && y != P - 1 && y != 0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7
            && y != 0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826;
    }
}
