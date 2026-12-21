#!/usr/bin/env node
// Verify a swap from the terminal, without the website: reads the escrow from Solana, rebuilds the Bitcoin HTLC
// address, reads it on Bitcoin and checks the secret on both chains against the hash. Read-only, no keys.
//   node swap/scripts/verify.mjs <escrow address> [secret hex]
// Exit code 0 when everything is consistent, 1 when something does not add up.
import { Connection, PublicKey } from '@solana/web3.js';
import * as bitcoin from 'bitcoinjs-lib'; import * as ecc from 'tiny-secp256k1';
import { decodeEscrow, PROGRAM_ID, sha256hex } from '../client/solana-swap.js';
import { makeHtlc, preimageFromClaimTx } from '../client/btc-htlc.js';

bitcoin.initEccLib(ecc);
const [addr, secretArg] = process.argv.slice(2);
if (!addr) { console.error('usage: verify.mjs <escrow address> [secret hex]'); process.exit(2); }
const RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const ZERO = '00'.repeat(32); const NULL = '11111111111111111111111111111111';
const api = p => fetch('https://mempool.space/api' + p).then(r => r.ok ? r.json() : null).catch(() => null);
const dt = t => new Date(Number(t) * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
let bad = 0; const row = (k, v) => console.log(k.padEnd(18), v); const fail = (k, v) => { bad++; row(k, '✗ ' + v); };

const c = new Connection(RPC, 'confirmed');
const info = await c.getAccountInfo(new PublicKey(addr));
if (!info) { console.error('no account at', addr); process.exit(1); }
if (!info.owner.equals(PROGRAM_ID)) { console.error('account is not owned by the AtomicRune program:', info.owner.toBase58()); process.exit(1); }
const e = decodeEscrow(info.data);
console.log('\nSOLANA · escrow', addr);
row('state', e.statusText); row('amount', `${e.amount} base units of ${e.mint.toBase58()}`); row('wants', `${e.wantSats} sats`);
row('maker', e.maker.toBase58()); row('taker', e.taker.toBase58() === NULL ? '— (not accepted)' : e.taker.toBase58());
row('hash', e.hash); row('created', dt(e.createdAt)); row('expiry', dt(e.expiry)); row('btc refund', `${e.btcCsvBlocks} blocks (OP_CSV)`);
if (e.preimage !== ZERO) { const ok = sha256hex(e.preimage) === e.hash; (ok ? row : fail)('secret on solana', e.preimage + (ok ? ' · sha256 matches the hash' : ' · sha256 does NOT match')); }
else row('secret on solana', '— (not claimed)');
if (secretArg) { const s = secretArg.toLowerCase().replace(/^0x/, ''); if (!/^[0-9a-f]{64}$/.test(s)) fail('your secret', 'must be 64 hex characters'); else (sha256hex(s) === e.hash ? row : fail)('your secret', sha256hex(s) === e.hash ? 'opens this escrow' : 'does not match this escrow'); }

console.log('\nBITCOIN');
if (e.takerBtcXonly === ZERO) row('htlc', '— no taker yet, so no address exists');
else {
  const { address } = makeHtlc({ bitcoin, hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, csvBlocks: e.btcCsvBlocks, network: bitcoin.networks.bitcoin });
  row('htlc address', address); row('rebuilt from', 'hash · maker key · taker key · csv · NUMS internal key');
  const txs = await api(`/address/${address}/txs`) || [];
  let fund = null, spend = null;
  for (const t of txs) { const o = t.vout.find(o => o.scriptpubkey_address === address); if (o && !fund) fund = { txid: t.txid, sats: o.value, fee: t.fee, h: t.status.block_height };
    const i = t.vin.find(i => i.prevout?.scriptpubkey_address === address); if (i) spend = { txid: t.txid, w: i.witness || [], fee: t.fee, h: t.status.block_height }; }
  row('funded', fund ? `${fund.sats} sats · tx ${fund.txid} · block ${fund.h || 'mempool'} · fee ${fund.fee} sats` : '— nothing received yet');
  if (spend) { const claim = spend.w.length === 4; row(claim ? 'claimed' : 'refunded', `tx ${spend.txid} · block ${spend.h || 'mempool'} · fee ${spend.fee} sats · witness ${spend.w.length} items`);
    if (claim) { const s = preimageFromClaimTx(spend.w); const ok = s && sha256hex(s) === e.hash; (ok ? row : fail)('secret on bitcoin', (s || '?') + (ok ? ' · sha256 matches the hash' : ' · does NOT match'));
      if (s && e.preimage !== ZERO) (s === e.preimage ? row : fail)('both chains', s === e.preimage ? 'same secret on Bitcoin and Solana' : 'secrets differ'); } }
  else row('spent', '— not spent');
}
console.log(bad ? `\n${bad} check(s) failed` : '\nconsistent'); process.exit(bad ? 1 : 0);
