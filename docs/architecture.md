# Architecture

```mermaid
flowchart LR
  U[Giver / recipient wallet] --> W[Web app]
  W -->|wrap, claim, open| GB[GiftBoxes]
  W -->|create, contribute, claim| SP[SpecialDateGifts]
  W -->|swap USDC or ETH| K[KyberSwap router]
  W --> DB[(App database: cards and notes)]
  GB --> T[ERC-20 tokens, e.g. tokenized stocks]
  SP --> T
```

## On chain

Token custody, dates, recipients and refunds. Neither contract is upgradeable.

## Off chain

Wrapping paper, the piggy-bank look, stickers and note text are kept in the app database. The chain stores a reference or a hash, so a revealed note can be checked against it.

## Paying with another coin

In a pool, a friend can pay with USDC or ETH. The app swaps into the listed token through the KyberSwap router on Base (0.5% slippage limit), then adds the result to the pool. The app only sends swap calls and approvals to that router address.
