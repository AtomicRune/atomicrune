# The Monero leg

Status: in development. Program `3qAdMKWuvbj7X4BbaP56Y5Px572yF71jgf8B9SAzkS4V` on devnet, tested end to end on a local validator. Mainnet after a stagenet run. The live program `5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U` (BTC and ZEC) is not touched: this is a second, smaller program next to it, and one more option for the taker.

## Why not a hash lock

Every other AtomicRune leg works the same way: the maker locks tokens behind `sha256(secret)` on Solana, the taker locks coins behind the same hash on Bitcoin or Zcash, and whoever claims first publishes the secret. That needs a script on the paying chain that can check a hash. Monero has none. There is no HTLC on Monero and never will be.

So the whole lock moves to the chain that can run code. Monero contributes one fact: it signs on ed25519, the same curve Solana uses, so a scalar `k` and its point `K = k·G` mean exactly the same thing on both chains.

## The design

The escrow stores two public points instead of a hash:

| field | who sets it | meaning |
|---|---|---|
| `maker_point` | maker, at `lock` | `K_m = k_m·G`, the maker keeps `k_m` |
| `taker_point` | taker, at `accept` | `K_t = k_t·G`, the taker keeps `k_t` |

The taker pays XMR to the standard Monero address whose **spend key is `K_m + K_t`** (so the private spend key is `k_m + k_t`, and nobody has it) and whose **view key both sides derive from the two points** (`hash_to_scalar("AtomicRune/xmr/view" ‖ K_m ‖ K_t)`), so both can watch the funds land.

Then the program forces exactly one scalar into the open:

- `claim(k_t)`: the tokens go to the taker only if `k_t·G == K_t`, checked by Solana's curve25519 syscall. `k_t` is stored in the escrow. The maker reads it, adds its own `k_m`, and now holds the full spend key: it restores any Monero wallet from keys and sweeps the XMR.
- `refund(k_m)`: after expiry, the tokens go back to the maker only if `k_m·G == K_m`. `k_m` is stored. The taker, if it had paid, adds its own `k_t` and sweeps the XMR back.

Both exits run through the program, so exactly one of `k_m`, `k_t` ever becomes public and exactly one party ends up with both halves. Atomicity holds the same way it does on the hash legs: the only way to take the tokens is to hand the other side the key to the coins.

Monero never runs a line of code. No adaptor signatures, no multisig session, no protocol between the parties beyond reading the escrow.

## The four moves

```
1. maker   lock(amount, K_m, expiry, want_piconero, xmr_net)     tokens into the vault
2. taker   accept(K_t)                                          swap address now fixed by chain data
           pays XMR to that address                             watched by both through the shared view key
3. taker   claim(k_t)                                           tokens out, k_t on chain
4. maker   wallet from (k_m + k_t, view key), sweep              XMR out
   or, after expiry:
3'. maker  refund(k_m)                                          tokens back, k_m on chain
4'. taker  wallet from (k_m + k_t, view key), sweep              XMR back
```

`xmr_net` is 0 mainnet, 1 stagenet, 2 testnet, so the address is fully determined by the escrow. Expiry bounds are the same as the hash program: 30 minutes to 14 days.

## What the program checks

- Points are on the curve and canonically encoded (`y < p`). The syscall alone accepts non-canonical encodings that no scalar can ever reproduce; the program rejects them, so an escrow can never be born unclaimable by encoding.
- Scalars must be canonical (`< l`), otherwise the multiplication fails and the instruction fails.
- Only the taker that accepted may claim, even if someone else learns `k_t`.
- No second accept, no claim before accept, no claim after expiry, no refund before it.

`swap/tests/xmr.test.mjs` walks all of it on a local validator: 22 checks, including the refund path on a build with a 10-second minimum lock (`--features short-lock`, test builds only).

## What this leg is honest about

- **Not post-quantum.** The hash legs rest on sha256. This one rests on the discrete log of ed25519: a large quantum computer running Shor would derive `k_m` and `k_t` from the two points in the escrow and could spend the swap address. Same exposure as any Monero key, but it has to be said: this leg does not share the hash lock's posture described in `docs/quantum.md`.
- **The swap address is watchable.** The view key derives from two public points, so anyone who reads the escrow can see the XMR arrive and leave. The payer's other funds stay private through Monero's own ring signatures and stealth addresses; the swap itself is not hidden from someone who knows where to look. For a swap, that is a feature: both sides and any verifier can confirm the payment.
- **No public explorer.** Monero has no address pages. The receipt of a swap is the Solana side (escrow, points, revealed scalar) plus, if the payer chooses, the transaction id and tx key, which prove a payment to an address to anyone who checks them against a node.
- **Griefing costs the griefer.** A maker that locks behind a `K_m` it cannot open loses its own tokens (no refund without `k_m`). A taker that accepts and never pays only delays the maker until expiry.

