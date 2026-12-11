![A present with stocks inside](assets/hero.jpg)

# Celebration Hub Gifts

Tokenized stocks you can wrap, send and unwrap, on Base.

**Try it:** [Gift Boxes](https://celebration-hub.xyz/pools/box) · [Special Date Pools](https://celebration-hub.xyz/pools)

A stock sitting in a wallet is a number. Here it arrives as a present, with wrapping paper and a note, sealed until a day you choose. It can be a birthday, New Year, a wedding, or a date that matters only to the two of you.

We think more of what people own will live onchain. When it does, they will want to give it to each other, and giving should feel like more than a transfer.

## Gift Boxes

![How a gift box works](assets/box.jpg)

Put up to 8 tokens in a box, choose the paper, add a sticker, GIF or picture and a note. Send it to a Farcaster user, a wallet, or a claim link. On the date the recipient peels the paper off. The tokens move to their wallet and the opened box stays with them as a keepsake NFT.

A box can also come as a piggy bank, in one of six characters. The stocks drop into the slot while you wrap it, and on the day the recipient smashes it open. A public [piggy feed](https://celebration-hub.xyz/pools/piggies) shows the piggies people wrap and smash.

<p align="center">
  <img src="assets/unwrap.gif" alt="Holding to unwrap a gift box: the lid flies off and the stock lands in the wallet" width="420">
  <img src="assets/piggy.gif" alt="Stocks drop into a piggy bank, it is wrapped, then cracked and smashed on the day" width="300">
</p>

## Special Date Pools

![How a pool works](assets/pool.jpg)

Open a pool for your own date with a wish list and a dollar goal for each item. Share one link. Friends chip in, paying with the listed token or swapping from USDC or ETH on the way in. On the day you claim the basket and rip open their notes like foil packs.

<p align="center"><img src="assets/note.jpg" alt="A sealed note opens on the day" width="420"></p>

## Under the wrapping paper

- A gift can be sent to someone whose wallet you do not know. The claim key lives in the link, and the signature is bound to the recipient, so a pending claim cannot be hijacked.
- One paused or blocked stock does not trap the rest of a box. Each token pays out separately with its own gas budget.
- Notes are sealed until the date. Only their hash is onchain.
- Both contracts accept contributions or claims made by a third party on a user's behalf, which opens the door to sponsored gas and agents.
- No upgrades. The owner cannot move anyone's tokens or block a claim.

Details: [engineering notes](docs/engineering.md).

## Contracts on Base mainnet

| Contract | Address | Fee |
| --- | --- | --- |
| GiftBoxes | [`0xb91585304c858a49Cc404F66E9B320B0574Cc051`](https://basescan.org/address/0xb91585304c858a49Cc404F66E9B320B0574Cc051) | none |
| SpecialDateGifts | [`0x711D2254a063D118277A846a8f1E19eB665ad55B`](https://basescan.org/address/0x711D2254a063D118277A846a8f1E19eB665ad55B) | 2.5% on claim, refunds free |

Both are verified on Sourcify with an exact match: [GiftBoxes](https://repo.sourcify.dev/8453/0xb91585304c858a49Cc404F66E9B320B0574Cc051), [SpecialDateGifts](https://repo.sourcify.dev/8453/0x711D2254a063D118277A846a8f1E19eB665ad55B). Solidity 0.8.24, optimizer 200 runs.

## Timeline

- June 2025: development of Celebration Hub begins.
- December 2026: stock gifts from the wallet, Special Date Pools and Gift Boxes go live on Base.

## Next

Planned, not yet built:

- **Gift drops.** Send boxes to many wallets in one transaction, or put N boxes behind one link: first come, first served, one per person, open to anyone, to Farcaster users, or to a list of wallets. Unclaimed boxes go back to the sender.
- **Dream pools.** Crowdfund a dream instead of a date: a trip, a course, a first instrument, a first portfolio for a child. Friends see a progress bar and the owner posts updates; the pool opens when the goal is met.
- **Pools for someone else.** One friend opens a pool for another person's day, everyone chips in, and the gift goes to that person's wallet.
- **Regular gifts.** A small amount of a stock every month into a child's or a friend's piggy bank, opened on a chosen date.
- **Buy and wrap in one step.** Pay for a gift box with USDC or ETH and have it swapped into the stock on the way in, as pools already do.
- **Agents.** Tag an agent on Farcaster or X ("chip in $1 for @alice") and get a link to sign.

## Run the tests

```
npm install
npm test
```

66 tests cover both contracts, including hostile tokens and smart wallet signatures.

## Docs

- [Architecture](docs/architecture.md)
- [Engineering notes](docs/engineering.md)
- [Gift Boxes](docs/gift-boxes.md)
- [Special Date Pools](docs/special-date-gifts.md)
- [Security and limits](docs/security.md)

This repository holds the contracts, tests and documentation. The web app is kept in a separate repository.

Tokenized stocks are not offered to US persons and give no shareholder rights such as voting. Celebration Hub is independent and is not endorsed by Base, Coinbase or any token issuer.
