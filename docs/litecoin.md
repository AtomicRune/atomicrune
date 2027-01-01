# The Litecoin leg

Status: live on mainnet since 1 January 2027, on the same immutable program `5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U`. Fourth paying chain after Bitcoin (Taproot and P2WSH) and Zcash; Monero has its own program.

## What it is

The Bitcoin P2WSH witness script, byte for byte, on Litecoin:

```
OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <maker> OP_CHECKSIG
OP_ELSE <n> OP_CHECKSEQUENCEVERIFY OP_DROP <taker> OP_CHECKSIG OP_ENDIF
```

Litecoin has had CSV since 2016 and SegWit since 2017, so nothing in the script changes. What changes is the address prefix (`ltc1q`), the explorer, and the clock: blocks come every 2.5 minutes, so the same CSV count is a quarter of the wall-clock window it gives on Bitcoin. The maker picks the leg at lock with the escrow nonce's top byte set to 3 (`nonceFor('ltc')`); the program never reads it.

## Code

- `swap/client/btc-htlc.js`: `LITECOIN` network parameters; `makeHtlcWsh`, `buildClaimWsh`, `buildRefundWsh` take them as `network`.
- `swap/client/ltc-net.js`: reads litecoinspace.org (a mempool instance, same JSON) and falls back to BlockCypher, mapped to the mempool shape, so the Bitcoin readers work unchanged. The BlockCypher address index lags its transaction index by minutes; the reader asks the transaction itself before calling a utxo unconfirmed.
- `swap/scripts/verify.mjs`, `swap/scripts/index.mjs`, `/verify`, the home ledger and the MCP tools (`htlc_address`, `secret`, `chains`, `escrow`, `verify`, `bundle`) handle `ltc` like the Bitcoin legs. Feed rows carry `fundedLits` and `ltcFund` / `ltcClaim` / `ltcRefund` receipts.
- Offline tests in `swap/tests/swap.test.mjs`: the Litecoin witness script equals the Bitcoin one, the address has the `ltc1q` prefix, the claim witness is the same four items.

## First run, mainnet, 1 January 2027

1,000 test tokens (mint `8QnFSmxgLAq1sRvgsBjVPwMCFkFa9RBmzQWrQX1wdcZm`) for 200,000 litoshis (0.002 LTC). Test amounts, real chains, every receipt public. Secret `8cfa9985…3c60`, hash `fcac15f7…0757`.

| step | chain | receipt |
|---|---|---|
| lock | Solana | escrow [`44XbX4h89sSpM2DRixtXh5hRFjXkDgyBmGByZkYkAbiA`](https://www.atomicrune.com/verify?escrow=44XbX4h89sSpM2DRixtXh5hRFjXkDgyBmGByZkYkAbiA) · tx `2LM1bCXQ3F5CeX88XVd2sXZKTNbRc3rrcqwXqXY9FrHeJAJ3UEWutVZRzosEipcCEUU7SM3m7QJsDVuRYyQgHDxN` · 19:52 UTC |
| accept | Solana | `3JdGEGYVXgGtmifmuC3K6ehy6Bybt4DYiPy8Skbj9oeW7pgBbNA3j6qFUck4nQtKGqFJz7B4dFNRUWDtTUwwMccr` |
| fund, 200,000 lits to `ltc1qzh0wud8amcwftazgf6l9grma2wp5smh2gchchsx3tg8vgu5nztes35rkk8` | Litecoin | `5d6871c28fe2b59e317410fb4ee934de81bdd591c754e86739950277798be377` · block 3,240,324 · fee 1,600 lits |
| claim with the secret | Litecoin | `a4453d35310d5497a87c6cc79de839c95b3d79ab8e16954c151582ffd07ceb42` · block 3,240,326 · fee 1,700 lits · witness sig · secret · 01 · script |
| claim with the same secret | Solana | `5YW4eHpL5WBaAtyBotM5xkjTwArSNYor9XHvR8CYWsmr8RuKEhS8qcSHYbfb3uk66JsGmszPrAF1cF1xiTYD8Egf` · 20:00 UTC |

Eight minutes from lock to the Solana claim. `verify.mjs` ends `consistent`: same secret on Litecoin and Solana. litecoinspace.org was down during the run; every read went through the BlockCypher fallback.
