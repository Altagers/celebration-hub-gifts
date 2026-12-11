# Gift Boxes

Source: [`contracts/GiftBoxes.sol`](../contracts/GiftBoxes.sol)

A box is an ERC-721 token holding 1 to 8 ERC-20 tokens and an opening date (at most 366 days ahead). There is no fee.

## Two ways to send

1. **To a wallet.** The NFT is minted to the recipient at once.
2. **By claim link.** The browser creates a one-time key pair. The contract stores the key's address; the private key travels in the URL fragment (`#k=…`), which browsers do not send to servers. The NFT is minted on claim.

## Claiming

`claim(boxId, recipient, signature)` needs an EIP-712 signature from the link key over the box id and the recipient. A claim seen in the mempool cannot be redirected, and a relayer may pay the gas.

Whoever holds the link can claim the box. For that reason the app offers an optional password: the key is then derived with scrypt from the link secret and the password.

## Opening

On or after the date the holder calls `open(boxId, to)`, or signs for `openFor` so someone else pays the gas (plain wallets and ERC-1271 smart wallets). The tokens move out and the NFT stays as a keepsake. An unopened box cannot be transferred.

## When a token will not move

Each token is paid on its own with a fixed gas budget. If an issuer pauses or blocks one, the rest still pay out; the held token stays booked for the same person, who can `collect` it later or `waive` it.

## Getting it back

- The sender can `reclaim` an unclaimed link box at any time.
- The sender can `reclaim` any unopened box 365 days after its date or after the holder received it, whichever is later.
- The holder can `handBack` an unwanted box.
