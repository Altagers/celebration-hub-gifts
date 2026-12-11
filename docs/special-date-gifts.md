# Special Date Pools

Source: [`contracts/SpecialDateGifts.sol`](../contracts/SpecialDateGifts.sol)

A person opens a pool for their own date, with a list of up to 8 tokens and a goal for each. One open pool per wallet.

## Flow

1. `createGift(tokens, goals, unlockAt, metaRef)`. `unlockAt` is a UTC midnight within 366 days and cannot be changed.
2. Friends call `contribute(...)` until a token reaches its goal. Only the room left under the goal is taken. A note hash can be attached. A router or agent can pay on a friend's behalf; the part and any refund belong to the friend.
3. From the date, the owner of the pool calls `claim(giftId, tokens, to)` within one year.

## Refunds

A contribution is final while the pool is open. Friends can `withdraw` their parts if the owner closes the pool, or for tokens still unclaimed a year after the date. After a partial claim, what is left is shared in proportion.

## Fee

2.5% of each claim, in the claimed token, fixed in code. Contributions and refunds carry no fee. If the treasury cannot receive a token, the claim still goes through without the fee.