## First run, 25 December 2026 (stagenet)

The whole loop, once, with worthless coins. Monero side on stagenet, Solana side on a local validator running the production build of the program (devnet deployment is next; every Solana step below is the same instruction the devnet run will use).

| step | where | receipt |
|---|---|---|
| maker half | local | `K_m = 69a2e7732e2f5f2dba741923fa184e8d858859089cec48de4b3577832b3ec97c` |
| taker half | local | `K_t = f1defb719ecd6d09d3868137c9663ec5669ef50cfe384e9363c76c769a40f47e` |
| swap address | derived | `54PAuozB9oaN2SkJ4VMAG6W6TrQotyZPCMzsNUSpuSknb6D6HRJpCYjfQmk99qKnT3Mztxx697EzNX7HgJx7UuFN3Qr5GRc` (stagenet), view key `0ed8ee71096ad866be48c78e532de23ee9571010bdd0a6d395cb2fa085e8f002` |
| XMR in | stagenet | tx `4d8e005871c8b9abbf2f28720cc4e6c6df94efd0226f444896e80000d649e39b`, block 2 280 079, 0.1 XMR from the xmr-tw.org faucet |
| lock | Solana | escrow `Dk2JrRZBKfVccXPk1iK4PDMhD1hxkaTgxZmTYG6SPNhp`, 100 000 000 base units of a test mint, wants 0.1 XMR |
| accept | Solana | `K_t` recorded; the address rebuilt from chain data matched the one the faucet had paid |
| claim | Solana | `k_t = 016f7d21a7e5c3146aae96e44fbc5eb7d29a3e592e8cb7c24bb060bec612f302` on chain, tokens to the taker |
| sweep | stagenet | the maker added its `k_m` to the `k_t` it read from the escrow, restored a wallet from the two keys, and sent everything back to the faucet: tx `7243ead92ab2731ce35d28373350ad2fe7798ad47009d5ef476c610b64bb2d24`, fee 0.00003048 XMR, tx key `8707a23245c316d016d093e2892d581ec276b161b6d3e908f9be2d58ada5b504` |

Check it yourself: any stagenet node returns both Monero transactions (`get_transactions`), the tx key proves the sweep paid the faucet's return address `54met3zKz82aisZhYYwKTPUJvCLfyDFuVRpcoM24DKabY2wfN63x1d5HWqr8QvzeY2a13ScJuVFQsbC5GgRBpTXfEEoPGgv`, and `swap/client/xmr.js` recomputes the swap address from the two points above. A wallet restored from spend key `k_m + k_t` and the view key shows the 0.1 XMR arriving and leaving; the wallet library (monero-ts) derived the same address from those keys on its own, which is an independent check of the address code.

What the run did not show yet: the Solana receipts on a public cluster. That is the devnet deployment, next.

## Code

- `swap/programs/atomicrune_xmr/src/lib.rs` the program, 4 instructions, one curve check.
- `swap/client/xmr.js` keys, scalars, points, the Monero base58 and standard address, the shared view key, the full spend key after a reveal. Checked against 1,237 vectors from Monero's own `tests/crypto/tests.txt` (`secret_key_to_public_key`, `check_key`, `check_scalar`, `hash_to_scalar`) and the Monero donation address round trip.
- `swap/client/solana-xmr.js` the instructions and the escrow decoder.
- `swap/client/xmr-net.js` a public node: height, fee estimate, a transaction by id.
- `swap/scripts/xmr.mjs` the leg from the terminal: keys, lock, accept, claim, refund on Solana; watch and sweep through a wallet restored from the two keys.
- `mcp/server.js` tool `xmr`: the design, an escrow decoded with its swap address and who can sweep, or an address computed from two points.

## Next

- The same run on devnet, so the Solana receipts are public too.
- `app` option "pay in XMR" and the Monero section on `/verify`.
- Mainnet deployment with the upgrade authority burned, like the hash program.
