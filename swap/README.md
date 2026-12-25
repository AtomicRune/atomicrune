# AtomicRune Swap

Atomic swaps between Bitcoin and tokens on Solana (any SPL token, so any bridged Rune), by hashlock. No bridge, no custodian, no fees, no operator.

```
maker (has Runes, wants BTC)                      taker (has BTC, wants Runes)
  1. lock(amount, hash=sha256(s), expiry) ──▶ Solana program: escrow PDA + vault
                                              2. pay sats to Taproot HTLC(hash, maker_key, taker_key, N blocks) ◀──
  3. claim BTC: spend the HTLC revealing s ──▶ Bitcoin
                                              4. claim(s) on Solana: tokens move to the taker ◀──
  timeouts: expiry returns the Runes to the maker · N blocks return the BTC to the taker
```

## Layout

- `programs/atomicrune_swap/` the Solana program (Rust, anchor-lang). Four instructions: `lock`, `accept`, `claim`, `refund`. The escrow account is the order. Preimage is stored on chain at claim.
- `client/solana-swap.js` instruction builders and account decoder (Anchor-compatible discriminators, no IDL needed).
- `client/zec-htlc.js` the Zcash leg: a P2SH HTLC on the transparent pool (`t3…`), claim leaf `OP_SHA256 <h> OP_EQUALVERIFY <maker> OP_CHECKSIG`, refund leaf `<locktime> OP_CLTV OP_DROP <taker> OP_CHECKSIG` (Zcash has no OP_CSV, so the refund is an absolute unix time derived from the escrow: `acceptedAt + btc_csv_blocks × 600`). Builds and signs v5 transactions per ZIP-244 with no Zcash library (BLAKE2b digests, ECDSA). Tested against the official `zcash-test-vectors` (`tests/zip_0244.json`). The chain the taker pays on is the top byte of the escrow nonce: 0 Bitcoin, 1 Zcash. Reads go through Zcash Explorer (`mainnet.zcashexplorer.app`), broadcast through lightwalletd gRPC (`zec.rocks`), see `client/zec-net.js`. The consensus branch id comes from the chain's live upgrade table (NU8 since block 3,685,000); a wrong one is rejected by the node. First mainnet claim: `431f3e6a…6c7d` (block 3,705,070).
- `client/btc-htlc.js` the Taproot HTLC: claim leaf `OP_SHA256 <h> OP_EQUALVERIFY <maker> OP_CHECKSIG`, refund leaf `<n> OP_CSV OP_DROP <taker> OP_CHECKSIG`, NUMS internal key; claim/refund PSBT builders; preimage extraction from a witness.
- `app/main.js` the browser app (Phantom + Unisat), bundled with esbuild to `../app/swap.js`; the page is `../app/index.html`, served at www.atomicrune.com/app.
- `scripts/index.mjs` the read-only indexer that writes `../feed/swaps.json` (GitHub Actions, every 15 min). `scripts/verify.mjs <escrow> [secret]` verifies one swap on both chains from the terminal (`npm run verify -- <escrow>`).
- `app/verify-entry.js` the Bitcoin half of `../verify/index.html`, bundled to `../verify/htlc.js` (`npm run build:verify`).
- `scripts/zec.mjs address|status|claim|refund <escrow>` the Zcash leg from the terminal, through Blockchair (read utxos, broadcast). `--send` to broadcast, dry run otherwise.
- `tests/zec.test.mjs` ZIP-244 txid and signature digests against the official vectors, address encoding against mainnet samples, claim and refund built and verified.
- `programs/atomicrune_xmr` the Monero leg: a separate, smaller program (point lock instead of hash lock). `client/xmr.js` Monero keys and addresses (keccak, base58, ed25519, checked against Monero's own test vectors), `client/solana-xmr.js` its instructions, `client/xmr-net.js` a public node, `tests/xmr.test.mjs` the end-to-end on a local validator. See `../docs/monero.md`.
- `scripts/xmr.mjs keys|lock|accept|claim|refund|watch|sweep` the Monero leg from the terminal: Solana steps on devnet, and a wallet restored from the two keys (monero-ts, `MONERO_TS` points at its `dist/index.js`) to watch the swap address and sweep it. Keys in `scripts/.xmr-test.json`, gitignored.
- `tests/swap.test.mjs` offline Bitcoin tests, and the devnet end-to-end (`--devnet`): lock, wrong preimage rejected, claim, refund guard, expiry guard, listing.

## Build and deploy

```bash
# toolchain: rustup + Solana CLI (cargo build-sbf). No Anchor CLI needed.
cargo build-sbf --manifest-path programs/atomicrune_swap/Cargo.toml
solana program deploy target/deploy/atomicrune_swap.so --program-id target/deploy/atomicrune_swap-keypair.json -u devnet
npm test                 # Bitcoin HTLC, offline
npm run test:zec         # Zcash HTLC, offline, official ZIP-244 vectors
npm run test:devnet      # full flow on devnet (needs a funded deployer keypair)

# Monero leg (separate program, in development)
cargo build-sbf --manifest-path programs/atomicrune_xmr/Cargo.toml
solana-test-validator --reset --bpf-program 3qAdMKWuvbj7X4BbaP56Y5Px572yF71jgf8B9SAzkS4V target/deploy/atomicrune_xmr.so
npm run test:xmr         # lock, accept, claim with k_t, every rejection; add --short-lock on a build with --features short-lock for the refund path
npx esbuild app/main.js --bundle --format=iife --platform=browser --minify --inject:./app/shim.js --alias:node:crypto=./app/crypto-shim.js --outfile=../app/swap.js
```

Program ID on mainnet and devnet: `5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U`. The mainnet deployment has its upgrade authority burned (`solana program set-upgrade-authority --final`), so the code can never change. `app/index.html` points `ATOMICRUNE_SWAP` at mainnet; set `network:'devnet'` to test.

## Safety rules the app enforces

- Expiry between 30 minutes and 14 days (program).
- The taker's BTC refund (N blocks) must open before the maker's expiry, with at least an hour on each side (app calculator).
- The maker's secret is generated in the browser and stored only in `localStorage` under the escrow address.
- Anyone can finish a taker's Solana claim once the preimage is public on Bitcoin, as long as the expiry has not passed.
