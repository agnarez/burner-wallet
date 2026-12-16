// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title WrappedNative — WETH9-style wrapper for a chain's native coin
/// @notice Deposit native coin, receive wrapped ERC20 1:1; burn the wrapped
///         token to withdraw the native coin 1:1. Name/symbol are set at
///         deploy time, e.g. ("Wrapped DOGE", "WDOGE") on DogeOS testnet or
///         ("Wrapped Ether", "WETH") where no canonical wrapper exists.
/// @dev Fully backed by construction: totalSupply() == address(this).balance
///      unless someone force-sends native coin (selfdestruct/coinbase),
///      which only ever over-collateralises the wrapper.
contract WrappedNative is ERC20, ReentrancyGuard {
    event Deposit(address indexed account, uint256 amount);
    event Withdrawal(address indexed account, uint256 amount);

    error WithdrawFailed();

    /// @param name_ e.g. "Wrapped DOGE"
    /// @param symbol_ e.g. "WDOGE"
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    /// @notice Wrap `msg.value` native coin into wrapped tokens for yourself.
    function deposit() public payable {
        _mint(msg.sender, msg.value);
        emit Deposit(msg.sender, msg.value);
    }

    /// @notice Burn `amount` wrapped tokens and withdraw native coin 1:1.
    function withdraw(uint256 amount) public nonReentrant {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert WithdrawFailed();
        emit Withdrawal(msg.sender, amount);
    }

    /// @notice Sending native coin directly to the contract wraps it (WETH9 behaviour).
    receive() external payable {
        deposit();
    }

    /// @notice Any other call with value also wraps it (WETH9 behaviour).
    fallback() external payable {
        deposit();
    }
}
