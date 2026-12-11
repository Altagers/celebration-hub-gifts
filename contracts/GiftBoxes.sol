// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";

/// @title Gift boxes: tokens (for example tokenized stocks) wrapped in an NFT for someone
/// @notice A sender puts up to 8 ERC-20 tokens in a box with an opening date. The box goes either
/// straight to a wallet (the NFT is minted to it now) or behind a claim link: the link holds a
/// one-time key, and whoever has the link claims the box to their own wallet. On the date the
/// holder opens the box: every token goes to the address the holder picks (their own wallet, or
/// another one if a token issuer will not send to it), and the NFT stays as an opened keepsake.
/// @dev No fee, no upgrade, any ERC-20 (no rebasing, no native ETH: use WETH). Each box keeps its own
/// books, counted from what actually arrived, so one box can never pay out another box's tokens.
/// - An unopened box cannot be transferred: the gift is for the person it was given to.
///   After it is opened it is an empty keepsake and moves freely.
/// - Claim link: the app makes a fresh key pair in the browser, stores only the key's address here,
///   and puts the private key in the link fragment. `claim` needs that key's signature over
///   (box, recipient), so a claim seen in the mempool cannot be redirected, and anyone (a relayer
///   paying the gas) may submit it. The key works once.
/// - `openFor` lets a relayer open a box with the holder's signature (EOA, EIP-7702 account or
///   ERC-1271 smart wallet) over (box, to, deadline); the tokens go only where the holder signed.
/// - The sender can take an unclaimed link box back at any time, and any unopened box back once
///   a year has passed since its date or since it reached the holder, whichever is later (the NFT,
///   if any, is burned). A date in the past means "now", so it never shortens that year.
/// - The holder can hand an unopened box back to the sender (to get rid of an unwanted box).
/// - Each token is paid on its own, with a fixed gas budget per call: a token that will not move or
///   cannot be read (issuer pause, block, broken token) does not hold the others. It stays booked for the same person, who can `collect` it later. Until every
///   token is out, the box NFT does not move.
/// - The owner can pause NEW boxes and set the metadata URL, nothing else. Claim, open and
///   take-back can never be paused, and the owner can never move tokens.
contract GiftBoxes is ERC721, EIP712, ReentrancyGuard, Ownable2Step {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_TOKENS = 8;
    uint64 public constant MAX_LEAD = 366 days;
    uint64 public constant RECLAIM_DELAY = 365 days;
    /// Gas each token call (balanceOf, transfer) may use. Tokenized stocks run compliance checks, so this is generous.
    uint256 public constant TOKEN_CALL_GAS = 300_000;
    /// Gas that must be left before each token call: the full budget plus the 1/64 the EVM keeps back, plus margin.
    uint256 public constant MIN_GAS_PER_CALL = TOKEN_CALL_GAS + TOKEN_CALL_GAS / 63 + 10_000;

    bytes32 private constant CLAIM_TYPEHASH = keccak256("Claim(uint256 boxId,address recipient)");
    bytes32 private constant OPEN_TYPEHASH = keccak256("Open(uint256 boxId,address to,uint256 deadline)");

    struct Box {
        address sender;
        uint64 unlockAt;
        address claimKey; // set while a link box waits to be claimed, zero after
        bool opened;
        bool reclaimed;
        uint64 givenAt; // when the box reached its holder (wrap to a wallet, or claim); 0 before
        uint8 paidMask; // bit i set once token i has left the box
        bytes32 metaRef;
    }

    Box[] private _boxes;
    mapping(uint256 => address[]) private _tokens;
    mapping(uint256 => uint256[]) private _amounts;
    mapping(address => uint256[]) private _sentBy;
    mapping(address => uint256[]) private _receivedBy;
    mapping(uint256 => mapping(uint256 => uint256)) private _paidOut; // part of a token already sent after a short payout

    bool public paused;
    string private _base;

    event BoxWrapped(uint256 indexed boxId, address indexed sender, address indexed to, address claimKey, uint64 unlockAt, address[] tokens, uint256[] amounts, bytes32 metaRef);
    event BoxClaimed(uint256 indexed boxId, address indexed recipient);
    event BoxOpened(uint256 indexed boxId, address indexed holder, address to);
    event BoxReclaimed(uint256 indexed boxId, address indexed sender);
    event BoxHandedBack(uint256 indexed boxId, address indexed holder);
    event TokenPaid(uint256 indexed boxId, address indexed token, address to, uint256 amount);
    event TokenHeld(uint256 indexed boxId, address indexed token, address to);
    event TokenWaived(uint256 indexed boxId, address indexed token);
    event Paused(bool paused);
    event BaseURI(string uri);

    error IsPaused();
    error BadTokens();
    error BadDate();
    error BadRecipient();
    error ZeroAmount();
    error NoBox();
    error NotClaimable();
    error BadSignature();
    error NotHolder();
    error TooEarly();
    error AlreadyDone();
    error NotSender();
    error Soulbound();
    error Expired();
    error NothingToCollect();
    error OutOfGas();
    error NoRenounce();

    constructor(address owner_, string memory baseURI_) ERC721("Celebration Gift Box", "GIFTBOX") EIP712("Celebration Gift Boxes", "1") Ownable(owner_) {
        _base = baseURI_;
    }

    // ---------------------------------------------------------------- wrap

    /// Wrap tokens for `to` (NFT now) or behind `claimKey` (NFT on claim). Exactly one must be set.
    /// `unlockAt` may be now or later, within a year and a day. Approve each token first.
    function wrap(address[] calldata tokens, uint256[] calldata amounts, address to, address claimKey, uint64 unlockAt, bytes32 metaRef)
        external
        nonReentrant
        returns (uint256 boxId)
    {
        if (paused) revert IsPaused();
        uint256 n = tokens.length;
        if (n == 0 || n > MAX_TOKENS || amounts.length != n) revert BadTokens();
        if ((to == address(0)) == (claimKey == address(0))) revert BadRecipient();
        if (to == address(this) || claimKey == address(this)) revert BadRecipient();
        if (unlockAt > block.timestamp + MAX_LEAD) revert BadDate();
        // A date in the past means "open now". Stored as now, so the year before a take-back is never shortened.
        if (unlockAt < block.timestamp) unlockAt = uint64(block.timestamp);

        boxId = _boxes.length;
        _boxes.push(Box({sender: msg.sender, unlockAt: unlockAt, claimKey: claimKey, opened: false, reclaimed: false, givenAt: 0, paidMask: 0, metaRef: metaRef}));
        _sentBy[msg.sender].push(boxId);
        _pull(boxId, tokens, amounts);

        if (to != address(0)) _give(to, boxId);
        emit BoxWrapped(boxId, msg.sender, to, claimKey, unlockAt, tokens, _amounts[boxId], metaRef);
    }

    /// Takes each token from the sender and books what actually arrived.
    function _pull(uint256 boxId, address[] calldata tokens, uint256[] calldata amounts) private {
        uint256 n = tokens.length;
        uint256[] storage got = _amounts[boxId];
        for (uint256 i = 0; i < n; i++) {
            address token = tokens[i];
            if (token == address(0) || token == address(this) || token.code.length == 0) revert BadTokens();
            for (uint256 j = 0; j < i; j++) if (tokens[j] == token) revert BadTokens();
            if (amounts[i] == 0) revert ZeroAmount();
            uint256 before = IERC20(token).balanceOf(address(this));
            uint256 senderBefore = IERC20(token).balanceOf(msg.sender);
            IERC20(token).safeTransferFrom(msg.sender, address(this), amounts[i]);
            uint256 arrived = IERC20(token).balanceOf(address(this)) - before;
            if (arrived == 0 || arrived > amounts[i]) revert ZeroAmount();
            // The sender must lose exactly the amount. An NFT moved by id loses 1, not the id, so it is refused;
            // otherwise its booked "1" could pay out another box's token #1.
            if (senderBefore - IERC20(token).balanceOf(msg.sender) != amounts[i]) revert BadTokens();
            got.push(arrived);
        }
        _tokens[boxId] = tokens;
    }

    // ---------------------------------------------------------------- claim a link box

    /// Claim a link box to `recipient` with the link key's signature over (boxId, recipient).
    /// Anyone may send this (a relayer pays the gas); only `recipient` gets the box.
    function claim(uint256 boxId, address recipient, bytes calldata signature) external nonReentrant {
        Box storage b = _box(boxId);
        address key = b.claimKey;
        if (key == address(0) || b.reclaimed) revert NotClaimable();
        if (recipient == address(0) || recipient == address(this)) revert BadRecipient();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, boxId, recipient)));
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, signature);
        if (err != ECDSA.RecoverError.NoError || signer != key) revert BadSignature();
        b.claimKey = address(0);
        _give(recipient, boxId);
        emit BoxClaimed(boxId, recipient);
    }

    // ---------------------------------------------------------------- open

    /// The holder opens the box on or after its date: every token goes to `to` (usually the holder;
    /// another address helps when a token issuer will not send to the holder's wallet).
    function open(uint256 boxId, address to) external nonReentrant {
        address holder = _ownerOf(boxId);
        if (holder != msg.sender) revert NotHolder();
        _open(boxId, holder, to);
    }

    /// Open with the holder's signature over (boxId, to, deadline), sent by anyone (a relayer pays the gas).
    function openFor(uint256 boxId, address to, uint256 deadline, bytes calldata signature) external nonReentrant {
        if (block.timestamp > deadline) revert Expired();
        address holder = _ownerOf(boxId);
        if (holder == address(0)) revert NotHolder();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(OPEN_TYPEHASH, boxId, to, deadline)));
        if (!_validSignature(holder, digest, signature)) revert BadSignature();
        _open(boxId, holder, to);
    }

    /// The key's own signature first (a plain wallet, or an EIP-7702 account that still signs with its key),
    /// then the wallet's own check (ERC-1271) for smart wallets.
    function _validSignature(address signer, bytes32 digest, bytes calldata signature) private view returns (bool) {
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == signer) return true;
        if (signer.code.length == 0) return false;
        // Gas-capped and at most 32 bytes copied, so a wallet contract cannot make a relayer pay for a huge answer.
        bytes memory data = abi.encodeCall(IERC1271.isValidSignature, (digest, signature));
        bool ok;
        uint256 size;
        bytes32 word;
        assembly ("memory-safe") {
            ok := staticcall(TOKEN_CALL_GAS, signer, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            word := mload(0)
        }
        return ok && size >= 32 && word == bytes32(IERC1271.isValidSignature.selector);
    }

    function _open(uint256 boxId, address holder, address to) private {
        if (to == address(0) || to == address(this)) revert BadRecipient();
        Box storage b = _box(boxId);
        if (b.opened || b.reclaimed) revert AlreadyDone();
        if (block.timestamp < b.unlockAt) revert TooEarly();
        b.opened = true;
        emit BoxOpened(boxId, holder, to);
        _payOut(boxId, to);
    }

    /// Send the tokens that did not move at the opening or take-back (an issuer pause or block, now lifted,
    /// or a new address). Only the holder of an opened box, or the sender of a taken-back box.
    function collect(uint256 boxId, address to) external nonReentrant {
        Box storage b = _box(boxId);
        address owed = b.opened ? _ownerOf(boxId) : b.reclaimed ? b.sender : address(0);
        if (owed == address(0) || msg.sender != owed) revert NotHolder();
        if (to == address(0) || to == address(this)) revert BadRecipient();
        if (b.paidMask == _fullMask(boxId)) revert NothingToCollect();
        _payOut(boxId, to);
    }

    /// The holder of an opened box gives up a token that cannot be paid (a broken, frozen or fake token), so the
    /// keepsake NFT can move again. The token stays in the contract; nothing else changes.
    function waive(uint256 boxId, uint256 index) external nonReentrant {
        Box storage b = _box(boxId);
        if (!b.opened || _ownerOf(boxId) != msg.sender) revert NotHolder();
        if (index >= _tokens[boxId].length) revert BadTokens();
        uint8 bit = uint8(1 << index);
        if (b.paidMask & bit != 0) revert NothingToCollect();
        b.paidMask |= bit;
        emit TokenWaived(boxId, _tokens[boxId][index]);
    }

    /// The holder hands an unopened box back to the sender, for example a box they did not want.
    function handBack(uint256 boxId) external nonReentrant {
        Box storage b = _box(boxId);
        if (_ownerOf(boxId) != msg.sender) revert NotHolder();
        if (b.opened || b.reclaimed) revert AlreadyDone();
        b.reclaimed = true;
        _burn(boxId);
        emit BoxHandedBack(boxId, msg.sender);
        _payOut(boxId, b.sender);
    }

    // ---------------------------------------------------------------- take back

    /// The sender takes the tokens back: an unclaimed link box at any time, any unopened box
    /// once it has waited RECLAIM_DELAY past its date. The NFT, if minted, is burned.
    function reclaim(uint256 boxId, address to) external nonReentrant {
        Box storage b = _box(boxId);
        if (msg.sender != b.sender) revert NotSender();
        if (b.opened || b.reclaimed) revert AlreadyDone();
        if (to == address(0) || to == address(this)) revert BadRecipient();
        bool unclaimedLink = b.claimKey != address(0);
        if (!unclaimedLink) {
            uint256 start = b.givenAt > b.unlockAt ? b.givenAt : b.unlockAt;
            if (block.timestamp < start + RECLAIM_DELAY) revert TooEarly();
        }
        b.reclaimed = true;
        b.claimKey = address(0);
        if (_ownerOf(boxId) != address(0)) _burn(boxId);
        emit BoxReclaimed(boxId, msg.sender);
        _payOut(boxId, to);
    }

    function _give(address to, uint256 boxId) private {
        _boxes[boxId].givenAt = uint64(block.timestamp);
        _receivedBy[to].push(boxId);
        _mint(to, boxId);
    }

    function _fullMask(uint256 boxId) private view returns (uint8) {
        return uint8((uint256(1) << _tokens[boxId].length) - 1);
    }

    /// Pays every token not paid yet, each on its own. A token that refuses the transfer, or whose balance
    /// cannot be read, stays booked (TokenHeld) and can be sent later with `collect`. Each token call gets a
    /// fixed gas budget, so one token can never use up the gas the others need. A token whose balance came
    /// up short pays what is there and stays booked for the rest. Amounts stay as a record.
    function _payOut(uint256 boxId, address to) private {
        Box storage b = _boxes[boxId];
        address[] storage tokens = _tokens[boxId];
        uint256[] storage amounts = _amounts[boxId];
        uint8 mask = b.paidMask;
        for (uint256 i = 0; i < tokens.length; i++) {
            uint8 bit = uint8(1 << i);
            if (mask & bit != 0) continue;
            address token = tokens[i];
            uint256 owed = amounts[i] - _paidOut[boxId][i];
            (bool readOk, uint256 held) = _readBalance(token);
            uint256 pay = !readOk ? 0 : (owed > held ? held : owed);
            if (pay == 0 || !_sendToken(token, to, pay)) {
                emit TokenHeld(boxId, token, to);
                continue;
            }
            emit TokenPaid(boxId, token, to, pay);
            if (pay == owed) {
                mask |= bit;
                b.paidMask = mask;
            } else {
                _paidOut[boxId][i] += pay;
                emit TokenHeld(boxId, token, to);
            }
        }
    }

    /// balanceOf with a gas cap and at most 32 bytes of return data; a revert or a short answer is a failed read.
    /// Every caller (a relayer too) must leave the full budget, so a low gas limit cannot fake a failed token.
    function _readBalance(address token) private view returns (bool ok, uint256 value) {
        if (gasleft() < MIN_GAS_PER_CALL) revert OutOfGas();
        bytes memory data = abi.encodeCall(IERC20.balanceOf, (address(this)));
        uint256 size;
        assembly ("memory-safe") {
            ok := staticcall(TOKEN_CALL_GAS, token, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            value := mload(0)
        }
        if (size < 32) ok = false;
    }

    /// transfer with a gas cap and at most 32 bytes of return data. Success = the call did not revert and
    /// returned nothing or `true` (the SafeERC20 rule).
    function _sendToken(address token, address to, uint256 amount) private returns (bool ok) {
        if (gasleft() < MIN_GAS_PER_CALL) revert OutOfGas();
        bytes memory data = abi.encodeCall(IERC20.transfer, (to, amount));
        uint256 size;
        uint256 word;
        assembly ("memory-safe") {
            ok := call(TOKEN_CALL_GAS, token, 0, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            word := mload(0)
        }
        if (!ok) return false;
        if (size == 0) return token.code.length != 0;
        return size >= 32 && word == 1;
    }

    // ---------------------------------------------------------------- NFT rules

    /// Unopened boxes stay with the person they were given to. Mint, burn and opened keepsakes move freely.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address from) {
        from = _ownerOf(tokenId);
        if (from != address(0) && to != address(0) && (!_boxes[tokenId].opened || _boxes[tokenId].paidMask != _fullMask(tokenId))) revert Soulbound();
        return super._update(to, tokenId, auth);
    }

    function _baseURI() internal view override returns (string memory) {
        return _base;
    }

    // ---------------------------------------------------------------- owner

    function setPaused(bool value) external onlyOwner {
        paused = value;
        emit Paused(value);
    }

    function setBaseURI(string calldata uri) external onlyOwner {
        _base = uri;
        emit BaseURI(uri);
    }

    /// Ownership can be handed over (two steps) but never dropped, so a pause can always be lifted.
    function renounceOwnership() public view override onlyOwner {
        revert NoRenounce();
    }

    // ---------------------------------------------------------------- views

    function _box(uint256 boxId) private view returns (Box storage) {
        if (boxId >= _boxes.length) revert NoBox();
        return _boxes[boxId];
    }

    function boxCount() external view returns (uint256) {
        return _boxes.length;
    }

    struct BoxView {
        address sender;
        address holder; // zero until a link box is claimed, and after a take-back
        uint64 unlockAt;
        address claimKey;
        bool opened;
        bool reclaimed;
        uint64 givenAt;
        uint8 paidMask;
        bytes32 metaRef;
        address[] tokens;
        uint256[] amounts;
    }

    function getBox(uint256 boxId) external view returns (BoxView memory v) {
        Box storage b = _box(boxId);
        v.sender = b.sender;
        v.holder = _ownerOf(boxId);
        v.unlockAt = b.unlockAt;
        v.claimKey = b.claimKey;
        v.opened = b.opened;
        v.reclaimed = b.reclaimed;
        v.givenAt = b.givenAt;
        v.paidMask = b.paidMask;
        v.metaRef = b.metaRef;
        v.tokens = _tokens[boxId];
        v.amounts = _amounts[boxId];
    }

    function sentCount(address sender) external view returns (uint256) {
        return _sentBy[sender].length;
    }

    function receivedCount(address recipient) external view returns (uint256) {
        return _receivedBy[recipient].length;
    }

    /// Boxes this wallet sent, `limit` from index `start` (anyone can add boxes, so read in pages).
    function boxesSentBy(address sender, uint256 start, uint256 limit) external view returns (uint256[] memory) {
        return _page(_sentBy[sender], start, limit);
    }

    /// Boxes given to this wallet, `limit` from index `start`. Check `getBox(id).holder`: a box that was
    /// taken back, handed back or (once opened and emptied) moved on stays listed here.
    function boxesReceivedBy(address recipient, uint256 start, uint256 limit) external view returns (uint256[] memory) {
        return _page(_receivedBy[recipient], start, limit);
    }

    function _page(uint256[] storage list, uint256 start, uint256 limit) private view returns (uint256[] memory out) {
        uint256 n = list.length;
        if (start >= n) return out;
        uint256 end = limit > n - start ? n : start + limit;
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; i++) out[i - start] = list[i];
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
