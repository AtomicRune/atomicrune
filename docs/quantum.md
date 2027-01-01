# Post-quantum posture

What a large quantum computer would break in AtomicRune, and what it would not. Stated plainly, because "quantum resistant" is a claim that has to be cut into pieces before it means anything.

The MCP server has this as a tool: `quantum` returns the map below, and `quantum { address }` reads one swap from the chains and reports its real exposure: which keys were public since when, whether the HTLC had a key path, how many seconds the coins sat in it.

## The lock holds

The swap is held together by one thing: `sha256(secret)`, with a 32-byte random secret. Grover's algorithm halves the exponent of a preimage search and does nothing more. 2^256 becomes 2^128, which is out of reach for any machine, quantum or not. The hashlock does not depend on a curve. Atomicity does not depend on a curve either: one secret opens both sides, or neither opens. The refund timelocks are consensus rules, not cryptography.

| piece | primitive | classical | with Grover | verdict |
|---|---|---|---|---|
| hashlock | sha256, 32-byte secret | 2^256 | 2^128 | resistant |
| atomicity | same hash on both chains | | | resistant |
| timelocks | OP_CSV, OP_CLTV, Solana clock | | | not cryptography |

## The keys do not

Every signature in the protocol is on a curve that Shor's algorithm breaks, given a large fault-tolerant quantum computer. No such machine exists today.

| chain | signature | public since |
|---|---|---|
| Solana | ed25519 | maker key in the escrow from lock, taker key from accept |
| Bitcoin | schnorr on secp256k1 | the maker x-only key is stored in the escrow from lock; the output key is in the scriptPubKey from funding |
| Litecoin | ecdsa on secp256k1 | the Bitcoin P2WSH script, byte for byte: only `sha256(script)` is on chain until the spend |
| Zcash | ecdsa on secp256k1 | the maker x-only key is stored in the escrow from lock; only HASH160(script) is on chain until the spend |

## Where each leg stands

**Bitcoin, P2TR.** The output key `Q = H + t·G` sits in the scriptPubKey from the moment the taker funds. A Taproot output can be spent by key path, so a key path exists. The internal key `H` is the BIP-341 NUMS point: nobody holds its private key today, and that is what makes the key path unusable. Shor would derive it. So on Bitcoin the quantum steal is a key-path spend at any moment while the HTLC is funded, with no secret needed.

**Zcash, P2SH.** Only `HASH160(redeemScript)` is on chain until the spend. The public keys appear in the spending input. The quantum steal needs the maker key, which is in the Solana escrow from lock, plus the secret, which the claim puts in the mempool. The window is the seconds between the claim broadcast and its block.

**Solana.** The escrow stores both parties' keys. The program checks signatures with ed25519. A derived maker key could claim or refund in the maker's place once the secret is public.

## The attack, in one line

Derive the maker key from the escrow, wait for the claim to reveal the secret in the mempool, outbid the claim with a competing spend. On Bitcoin Taproot, skip all of that and spend the key path. On Bitcoin P2WSH and on Zcash there is no key path to spend.

## What limits it today

- Fresh keys for every swap. A key that signs once and is never reused is exposed for one swap, not forever.
- Short refund windows. The coins sit in the HTLC between funding and claim: minutes. The first mainnet swap, escrow `Bm764pgCH81YcXCzh1faimDCy5Cmvv3dFpqs7itpN9Ht`, had its HTLC funded at block 980950 and claimed at 980952: 379 seconds.
- Small amounts, by design of the first swaps.

**Bitcoin, P2WSH** (since 28 December 2026). The same two spends in one witness script, `OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <maker> OP_CHECKSIG OP_ELSE <n> OP_CHECKSEQUENCEVERIFY OP_DROP <taker> OP_CHECKSIG OP_ENDIF`, behind `sha256(script)` in the scriptPubKey. No output key, no internal key, no key path: until the spend the chain shows a hash and nothing else. The quantum steal falls back to the Zcash one, derive the maker key and outbid the claim in the seconds before its block. The maker chooses it at lock with the escrow nonce's top byte set to 2 (`nonceFor('wsh')`), and every reader, the `/verify` page, `verify.mjs`, the feed and the MCP tools, rebuilds the P2WSH address from the same four escrow fields. The Solana program is untouched: it never looks at the nonce. Code: `makeHtlcWsh`, `buildClaimWsh`, `buildRefundWsh` in `swap/client/btc-htlc.js`; the keys are the escrow's x-only keys lifted to even y, and a signer whose key has odd y signs with the negated private key (`evenPrivateKey`). Offline tests in `swap/tests/swap.test.mjs`.

**Litecoin** (since January 2027). The same P2WSH witness script with the `ltc1q` prefix, chosen with the escrow nonce's top byte set to 3 (`nonceFor('ltc')`). Same exposure as Bitcoin P2WSH: no key path, keys appear only in the spending input. Blocks come every 2.5 minutes, so the same CSV count is a quarter of the wall-clock window; the readers rebuild the address with `LITECOIN` network parameters and read litecoinspace.org, or BlockCypher when it is down (`swap/client/ltc-net.js`).

First mainnet run, 28 December 2026: escrow `7Vw56kVcF4pjxTEK7cHSSrYadyAbQDNbPvJmKrrgVqga` (lock `4m5VW394…UxwW`, accept `2Rxu688v…fNFm`, claim `3WCGuhTy…DVid`), P2WSH address `bc1qvp703xu2ffkz8pksz9cqxkfu75szznp883w48je003hzaysjvm2q4c9jvz`, funded with 2,000 sats at block 982063 (`dfc3018e…0d99`), claimed at block 982064 (`0371bc50…9ca2`, witness: signature · secret · 01 · script), 443 seconds in the script. `verify.mjs` reads it as consistent, same secret on both chains.

## Next

The signatures stay on secp256k1 until Bitcoin itself has a post-quantum output type.
