// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title Special date gift pools (stocks and other tokens)
/// @notice A person opens a pool for their own special date (a birthday, an anniversary) with
/// a wish list of up to 8 ERC-20 tokens (for example tokenized stocks) and a goal for each. Friends put any listed token in,
/// up to its goal. The pool unlocks on that date (00:00 UTC) and only that person can take
/// it, within a year. A part put in is final: friends get their parts back only if the person
/// closes the pool before claiming, or does not claim a token within a year after the unlock.
/// @dev No upgrade, no token list: any ERC-20 works, chosen by the person. The only fee is 2.5%
/// of what the person takes with `claim`, paid in the same token to the treasury; refunds and
/// parts carry no fee. The owner can pause NEW money (`createGift` and `contribute` stop while
/// paused) and change the treasury address, nothing else.
/// `claim`, `withdraw` and `close` can never be paused, and the owner can never move tokens.
/// The owner can give the power up for good with `renounceOwnership` (only while not paused).
/// Every pool keeps its own books per token, and the contract counts what actually arrives.
/// All pools of one token share one balance, so a payout is capped at the real balance: a token
/// that loses balance by itself cannot make a pool pay out of another pool's share by revert,
/// but the last claimer of such a token can get less than booked: a short payout leaves the
/// rest claimable until the window ends (the books keep only what was not paid). Native ETH is not supported
/// (use WETH). Tokens whose balances change by themselves (rebasing) are not supported.
///
/// Notes: a friend can attach a note to a part. Only `noteHash` goes on chain (a hash of the
/// text and a secret salt), so nobody reads the note before the date; the app keeps the text
/// and shows it on the day, and anyone can check it against the hash. A part can be paid by a
/// router, an agent or a batch call on behalf of a friend: the part, the note and any refund
/// belong to `onBehalfOf`.
contract SpecialDateGifts is ReentrancyGuard, Ownable2Step {
    using SafeERC20 for IERC20;

    uint64 public constant REFUND_DELAY = 365 days;
    uint64 public constant MAX_LEAD = 366 days;
    uint256 public constant MAX_TOKENS = 8;
    /// Fee on a claim, in basis points (2.5%). Fixed in code: the owner cannot raise it.
    uint256 public constant FEE_BPS = 250;
    uint256 private constant BPS = 10_000;

    struct Gift {
        address recipient;
        uint64 unlockAt;
        bool closed;
        bool anyClaimed;
    }

    struct TokenState {
        uint256 goal; // zero means the token is not on this pool's list
        uint256 total;
        uint256 contributed; // everything ever put in, never reduced
        uint256 paid; // already paid to the person, before the fee
        bool claimed;
    }

    /// True while new pools and new parts are stopped. Never blocks claim, withdraw or close.
    bool public paused;
    /// Gets the claim fee.
    address public treasury;

    Gift[] private _gifts;
    mapping(address => uint256[]) private _giftsOf;
    mapping(uint256 => address[]) private _giftTokens;
    mapping(uint256 => mapping(address => TokenState)) private _tokenState;
    mapping(uint256 => mapping(address => mapping(address => uint256))) public contributionOf;
    /// The person's open pool, stored as id + 1 (zero means none).
    mapping(address => uint256) private _openGiftPlusOne;

    event GiftCreated(
        uint256 indexed giftId, address indexed recipient, uint64 unlockAt, address[] tokens, uint256[] goals, bytes32 metaRef
    );
    event Contributed(
        uint256 indexed giftId,
        address indexed from,
        address indexed token,
        uint256 amount,
        address payer,
        bytes32 noteHash
    );
    event Withdrawn(uint256 indexed giftId, address indexed from, address indexed token, address to, uint256 amount);
    event Claimed(uint256 indexed giftId, address indexed token, address to, uint256 amount, uint256 fee);
    event TreasuryChanged(address treasury);
    event Closed(uint256 indexed giftId);
    event Paused();
    event Unpaused();

    error BadTokenList();
    error BadUnlockTime();
    error AlreadyHasOpenGift(uint256 giftId);
    error UnknownGift();
    error NotRecipient();
    error TokenNotInGift(address token);
    error GiftNotOpen();
    error TooLate();
    error TooEarly();
    error ClaimWindowOver();
    error ZeroAmount();
    error OverGoal();
    error AlreadyClaimed(address token);
    error NothingToWithdraw();
    error CannotWithdrawYet();
    error BadReceiver();
    error EnforcedPause();
    error TooLittleReceived();
    error CannotRenounceWhilePaused();
    error CannotTransferWhilePaused();
    error CannotAcceptWhilePaused();
    error BadTreasury();

    constructor(address treasury_) Ownable(msg.sender) {
        if (treasury_ == address(0) || treasury_ == address(this)) revert BadTreasury();
        treasury = treasury_;
        emit TreasuryChanged(treasury_);
    }

    /// @notice Change who gets the claim fee. The rate cannot change.
    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0) || treasury_ == address(this)) revert BadTreasury();
        treasury = treasury_;
        emit TreasuryChanged(treasury_);
    }

    // ---------------------------------------------------------------- owner: pause new money only

    /// @notice Stop new pools and new parts. Existing pools keep working: claim, withdraw and close stay open.
    function pause() external onlyOwner {
        paused = true;
        emit Paused();
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused();
    }

    /// @dev Renouncing while paused would stop new money for good, so it is refused.
    function renounceOwnership() public override onlyOwner {
        if (paused) revert CannotRenounceWhilePaused();
        super.renounceOwnership();
    }

    /// @dev Handing the contract to an address that never unpauses would stop new money for good, so it is refused while paused.
    function transferOwnership(address newOwner) public override onlyOwner {
        if (paused) revert CannotTransferWhilePaused();
        super.transferOwnership(newOwner);
    }

    /// @dev Same reason: a pause that is set after `transferOwnership` must not be handed on.
    function acceptOwnership() public override {
        if (paused) revert CannotAcceptWhilePaused();
        super.acceptOwnership();
    }

    // ---------------------------------------------------------------- the person

    /// @notice Open a pool for your own special date. `unlockAt` must be a UTC midnight within the
    /// next 366 days. `goals[i]` is the most the pool takes of `tokens[i]`, in raw units.
    /// `metaRef` is a free reference for the app (for example a wish-list id); the contract only logs it.
    function createGift(address[] calldata tokens, uint256[] calldata goals, uint64 unlockAt, bytes32 metaRef)
        external
        nonReentrant
        returns (uint256 giftId)
    {
        if (paused) revert EnforcedPause();
        uint256 n = tokens.length;
        if (n == 0 || n > MAX_TOKENS || n != goals.length) revert BadTokenList();
        if (unlockAt <= block.timestamp || unlockAt > block.timestamp + MAX_LEAD || unlockAt % 1 days != 0) {
            revert BadUnlockTime();
        }
        uint256 open = _openGiftPlusOne[msg.sender];
        if (open != 0 && _isActive(open - 1)) revert AlreadyHasOpenGift(open - 1);

        giftId = _gifts.length;
        _gifts.push(Gift({recipient: msg.sender, unlockAt: unlockAt, closed: false, anyClaimed: false}));
        for (uint256 i = 0; i < n; i++) {
            address t = tokens[i];
            if (t == address(0) || t == address(this) || t.code.length == 0 || goals[i] == 0) revert BadTokenList();
            TokenState storage s = _tokenState[giftId][t];
            if (s.goal != 0) revert BadTokenList(); // listed twice
            s.goal = goals[i];
            _giftTokens[giftId].push(t);
        }
        _openGiftPlusOne[msg.sender] = giftId + 1;
        _giftsOf[msg.sender].push(giftId);
        emit GiftCreated(giftId, msg.sender, unlockAt, tokens, goals, metaRef);
    }

    /// @notice On or after the date, and within a year of it, take the listed tokens to `to`.
    /// The treasury gets 2.5% of each payout. Tokens can be taken one at a time, so one token
    /// that will not move does not hold the rest. If the contract holds less of a token than is
    /// booked, the person gets what is there and can claim the rest later, within the window.
    function claim(uint256 giftId, address[] calldata tokens, address to) external nonReentrant {
        Gift storage g = _gift(giftId);
        if (msg.sender != g.recipient) revert NotRecipient();
        if (g.closed) revert GiftNotOpen();
        if (block.timestamp < g.unlockAt) revert TooEarly();
        if (block.timestamp >= uint256(g.unlockAt) + REFUND_DELAY) revert ClaimWindowOver();
        if (to == address(0) || to == address(this)) revert BadReceiver();
        if (tokens.length == 0) revert ZeroAmount();

        g.anyClaimed = true;
        for (uint256 i = 0; i < tokens.length; i++) {
            address t = tokens[i];
            TokenState storage s = _tokenState[giftId][t];
            if (s.goal == 0) revert TokenNotInGift(t);
            if (s.claimed) revert AlreadyClaimed(t);
            uint256 amount = s.total;
            if (amount == 0) revert ZeroAmount();
            uint256 payout = _capped(t, amount);
            if (payout == 0) revert ZeroAmount();
            s.total = amount - payout; // only what is paid leaves the books
            s.paid += payout;
            if (s.total == 0) s.claimed = true;
            uint256 fee = (payout * FEE_BPS) / BPS;
            // A treasury that the token rejects must never stop a claim: then the person keeps the fee.
            if (fee != 0 && !_tryTransfer(t, treasury, fee)) fee = 0;
            IERC20(t).safeTransfer(to, payout - fee);
            emit Claimed(giftId, t, to, payout - fee, fee);
        }
    }

    /// @notice Close the pool. Friends can then take their parts back for every token the person
    /// has not claimed yet; tokens already claimed stay with the person. Nothing more can be claimed.
    function close(uint256 giftId) external nonReentrant {
        Gift storage g = _gift(giftId);
        if (msg.sender != g.recipient) revert NotRecipient();
        if (g.closed) revert GiftNotOpen();
        g.closed = true;
        emit Closed(giftId);
    }

    // ---------------------------------------------------------------- friends

    /// @notice Put up to `amount` of a listed token in, paid by the caller and credited to
    /// `onBehalfOf` (zero means the caller). Only what is left under the goal is taken, so two
    /// friends who both fill the rest do not fail. Approve this contract for that token first.
    /// `minReceived` is the least the pool must credit (after the goal cut and any token fee), or the call reverts.
    /// The part is final while the pool is open. A router or agent must always name the friend:
    /// only the credited address can take a refund. The app shows a note as written by `from`
    /// only when that user sent it to the app signed in; otherwise it names `payer`.
    function contribute(
        uint256 giftId,
        address token,
        uint256 amount,
        address onBehalfOf,
        bytes32 noteHash,
        uint256 minReceived
    ) external nonReentrant {
        if (paused) revert EnforcedPause();
        address friend = onBehalfOf == address(0) ? msg.sender : onBehalfOf;
        if (friend == address(this)) revert BadReceiver();
        Gift storage g = _gift(giftId);
        if (g.closed) revert GiftNotOpen();
        if (block.timestamp >= g.unlockAt) revert TooLate();
        if (amount == 0) revert ZeroAmount();
        TokenState storage s = _tokenState[giftId][token];
        if (s.goal == 0) revert TokenNotInGift(token);
        uint256 room = s.goal - s.total;
        if (room == 0) revert OverGoal();
        if (amount > room) amount = room;

        uint256 received = _pull(token, amount);
        if (received == 0) revert ZeroAmount();
        if (received < minReceived) revert TooLittleReceived();

        uint256 total = s.total + received;
        if (total > s.goal) revert OverGoal();
        s.total = total;
        s.contributed += received;
        contributionOf[giftId][token][friend] += received;
        emit Contributed(giftId, friend, token, received, msg.sender, noteHash);
    }

    /// @notice Take your own parts of the listed tokens back to `to`: after the pool is closed,
    /// or for a token still unclaimed a year after the unlock.
    function withdraw(uint256 giftId, address[] calldata tokens, address to) external nonReentrant {
        Gift storage g = _gift(giftId);
        if (!(g.closed || block.timestamp >= uint256(g.unlockAt) + REFUND_DELAY)) revert CannotWithdrawYet();
        if (to == address(0) || to == address(this)) revert BadReceiver();
        if (tokens.length == 0) revert NothingToWithdraw();

        for (uint256 i = 0; i < tokens.length; i++) {
            address t = tokens[i];
            TokenState storage s = _tokenState[giftId][t];
            if (s.goal == 0) revert TokenNotInGift(t);
            if (s.claimed) revert AlreadyClaimed(t);
            uint256 amount = contributionOf[giftId][t][msg.sender];
            if (amount == 0) revert NothingToWithdraw();
            // After a short claim the person already took `paid`: friends share what is left in proportion.
            // Claim and withdraw never overlap, so `paid` is fixed here.
            uint256 entitled = s.paid == 0 ? amount : (amount * (s.contributed - s.paid)) / s.contributed;
            uint256 payout = _capped(t, entitled);
            if (payout == 0) revert NothingToWithdraw();
            // a short payout keeps the rest of the entitlement withdrawable
            uint256 used = payout == entitled ? amount : (amount * payout) / entitled;
            contributionOf[giftId][t][msg.sender] = amount - used;
            s.total -= payout;
            IERC20(t).safeTransfer(to, payout);
            emit Withdrawn(giftId, msg.sender, t, to, payout);
        }
    }

    // ---------------------------------------------------------------- views

    function getGift(uint256 giftId)
        external
        view
        returns (
            address recipient,
            uint64 unlockAt,
            bool closed,
            bool anyClaimed,
            address[] memory tokens,
            uint256[] memory goals,
            uint256[] memory totals,
            bool[] memory claimed
        )
    {
        Gift storage g = _gift(giftId);
        tokens = _giftTokens[giftId];
        uint256 n = tokens.length;
        goals = new uint256[](n);
        totals = new uint256[](n);
        claimed = new bool[](n);
        for (uint256 i = 0; i < n; i++) {
            TokenState storage s = _tokenState[giftId][tokens[i]];
            goals[i] = s.goal;
            totals[i] = s.total;
            claimed[i] = s.claimed;
        }
        return (g.recipient, g.unlockAt, g.closed, g.anyClaimed, tokens, goals, totals, claimed);
    }

    function giftCount() external view returns (uint256) {
        return _gifts.length;
    }

    /// @notice Every pool a person opened, oldest first, including pools that already unlocked.
    function giftsOf(address recipient) external view returns (uint256[] memory) {
        return _giftsOf[recipient];
    }

    /// @notice The person's pool that is still open, if any.
    function openGiftOf(address recipient) external view returns (bool found, uint256 giftId) {
        uint256 open = _openGiftPlusOne[recipient];
        if (open != 0 && _isActive(open - 1)) return (true, open - 1);
        return (false, 0);
    }

    // ---------------------------------------------------------------- internal

    /// Take `amount` from the caller and return what really arrived (a token may keep a fee).
    function _pull(address token, uint256 amount) private returns (uint256) {
        IERC20 t = IERC20(token);
        uint256 before = t.balanceOf(address(this));
        t.safeTransferFrom(msg.sender, address(this), amount);
        return t.balanceOf(address(this)) - before;
    }

    /// Push tokens and report whether it worked, without ever reverting (used for the fee only).
    function _tryTransfer(address token, address to, uint256 amount) private returns (bool) {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool))));
    }

    /// All pools of a token share one balance. Never pay more than the contract really holds.
    function _capped(address token, uint256 amount) private view returns (uint256) {
        uint256 held = IERC20(token).balanceOf(address(this));
        return amount > held ? held : amount;
    }

    function _gift(uint256 giftId) private view returns (Gift storage) {
        if (giftId >= _gifts.length) revert UnknownGift();
        return _gifts[giftId];
    }

    /// A pool blocks a new one only while it takes parts: until it is closed or unlocked.
    /// An unlocked pool can still be claimed by id.
    function _isActive(uint256 giftId) private view returns (bool) {
        Gift storage g = _gifts[giftId];
        return !g.closed && block.timestamp < g.unlockAt;
    }
}
