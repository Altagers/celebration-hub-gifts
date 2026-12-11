// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// A smart wallet for tests: an ERC-1271 check that accepts its owner's signature.
contract MockSmartWallet {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4) {
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, signature);
        return err == ECDSA.RecoverError.NoError && signer == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }
}

/// A token that can turn hostile after it is wrapped: 1 = balanceOf reverts, 2 = transfer burns all gas,
/// 3 = balanceOf burns all gas, 4 = transfer calls back into a target (used to try to move the box mid-payout).
contract MockHostileToken {
    mapping(address => uint256) public balances;
    mapping(address => mapping(address => uint256)) public allowance;
    uint8 public mode;
    address public hookTarget;
    bytes public hookData;

    function setMode(uint8 m) external {
        mode = m;
    }

    function setHook(address target, bytes calldata data) external {
        hookTarget = target;
        hookData = data;
    }

    function mint(address to, uint256 amount) external {
        balances[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function balanceOf(address who) external view returns (uint256) {
        if (mode == 1) revert("balanceOf off");
        if (mode == 3) {
            uint256 x;
            while (gasleft() > 1000) x++;
        }
        return balances[who];
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balances[from] -= amount;
        balances[to] += amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (mode == 2) {
            uint256 x;
            while (gasleft() > 1000) x++;
        }
        if (mode == 4 && hookTarget != address(0)) {
            (bool ok, ) = hookTarget.call(hookData);
            ok;
            return false;
        }
        balances[msg.sender] -= amount;
        balances[to] += amount;
        return true;
    }
}

/// An NFT that also has `transfer(address,uint256)` by id (the old CryptoKitties shape).
contract MockKitty {
    mapping(uint256 => address) public ownerOf;
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 id) external {
        ownerOf[id] = to;
        balanceOf[to]++;
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from, "not owner");
        ownerOf[id] = to;
        balanceOf[from]--;
        balanceOf[to]++;
    }

    function transfer(address to, uint256 id) external {
        require(ownerOf[id] == msg.sender, "not owner");
        ownerOf[id] = to;
        balanceOf[msg.sender]--;
        balanceOf[to]++;
    }
}
