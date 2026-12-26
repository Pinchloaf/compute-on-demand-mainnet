// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {JobEscrow} from "../JobEscrow.sol";
import {IERC20} from "../IERC20.sol";
import {ProviderRegistry} from "../ProviderRegistry.sol";
import {Reputation} from "../Reputation.sol";

/// @title JobEscrowV2 - lane G lifecycle fixture (LC-3/LC-5): the "code upgrade" endorsed through governance.
/// @notice One documented behavioural change from V1: the minimum challenge bond defaults to 0.02 USDC (V1: 0.01),
/// and the contract reports VERSION = 2. Deployed only through ReleaseRegistry.deployEndorsed.
contract JobEscrowV2 is JobEscrow {
    uint256 public constant VERSION = 2;

    constructor(address owner_, IERC20 token_, ProviderRegistry registry_, Reputation reputation_, address tipRecipient_, uint16 tipBps_, address arbiter_)
        JobEscrow(owner_, token_, registry_, reputation_, tipRecipient_, tipBps_, arbiter_)
    {
        challengeBondMin = 20_000;
    }
}
