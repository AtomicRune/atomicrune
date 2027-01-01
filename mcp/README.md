# AtomicRune MCP server

Gives an AI agent the protocol as tools. The agent reads the open offers, decodes any escrow, rebuilds the address the taker has to pay on Bitcoin or Zcash from the on-chain data, and verifies a finished swap end to end: funding, claim, and the secret checked against the hash on both chains.

Read-only. No keys, no API keys, no accounts. Every answer is read straight from Solana RPC, mempool.space, the Zcash Explorer and a public Monero node, the same sources the [verify page](https://www.atomicrune.com/verify) uses. Plain JSON-RPC over stdio, no SDK: `server.js` is one file.

## Install

```sh
git clone https://github.com/AtomicRune/atomicrune
cd atomicrune/swap && npm install      # the protocol's own libraries; mcp/ has nothing of its own
cd ../mcp && npm test                  # offline check of the server
```

Claude Desktop (`claude_desktop_config.json`), Claude Code (`.mcp.json`) or Cursor:

```json
{
  "mcpServers": {
    "atomicrune": {
      "command": "node",
      "args": ["/absolute/path/to/atomicrune/mcp/server.js"]
    }
  }
}
```

Optional environment: `SOLANA_RPC` (default `https://api.mainnet-beta.solana.com`), `ZEC_EXPLORER`, `ATOMICRUNE_FEED`, `XMR_NODE`.

## Tools

| Tool | What it does | Reads |
|---|---|---|
| `protocol` | the program id, the two scripts, the timelock rule, the links. Call it first | nothing |
| `offers` | open offers, accepted ones, settled swaps with receipts and fees | the ledger feed, or every escrow on chain |
| `escrow` | one escrow decoded: parties, amount, sats wanted, hash, secret if claimed, expiry, chain, and the HTLC address once a taker has accepted | Solana |
| `verify` | the whole swap: escrow, HTLC rebuilt, funding and spend on BTC or ZEC, secret extracted from the claim and checked on both chains. Each check is pass or fail | Solana + Bitcoin or Zcash |
| `bundle` | split settlement: the escrows of one maker behind one hash read as one deal. Every leg with its chain, state, price and HTLC funding, and whether the maker may claim yet (only once every leg is funded) | Solana + Bitcoin or Zcash |
| `htlc_address` | the address for a hash, two keys and a refund delay, computed locally: Bitcoin Taproot (`btc`), Bitcoin P2WSH with no key path (`wsh`), Litecoin (`ltc`, the same P2WSH script) or Zcash (`zec`). Check an address before paying it | nothing |
| `secret` | a fresh secret, its hash and a nonce for `btc`, `wsh`, `ltc` or `zec`, for a maker about to lock. Returned to the caller only, never stored | nothing |
| `chains` | Solana slot, Bitcoin height and fee hints, Litecoin height, Zcash height and active upgrade, Monero height | all of them |
| `xmr` | the Monero leg: how it works; an XMR-program escrow decoded with the swap address rebuilt from its two points, the revealed scalar and who can sweep; or an address computed locally from two points | nothing, or Solana |
| `quantum` | post-quantum posture: what a quantum computer would break here and what it would not. With an address: that swap's live exposure, keys public since when, key path or not, seconds the coins sat in the HTLC | nothing, or Solana + Bitcoin or Zcash |

## What an agent can do with it

- Answer "is this swap real?" with block numbers, not opinions: `verify` on the escrow address.
- Check that the address a counterparty sent matches the escrow it claims to belong to: `escrow` gives the rebuilt address, `htlc_address` recomputes it from parameters.
- Watch the book: `offers` with `status: "open"`.
- Ask the uncomfortable question: `quantum` with an escrow address says which keys were exposed, since when, and for how long the coins sat. See `docs/quantum.md`.
- Check a Monero swap address before paying it: `xmr` with the escrow address, or with the two points.
- Prepare a lock: `secret` for the hash and nonce, `chains` for expiries and fees. Signing stays in the agent's own wallet; this server never holds a key.

## Example

```
verify { "address": "Bm764pgCH81YcXCzh1faimDCy5Cmvv3dFpqs7itpN9Ht" }
→ consistent: true
  escrow owned by the program            5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U
  secret on Solana opens the hash        38f3de1c…0d71ff
  HTLC address rebuilt from on-chain data bc1pheek7xae2g30dq3hnsyqmzcng0c94e4plp5q7psr3ccu66rhf98s6et6wt
  HTLC funded on BTC                     da9beabb…047f45 · 5839 sats · block 980950
  HTLC claim seen                        af7b72f4…171d84 · block 980952
  secret on BTC opens the hash           38f3de1c…0d71ff
  same secret on both chains             true
```

## Trust

The server computes addresses and hashes locally and reads public chains. It cannot sign, send or move anything. Point `SOLANA_RPC` at your own node if you do not want to trust the public one. The Zcash reads go to a public explorer; the address and the secret check do not depend on it being honest, only the funding and spend information does, and both carry transaction ids you can check elsewhere.
