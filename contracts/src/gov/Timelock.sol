// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Timelock - the only executor of governance actions (lane G).
/// @notice Owns ParamRegistry and ReleaseRegistry. Executes only queued batches whose delay has passed, and only
/// (target, selector) pairs from an allowlist fixed at construction: there is no generic call, no setter for the
/// allowlist, the delay floor or the governor (GT-9). A failing action reverts the whole batch (atomic).
contract Timelock {
    address public immutable governor;
    uint256 public immutable minDelay; // hard floor under every tier (profile constant)
    uint256 public constant ACTION_GAS = 3_000_000; // RT-10b: a gas-bomb action cannot eat the block

    mapping(address => mapping(bytes4 => bool)) public allowed;
    mapping(bytes32 => uint256) public eta; // proposal id => earliest execution time (0 = not queued)
    mapping(bytes32 => bytes32) public batchHash;
    bool private _busy;

    event Queued(bytes32 indexed id, uint256 eta, bytes32 batchHash);
    event Canceled(bytes32 indexed id);
    event Executed(bytes32 indexed id);

    constructor(address governor_, uint256 minDelay_, address[] memory targets, bytes4[] memory selectors) {
        require(governor_ != address(0) && minDelay_ >= 5 minutes && targets.length == selectors.length, "timelock");
        governor = governor_;
        minDelay = minDelay_;
        for (uint256 i; i < targets.length; ++i) allowed[targets[i]][selectors[i]] = true;
    }

    modifier onlyGovernor() {
        require(msg.sender == governor, "not governor");
        _;
    }

    function queue(bytes32 id, uint256 delay, bytes32 h) external onlyGovernor {
        _delayGate(delay);
        require(eta[id] == 0, "queued");
        eta[id] = block.timestamp + delay;
        batchHash[id] = h;
        emit Queued(id, eta[id], h);
    }

    /// @dev Hard delay floor (profile constant), independent of the Governor's tiers.
    function _delayGate(uint256 delay) internal view virtual {
        require(delay >= minDelay, "delay below floor");
    }

    /// @dev RT-07b layer 2: the Timelock re-checks the eta itself.
    function _readyGate(uint256 e) internal view virtual {
        require(e != 0 && block.timestamp >= e, "not ready");
    }

    /// @dev RT-07d/RT-11b: only allowlisted (target, selector) pairs, no generic call.
    function _allowed(address t, bytes4 sel) internal view virtual returns (bool) {
        return allowed[t][sel];
    }

    function _gasCap() internal view virtual returns (uint256) {
        return ACTION_GAS;
    }

    function cancel(bytes32 id) external onlyGovernor {
        delete eta[id];
        delete batchHash[id];
        emit Canceled(id);
    }

    function execute(bytes32 id, address[] calldata targets, bytes[] calldata datas) external onlyGovernor {
        require(!_busy, "reentrant");
        _readyGate(eta[id]);
        require(keccak256(abi.encode(targets, datas)) == batchHash[id], "batch mismatch");
        _busy = true;
        delete eta[id];
        delete batchHash[id];
        for (uint256 i; i < targets.length; ++i) {
            require(datas[i].length >= 4 && _allowed(targets[i], bytes4(datas[i][:4])), "action not allowed");
            // RT1-14: every action gets its full gas cap or the whole call reverts as "low gas" (never a failed action)
            require(gasleft() > ACTION_GAS + ACTION_GAS / 63 + 20_000, "timelock: low gas");
            (bool ok, bytes memory r) = targets[i].call{gas: _gasCap()}(datas[i]);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(r, 32), mload(r))
                }
            }
        }
        _busy = false;
        emit Executed(id);
    }
}
