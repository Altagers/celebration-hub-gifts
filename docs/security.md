# Security and limits

## What the owner can do

| | GiftBoxes | SpecialDateGifts |
| --- | --- | --- |
| Pause new gifts | yes | yes (new pools and contributions) |
| Pause claim, open, withdraw, close | no | no |
| Move users' tokens | no | no |
| Upgrade the code | no | no |
| Other | set the NFT metadata URL | set the fee treasury address (not the rate) |

## Review status

The contracts went through several AI-assisted review passes and have a Hardhat test suite. They have **not** had an independent third-party audit.

## Source and deployment

Both contracts are verified on Sourcify with an exact match: [GiftBoxes](https://repo.sourcify.dev/8453/0xb91585304c858a49Cc404F66E9B320B0574Cc051), [SpecialDateGifts](https://repo.sourcify.dev/8453/0x711D2254a063D118277A846a8f1E19eB665ad55B).

## Known limits

- Rebasing tokens and native ETH are not supported (use WETH).
- Any ERC-20 can be listed, so a gift may contain a worthless or hostile token. Check the token address.
- In SpecialDateGifts all pools of one token share a balance. If a token's balance shrinks by itself, later claimers can receive less than booked.
- Tokenized stocks are issued by third parties, who can pause or block transfers.
- Anyone with a claim link (and its password, if set) can claim that box.
