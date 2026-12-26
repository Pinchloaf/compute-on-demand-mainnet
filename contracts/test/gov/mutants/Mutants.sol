// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Mutation check (design 9.1 / 11.2-3): each contract below is the hardened contract with exactly ONE defence
// removed. The matching red-team PoC must succeed on its mutant (or, for defences stacked in two layers, on the
// mutant that removes both layers while a single-layer mutant is still stopped by the other layer).
import {IERC20} from "../../../src/IERC20.sol";
import {Governor} from "../../../src/gov/Governor.sol";
import {Timelock} from "../../../src/gov/Timelock.sol";
import {ParamRegistry} from "../../../src/gov/ParamRegistry.sol";
import {ReleaseRegistry} from "../../../src/gov/ReleaseRegistry.sol";
import {ReviewerBook} from "../../../src/gov/ReviewerBook.sol";
import {GovTypes} from "../../../src/gov/IGovCore.sol";

abstract contract GovM is Governor {
    constructor(IERC20 t, bool tn, address g, uint256 life, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_)
        Governor(t, tn, g, life, b, f, tm, tip_)
    {}
}

/// M-AGE: weight = stake at the snapshot (no continuous stake age).
contract GovNoAge is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function weightAt(address w, uint256 snap) public view override returns (uint256 v) {
        v = snapshot.minStakeOver(w, snap, snap);
        if (v > POWER_CAP) v = POWER_CAP;
    }
}

/// M-SNAPSHOT+AGE: weight = stake right now (a flash stake counts).
contract GovNoSnapshot is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function weightAt(address w, uint256) public view override returns (uint256) {
        return snapshot.stakeOf(w);
    }
}

/// M-CAP: no 100 USDC power cap per wallet.
contract GovNoCap is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function weightAt(address w, uint256 snap) public view override returns (uint256) {
        uint256 age = times[GovTypes.STAKE_AGE];
        return snap < age ? 0 : snapshot.minStakeOver(w, snap - age, snap);
    }
}

/// M-LOCK: yes votes do not lock stake.
contract GovNoLock is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _lockYes(address, bytes32) internal override {}
}

/// M-WALLETS: no minimum number of distinct voting wallets.
contract GovNoWalletMin is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _passed(Proposal storage p, bytes32) internal view override returns (bool) {
        uint256 f = p.forV;
        uint256 a = p.againstV;
        return f > 0 && f * 2 > f + a && (f + a + p.abstainV) * 10_000 >= snapshot.totalAt(p.snap) * 1000;
    }
}

/// M-STRICT: a Challenged proposal keeps its own class thresholds.
contract GovNoChallenge is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _passed(Proposal storage p, bytes32) internal view override returns (bool) {
        uint256 f = p.forV;
        uint256 a = p.againstV;
        uint256 turnout = f + a + p.abstainV;
        uint256 total = snapshot.totalAt(p.snap);
        if (f == 0) return false;
        if (p.cls == GovTypes.S) return f * 2 > f + a && turnout * 10_000 >= total * 1000 && p.voters >= 5;
        if (p.cls == GovTypes.G) return f * 4 >= (f + a) * 3 && turnout * 10_000 >= total * 3000 && p.voters >= 10;
        return f * 3 >= (f + a) * 2 && turnout * 10_000 >= total * 2000 && p.voters >= 7;
    }
}

/// M-SWING: no late-swing extension.
contract GovNoSwing is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _maybeExtend(Proposal storage, bytes32, bool, bool) internal override {}
}

/// M-TARGETS: any target / selector is accepted as a settings proposal (no class-by-target, no "not governable").
contract GovAnyTarget is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _classify(address, bytes calldata) internal pure override returns (uint8, uint8) {
        return (GovTypes.S, 0);
    }
}

/// M-REVIEW: no reviewer quorum before queue.
contract GovNoReview is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _reviewGate(bytes32) internal pure override returns (bool) {
        return true;
    }
}

/// M-ETA (layer 1 of 2): the Governor does not check the eta (the Timelock still does).
contract GovNoEta is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _etaGate(Proposal storage) internal pure override {}
}

/// M-EXPIRY: the guardian's veto does not expire.
contract GovNoGuardianExpiry is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _guardianGate() internal view override {
        require(msg.sender == guardian, "not guardian");
    }
}

/// M-BALLOT: ballot digest without proposal id, nonce, chain or governor (replayable).
contract GovWeakBallot is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _ballotDigest(bytes32, uint8 support, address voter, uint256) internal pure override returns (bytes32) {
        return keccak256(abi.encode(support, voter));
    }
}

/// M-SPAM: no open-proposal limits and no payload cooldown.
contract GovNoSpamLimits is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _openGate(uint8 cls) internal override {
        openCount[cls]++; // keep the counter balanced for _settle, but never refuse
        openCount[cls]--;
    }

    function _cooldownGate(bytes32) internal pure override {}
}

