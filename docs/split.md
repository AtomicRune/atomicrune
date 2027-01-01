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
