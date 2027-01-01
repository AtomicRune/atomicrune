# Split settlement

One Rune sale, paid on two chains. Or two Runes for one payment. Since 1 January 2027, with no change to the program.

## The idea

An AtomicRune escrow is a lock behind `sha256(secret)`. The program `5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U` checks one thing on claim: `sha256(preimage) == hash`. It does not care how many escrows carry that hash.

So a maker can lock two escrows behind the **same** hash. Each leg has its own amount, its own price and its own paying chain, chosen with the nonce byte: Bitcoin Taproot (0), Zcash (1), Bitcoin P2WSH (2). The taker accepts both, pays both HTLCs, and waits. The maker claims one paying leg, which reveals the secret; then the other. The taker claims every escrow with that secret. Two legs, one secret, settled together.

A bundle is a client-side convention: **the escrows of one maker that share one hash**. The program never sees it. The readers do: `verify.mjs`, the feed, the `/verify` page and the MCP `bundle` tool group escrows by `(maker, hash)` and show a bundle as one deal.

## The rule

The secret is shared, so the maker's first claim on any paying chain opens **every** escrow of the bundle at once. A leg left unfunded at that moment is tokens given away: its taker learns the secret from the other leg's claim and takes the tokens without having paid.

So the one rule: **the maker claims nothing until every leg is funded and confirmed.** The terminal driver enforces it (`claim-btc` and `claim-zec` refuse until both fundings are in a block). `bundleState()` in `swap/client/bundle.js` returns `claimable: true` only then, and the MCP `verify` tool adds a check, "every leg funded before the secret was revealed", to any escrow that has siblings.

Everything else is the plain protocol, per leg: if the maker never claims, each taker refunds their HTLC after its timelock and the maker refunds each escrow after expiry. If the maker claims one leg and stalls on the other, nothing is lost: the secret is public, every taker claims their tokens, and the maker can still claim the second leg until its refund opens, since only the maker's key plus the secret can spend it.

Do not reuse a hash across unrelated offers. That was always the rule; a bundle is the case where reusing it is the point.

## What it gives

- **Pay in two coins.** A taker holding some BTC and some ZEC buys one Rune without converting first.
- **Two Runes, one payment.** Two escrows on two mints, one leg on Bitcoin. The maker claims once; the taker claims both mints with the same secret.
- **Liquidity split across scripts.** The same sale can take Taproot on one leg and P2WSH on the other.
- **One transaction per side on Solana.** Both locks in one transaction, both accepts in one, both claims in one: the driver does exactly that.

## Code

- `swap/client/bundle.js`: `bundlesOf(escrows)`, `bundleOf(escrows, hash, maker)`, `bundleState(legs, funded)`.
- `swap/client/solana-swap.js`: `listEscrows(conn, { hash })` filters by the hash at byte 144 of the account (`HASH_OFFSET`).
- `swap/scripts/verify.mjs`: a `BUNDLE` section when the escrow has siblings.
- `swap/scripts/index.mjs`: a `bundle` field per row (size, sibling escrows, chains, `allFunded`) and a `bundles` count on the feed; the indexer also reads the Zcash leg now (`zecFund`, `zecClaim`, `zecRefund`, `fundedZats`).
- `mcp/server.js`: `bundle` tool; `escrow` and `verify` report siblings.
- Offline tests in `swap/tests/swap.test.mjs`.

## First run, mainnet, 1 January 2027

One sale of 1,000 test tokens (mint `8QnFSmxgLAq1sRvgsBjVPwMCFkFa9RBmzQWrQX1wdcZm`), paid 1,500 sats on Bitcoin and 60,000 zats on Zcash. Same maker, same taker, one hash `d6962f6d…aeeade`, one secret `e0c68387…a92e0`. Test amounts, real chains, every receipt public.

| step | chain | receipt |
|---|---|---|
| lock, both escrows in one transaction | Solana | `3N5w9tqyEnrfPVVeJE3sgUCTuC6ezHqX4wzA9JheZ6BV6pKdFzrpNcMNFZvjfMk17mFUhZGaycSVU7PxUzKTQuRL` · 19:00 UTC |
| escrow A, 500 tokens for 1,500 sats, nonce byte 2 (P2WSH) | Solana | [`8KASWEEV8v15TovYgRxeGLc5BveYfnDU5fHXgBxVYnng`](https://www.atomicrune.com/verify?escrow=8KASWEEV8v15TovYgRxeGLc5BveYfnDU5fHXgBxVYnng) |
| escrow B, 500 tokens for 60,000 zats, nonce byte 1 (Zcash) | Solana | [`AR1irFS5LiPLarN9BX6XfjuWE34o8gYQAY16U3yyWXSK`](https://www.atomicrune.com/verify?escrow=AR1irFS5LiPLarN9BX6XfjuWE34o8gYQAY16U3yyWXSK) |
| accept, both escrows in one transaction | Solana | `4fzXx6Fwk2vGzfZMkAWT7vBQwEb3J7kqjyYoPMoTMix3WZdN9DYUoiiK4gunEBkWquYD5E7ZsmoSUqoGMMPfktzX` |
| fund leg A, 1,500 sats to `bc1qjy5eeyj3ffnpe6hetvv86aspn7v63rg89gg9n2srt5nmq5xvgvnsexkmu0` | Bitcoin | `3d908412ca24541cdcfcd8888f9330b0fedd4f7e4ac05ebf9c94f7d18d145f9b` · block 982,650 · fee 320 sats |
| fund leg B, 60,000 zats to `t3XSwrJtKma7mhqZsr1WnJYpNr8z6uUoPUy` | Zcash | `4850c0ddd17d35dab8e0af5d509dd8d924f285b95b83cade0a525b758308830b` · block 3,739,076 · fee 10,000 zats |
| claim leg A with the secret (first claim: the secret is now public) | Bitcoin | `433c2e6d09185d92dbaa96d6c6ff99a9387e61fb5b2a3aa3692e678cb524fb16` · block 982,651 · witness sig · secret · 01 · script |
| claim leg B with the same secret | Zcash | `eb13eff98fb1325e6a55d4bedaab2640d8d50a19112d6394066bdb22bde97d1f` · block 3,739,130 · v5, ZIP-244 |
| claim both escrows in one transaction | Solana | `29sYGYRjLPj5fJ2GSYFGRdUMTfeeqBdYR1g7kJzPg2E2U6qumsxrwbEYDmuFnao7eTnWbibLt9u6BWkXRbqqi4td` · 19:22 UTC |

22 minutes from lock to the last claim. The driver refused to claim until both fundings were in a block, per the rule. `verify.mjs` on either escrow prints the `BUNDLE` section and ends `consistent`; the feed carries both rows with `bundle` set. Escrow B is also the first Zcash-paid escrow of the program on Solana mainnet (the 22 December run used the devnet deployment for the Solana side).
