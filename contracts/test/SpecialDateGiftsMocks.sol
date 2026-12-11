// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface ISpecialDateGifts {
    function contribute(uint256 giftId, address token, uint256 amount, address onBehalfOf, bytes32 noteHash, uint256 minReceived) external;
    function withdraw(uint256 giftId, address[] calldata tokens, address to) external;
    function claim(uint256 giftId, address[] calldata tokens, address to) external;
}

/// Stock-like test token: 8 decimals, a blocklist like the issuer's transfer policy,
/// an optional transfer fee, and an optional re-entry hook.
contract MockStockToken is ERC20 {
    mapping(address => bool) public blocked;
    uint256 public feeBps;
    address public reenterTarget;
    uint8 public reenterMode; // 1 contribute, 2 withdraw, 3 claim
    uint256 public reenterGift;

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function decimals() public pure override returns (uint8) {
        return 8;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// Test helper: a token whose holder balance drops by itself (an issuer burn or a split).
    function burnFrom(address who, uint256 amount) external {
        _burn(who, amount);
    }

    function setBlocked(address who, bool value) external {
        blocked[who] = value;
    }

    function setFeeBps(uint256 value) external {
        feeBps = value;
    }

    function setReenter(address target, uint8 mode, uint256 giftId) external {
        reenterTarget = target;
        reenterMode = mode;
        reenterGift = giftId;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "policy: blocked");
        if (feeBps != 0 && from != address(0) && to != address(0)) {
            uint256 fee = (value * feeBps) / 10_000;
            super._update(from, address(0xdead), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
        if (reenterTarget != address(0) && from != address(0)) {
            address target = reenterTarget;
            uint8 mode = reenterMode;
            reenterTarget = address(0);
            address[] memory list = new address[](1);
            list[0] = address(this);
            if (mode == 1) ISpecialDateGifts(target).contribute(reenterGift, address(this), 1, address(0), bytes32(0), 0);
            else if (mode == 2) ISpecialDateGifts(target).withdraw(reenterGift, list, address(this));
            else if (mode == 3) ISpecialDateGifts(target).claim(reenterGift, list, address(this));
        }
    }
}
