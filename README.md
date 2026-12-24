# AtomicRune

**Settlement by preimage. BTC ⇄ Runes, no bridge.**

**$ATOMICRUNE** · CA `9LyFrnsTJCF9byFNbmsd8sDDdfXMkbehBs3KimxpRUNE` · Program `5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U` (mainnet, immutable) · [atomicrune.com](https://www.atomicrune.com)

AtomicRune is an atomic-swap protocol between Bitcoin and tokens on Solana (any SPL token, so any Rune that has been brought to Solana). A swap is two locks that only open with the same secret: the maker locks tokens in a hash-locked escrow PDA on Solana, the taker locks BTC in a Taproot HTLC behind the same SHA-256 hash. Claiming one side publishes the preimage that opens the other. If anyone stalls, timelocks refund both sides. No bridge, no custodian, no fees, no operator.

Live at [atomicrune.com](https://www.atomicrune.com) · app at [atomicrune.com/app](https://www.atomicrune.com/app) · [@TryAtomicRune](https://x.com/TryAtomicRune)

## How a swap settles

1. **lock** (Solana): the maker moves tokens into a vault owned by the escrow PDA and stores `sha256(secret)`, the amount, the sats wanted, their Bitcoin x-only key and an expiry.
2. **accept** (Solana): a taker records the Bitcoin key their refund path will use. Both sides can now derive the same Taproot address from on-chain data.
3. **fund** (Bitcoin): the taker sends BTC to that address. Claim leaf: `OP_SHA256 <hash> OP_EQUALVERIFY <maker_key> OP_CHECKSIG`. Refund leaf: `<n> OP_CHECKSEQUENCEVERIFY OP_DROP <taker_key> OP_CHECKSIG`. Internal key is an unspendable NUMS point.
4. **claim BTC** (Bitcoin): the maker spends the claim leaf, which puts the preimage in the witness, in public.
5. **claim** (Solana): the taker presents the preimage; the program checks `sha256(preimage) == hash` and the expiry, pays out the tokens and stores the preimage on chain.
6. **refund**: after expiry the maker can take the tokens back; after `n` blocks the taker can take the BTC back.

The taker's Bitcoin refund must open before the maker's Solana expiry, with margin on each side. The app enforces the spacing before anything is signed.

## Repository

- `swap/` the protocol. `programs/atomicrune_swap` is the Solana program (Anchor 0.31, four instructions: `lock`, `accept`, `claim`, `refund`, expiries bounded between 30 minutes and 14 days, no admin). `client/` holds the Bitcoin HTLC builder (bitcoinjs-lib, Taproot) and the IDL-less Solana instruction builders. `tests/` runs a full swap on devnet. See `swap/README.md`.
- `app/` the swap app: `index.html` plus `swap.js`, bundled from `swap/app/main.js`. Phantom for Solana, Unisat for Bitcoin. Secrets are generated in the browser and never leave it.
- `mcp/` an MCP server: the protocol as tools for an AI agent. Offers, escrow decoding, HTLC addresses on Bitcoin and Zcash, end-to-end verification. Read-only, one file, no keys. See `mcp/README.md`.
- `docs/quantum.md` the post-quantum posture, piece by piece: the hashlock holds, the signatures do not, where each leg stands.
- `index.html` the protocol page. `coins.js` and `vendor/three.min.js` render the glass rings. `feed/` holds the JSON the page reads for live numbers.
- `brand/` marks, banner and token image. `fonts/` Manrope and Spline Sans Mono.

## Program

Mainnet and devnet, same ID: `5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U`. The mainnet deployment is immutable: its upgrade authority is burned, so the code can never change. Deploy signature `5FFgksbnsTcnpV4JXdUmxuVJAhHVUfvAYZyL8TkjzxNhLhFAn1KzVFL8iRoVbJ3Wtwyz1CVQZ8dqW6bbL2SfQRrr`.

Token: `$ATOMICRUNE`, mint `9LyFrnsTJCF9byFNbmsd8sDDdfXMkbehBs3KimxpRUNE`. The token opens the relay API and priority listing in the app. The protocol does not need it to swap.

## Build

```bash
cd swap
npm install
cargo build-sbf --manifest-path programs/atomicrune_swap/Cargo.toml   # the program (rustup + Solana CLI, no Anchor CLI needed)
npm test                                                              # Bitcoin HTLC tests, offline
npm run test:devnet                                                   # full swap on devnet, needs a funded keypair at ~/.config/solana/id.json
npx esbuild app/main.js --bundle --format=iife --platform=browser --minify --inject:./app/shim.js --alias:node:crypto=./app/crypto-shim.js --outfile=../app/swap.js
```

## Disclaimer

Open-source software with no operator, no admin keys and no fees. You interact directly with the Bitcoin and Solana networks and are responsible for your keys, your timelocks and your fees. Nothing here is financial advice.

MIT License.
