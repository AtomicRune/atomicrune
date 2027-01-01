# AtomicRune

Swap BTC for Runes. Nobody holds your coins.

AtomicRune Swap is an atomic-swap protocol between Bitcoin and tokens on Solana (any SPL token, so any bridged Rune). One secret, two locks: the maker locks tokens on Solana behind a hash, the taker locks BTC in a Bitcoin script behind the same hash; revealing the secret on one chain unlocks the other. No bridge, no custodian, no fees, no operator.

- `index.html` the protocol page (www.atomicrune.com). Reads `feed/*.json` for live numbers.
- `app/` the swap app (www.atomicrune.com/app): `index.html` + `swap.js` (bundled from `swap/app/main.js`). Phantom + Unisat.
- `swap/` the protocol: Solana program (`programs/atomicrune_swap`), Bitcoin HTLC client, instruction builders, tests. See `swap/README.md`.
- `mcp/` an MCP server: the protocol as tools for an AI agent. Offers, escrow decoding, HTLC addresses on Bitcoin and Zcash, end-to-end verification. Read-only, one file, no keys. See `mcp/README.md`.
- `docs/monero.md` the Monero leg: a separate program (`3qAd…kS4V`, mainnet) that locks on two ed25519 points instead of a hash, so Monero never runs a script.
- `docs/litecoin.md` the Litecoin leg: the Bitcoin P2WSH script on Litecoin, escrow nonce top byte 3, first mainnet run with receipts. `LITECOIN` network in `swap/client/btc-htlc.js`, reader in `swap/client/ltc-net.js` (litecoinspace, BlockCypher fallback); the verifier, the feed, `/verify` and the MCP tools handle it like the Bitcoin legs.
- `docs/split.md` split settlement: several escrows of one maker behind one hash are one deal. A Rune sale paid part in BTC and part in ZEC, or two Runes for one payment. One rule: the maker claims nothing until every leg is funded.
- `docs/quantum.md` the post-quantum posture, piece by piece: the hashlock holds, the signatures do not, where each leg stands.
- `keeper/` the cron that publishes the feed (`scripts/tick.js`, runs on GitHub Actions every 15 minutes). It also still contains the earlier mining-keeper modules, kept in dry mode and unused by the site.
- `brand/` marks, token image, banner, OG image. `fonts/` Manrope + Spline Sans Mono. `dark/` the earlier dark edition of the page.

Deploy: `vercel deploy --prod --yes` from this folder (the workflow does it after each feed update). Program on mainnet (immutable) and devnet, same ID: `5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U`.