/// M-GRACE: queued batches never expire (a stale batch can be sprung later).
contract GovNoGrace is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function _grace() internal pure override returns (uint256) {
        return type(uint64).max;
    }
}

/// M-REENTRANCY (both layers): no guard and the bond is paid before it is marked paid.
contract GovReentrant is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    modifier nonReentrant() override {
        _;
    }

    function claimBond(bytes32 id) external override {
        Proposal storage p = _p[id];
        require(!p.bondPaid && _ended(id), "not claimable");
        (bool ok,) = address(token).call(abi.encodeCall(IERC20.transfer, (p.proposer, p.bond)));
        require(ok);
        p.bondPaid = true;
    }
}

/// M-NOGUARD (one layer): no re-entrancy guard; the bond is still marked paid before the transfer.
contract GovNoGuard is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    modifier nonReentrant() override {
        _;
    }
}

/// M-IMMUTABLE: a governed setter for the guardian exists (constants not immutable).
contract GovGuardianSetter is GovM {
    constructor(IERC20 t, bool tn, address g, uint256 l, uint256[3] memory b, uint256[2] memory f, uint256[18] memory tm, address tip_) GovM(t, tn, g, l, b, f, tm, tip_) {}

    function setGuardian(address g) external {
        require(msg.sender == address(timelock), "not timelock");
        guardian = g;
    }

    function _classify(address target, bytes calldata data) internal view override returns (uint8, uint8) {
        if (target == address(this) && bytes4(data[:4]) == this.setGuardian.selector) return (GovTypes.S, 0);
        return super._classify(target, data);
    }
}

// ------------------------------------------------------------------ Timelock mutants
contract TlAllowAll is Timelock {
    constructor(address g, uint256 d, address[] memory t, bytes4[] memory s) Timelock(g, d, t, s) {}

    function _allowed(address, bytes4) internal pure override returns (bool) {
        return true;
    }
}

contract TlNoReady is Timelock {
    constructor(address g, uint256 d, address[] memory t, bytes4[] memory s) Timelock(g, d, t, s) {}

    function _readyGate(uint256 e) internal pure override {
        require(e != 0, "not queued");
    }
}

contract TlNoGasCap is Timelock {
    constructor(address g, uint256 d, address[] memory t, bytes4[] memory s) Timelock(g, d, t, s) {}

    function _gasCap() internal view override returns (uint256) {
        return gasleft();
    }
}

// ------------------------------------------------------------------ ParamRegistry mutants
contract PrNoBounds is ParamRegistry {
    constructor() ParamRegistry(true) {}

    function _boundsGate(Rule memory, uint256) internal pure override {}
}

contract PrNoStep is ParamRegistry {
    constructor() ParamRegistry(true) {}

    function _stepGate(uint256, uint8, Rule memory, uint256, uint256) internal pure override {}
}

contract PrNoCross is ParamRegistry {
    constructor() ParamRegistry(true) {}

    function _cross(uint256) internal pure override {}
}

contract PrNoPauseExpiry is ParamRegistry {
    constructor() ParamRegistry(true) {}

    function _pauseMax() internal pure override returns (uint256) {
        return type(uint64).max;
    }
}

/// M-OWNERSHIP: ParamRegistry with a generic pass-through (the core contracts' owner can be told to call anything).
contract PrPassthrough is ParamRegistry {
    constructor() ParamRegistry(true) {}

    function exec(address t, bytes calldata d) external {
        require(msg.sender == timelock, "not timelock");
        (bool ok,) = t.call(d);
        require(ok, "exec");
    }
}

// ------------------------------------------------------------------ ReleaseRegistry mutants
contract RrNoInitCheck is ReleaseRegistry {
    function _initOk(Entry storage, bytes32) internal pure override returns (bool) {
        return true;
    }
}

contract RrRegister is ReleaseRegistry {
    mapping(address => bool) public registered;

    function register(address a) external {
        registered[a] = true;
    }

    function isUsable(address a) public view override returns (bool) {
        return registered[a] || super.isUsable(a);
    }
}

// ------------------------------------------------------------------ ReviewerBook mutants
contract BookNoBind is ReviewerBook {
    constructor(IERC20 t, uint256 m) ReviewerBook(t, m) {}

    function commitHash(bytes32 id, address, uint32 bits, uint8 family, bytes32 buildHash, bytes32 evidenceHash, bytes32 salt) public pure override returns (bytes32) {
        return keccak256(abi.encode(id, bits, family, buildHash, evidenceHash, salt));
    }
}

contract BookNoSlash is ReviewerBook {
    constructor(IERC20 t, uint256 m) ReviewerBook(t, m) {}

    function _slash(bytes32, address, address) internal override {}
}

contract BookNoQuorum is ReviewerBook {
    constructor(IERC20 t, uint256 m) ReviewerBook(t, m) {}

    function reviewOk(bytes32) external pure override returns (bool) {
        return true;
    }
}
