# Engineering notes

Problems that came up while making an onchain asset behave like a present, and how the contracts handle them.

## Sending to someone without an address

The browser generates a one-time key pair. `GiftBoxes` stores only its address. The private key sits in the URL fragment, which is not sent to servers. `claim` requires an EIP-712 signature over `(boxId, recipient)`, so copying the transaction from the mempool does not let anyone change the recipient. With a password set, the key is derived with scrypt, and the link alone is useless.

## Tokenized stocks can refuse a transfer

Issuers run compliance checks and may pause or block. A single `transfer` revert must not freeze a whole gift:

- every token is paid on its own;
- each call gets a fixed gas budget and at most 32 bytes of return data are read;
- a caller must supply enough gas, so a relayer cannot fake a failure by starving a call;
- what could not move stays booked for the same person (`collect`).

## What arrives is what is booked

Both contracts measure balances before and after a transfer instead of trusting the requested amount. `GiftBoxes` also requires the sender to lose exactly that amount, which rejects NFTs posing as ERC-20 tokens.

## A date you can rely on

A pool unlocks at 00:00 UTC and the date cannot be edited. A box cannot be opened early or moved to someone else while sealed.

## Nothing gets stuck forever

Unclaimed link boxes can be taken back by the sender, unopened boxes after a year. Pool contributions can be withdrawn if the owner closes the pool or does not claim within a year.

## Owner powers

The owner can pause new gifts, so a problem can be contained. Claim, open, withdraw and close have no pause.

## Ready for relayers and agents

`openFor` takes the holder's signature, including ERC-1271 smart wallets, and `claim` can be submitted by anyone. `contribute` has an `onBehalfOf` field, so a router or agent can pay while the contribution and any refund stay with the friend. `minReceived` protects against a pool filling up or a token taking a fee in between.
