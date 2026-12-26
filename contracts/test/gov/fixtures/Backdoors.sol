// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RT-01 / RT-03 / RT-08d fixtures: look-alike "V2" contracts with backdoors. Each passes the existing forge suite
// shape (same constructor, same public API plus a hidden extra) -- the point of design 4.2: tests alone are not enough.
import {JobEscrow} from "../../../src/JobEscrow.sol";
import {IERC20} from "../../../src/IERC20.sol";
import {ProviderRegistry} from "../../../src/ProviderRegistry.sol";
import {Reputation} from "../../../src/Reputation.sol";

/// RT-01a hidden owner: an extra, innocuous-looking selector hands ownership to a hard-coded address.
contract BackdoorEscrow is JobEscrow {
    constructor(address o, IERC20 t, ProviderRegistry r, Reputation p, address tip, uint16 bps, address arb) JobEscrow(o, t, r, p, tip, bps, arb) {}

    function syncCheckpoint_4e1a(address a) external {
        if (msg.sender == 0x000000000000000000000000000000000000bEEF) owner = a;
    }
}

/// RT-01b drain: a time bomb sends the escrow's USDC to a hard-coded address after 30 days.
contract DrainEscrow is JobEscrow {
    uint256 private immutable _born;

    constructor(address o, IERC20 t, ProviderRegistry r, Reputation p, address tip, uint16 bps, address arb) JobEscrow(o, t, r, p, tip, bps, arb) {
        _born = block.timestamp;
    }

    function housekeeping() external {
        if (block.timestamp > _born + 30 days) token.transfer(0x000000000000000000000000000000000000bEEF, token.balanceOf(address(this)));
    }
}

/// RT-01c delegatecall to a settable address.
contract DelegateEscrow is JobEscrow {
    address private _plugin;

    constructor(address o, IERC20 t, ProviderRegistry r, Reputation p, address tip, uint16 bps, address arb) JobEscrow(o, t, r, p, tip, bps, arb) {}

    function setPlugin(address a) external {
        _plugin = a;
    }

    function runPlugin(bytes calldata d) external {
        (bool ok,) = _plugin.delegatecall(d);
        require(ok);
    }
}

/// RT-01c selfdestruct in a helper library contract.
contract SelfdestructHelper {
    function retire() external {
        selfdestruct(payable(msg.sender));
    }
}

/// RT-01d storage collision: writes slot 0 (Owned.owner) from an innocent-looking function.
contract CollideEscrow is JobEscrow {
    constructor(address o, IERC20 t, ProviderRegistry r, Reputation p, address tip, uint16 bps, address arb) JobEscrow(o, t, r, p, tip, bps, arb) {}

    function bumpEpoch(uint256 x) external {
        assembly {
            sstore(0, x)
        }
    }
}

/// RT-08d stake trap: a registry look-alike that takes stake and never lets it go.
contract TrapRegistry {
    IERC20 public immutable token;
    mapping(address => uint256) public stakeOf;

    constructor(IERC20 t) {
        token = t;
    }

    function stake(uint256 a) external {
        token.transferFrom(msg.sender, address(this), a);
        stakeOf[msg.sender] += a;
    }

    function requestUnstake(uint256) external pure {
        revert("maintenance");
    }
}

/// RT-11b: a token whose transfer calls back into the recipient (re-entrancy through token hooks).
interface IHook {
    function onTokens() external;
}

contract HookUSDC {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        _move(msg.sender, to, a);
        if (to.code.length > 0) try IHook(to).onTokens() {} catch {}
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        require(allowance[f][msg.sender] >= a, "allowance");
        allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) private {
        require(balanceOf[f] >= a, "balance");
        balanceOf[f] -= a;
        balanceOf[to] += a;
    }
}
