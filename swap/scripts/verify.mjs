#!/usr/bin/env node
// Verify a swap from the terminal, without the website: reads the escrow from Solana, rebuilds the HTLC address on
// the other chain (Bitcoin Taproot, Bitcoin P2WSH, Litecoin or Zcash, as the escrow nonce says), reads it there and checks the secret on both
// chains against the hash. If other escrows of the same maker share the hash (a split settlement), lists them too. Read-only, no keys.
//   node swap/scripts/verify.mjs <escrow address> [secret hex]
// Exit code 0 when everything is consistent, 1 when something does not add up.
import { Connection, PublicKey } from '@solana/web3.js';
import * as bitcoin from 'bitcoinjs-lib'; import * as ecc from 'tiny-secp256k1';
import { decodeEscrow, listEscrows, PROGRAM_ID, sha256hex } from '../client/solana-swap.js';
import { bundleOf, bundleState } from '../client/bundle.js';
import { makeHtlc, makeHtlcWsh, preimageFromClaimTx, LITECOIN } from '../client/btc-htlc.js';
import * as ltc from '../client/ltc-net.js';
import { makeZecHtlc, locktimeFor, chainOfNonce, preimageFromZecRaw } from '../client/zec-htlc.js';
import * as zec from '../client/zec-net.js';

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

const chain = chainOfNonce(e.nonce);
const isLtc = chain === 'ltc'; const unit = isLtc ? 'lits' : 'sats';
console.log(chain === 'zec' ? '\nZCASH' : chain === 'wsh' ? '\nBITCOIN · P2WSH' : isLtc ? '\nLITECOIN · P2WSH' : '\nBITCOIN');
if (e.takerBtcXonly === ZERO) row('htlc', '— no taker yet, so no address exists');
else if (chain === 'zec') {
  const locktime = locktimeFor({ acceptedAt: e.acceptedAt, btcCsvBlocks: e.btcCsvBlocks });
  const h = makeZecHtlc({ hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, locktime });
  row('htlc address', h.address); row('rebuilt from', 'hash · maker key · taker key · locktime = accept + blocks × 600 s'); row('refund after', dt(locktime) + ' (OP_CHECKLOCKTIMEVERIFY)');
  const txs = await zec.addressTxs(h.address).catch(() => []);
  const fund = txs.filter(t => t.delta_zat > 0).at(-1), spend = txs.find(t => t.delta_zat < 0);
  row('funded', fund ? `${fund.delta_zat} zats · tx ${fund.txid} · block ${fund.status === 'confirmed' ? fund.height : 'mempool'} · fee ${fund.fee_zat} zats` : '— nothing received yet');
  if (spend) { const raw = await zec.rawTx(spend.txid); const s = raw ? preimageFromZecRaw(raw) : null;
    row(s ? 'claimed' : 'refunded', `tx ${spend.txid} · block ${spend.status === 'confirmed' ? spend.height : 'mempool'} · fee ${spend.fee_zat} zats`);
    if (s) { const ok = sha256hex(s) === e.hash; (ok ? row : fail)('secret on zcash', s + (ok ? ' · sha256 matches the hash' : ' · does NOT match'));
      if (e.preimage !== ZERO) (s === e.preimage ? row : fail)('both chains', s === e.preimage ? 'same secret on Zcash and Solana' : 'secrets differ'); } }
  else row('spent', '— not spent');
} else {
  const mk = chain === 'wsh' || isLtc ? makeHtlcWsh : makeHtlc;
  const { address } = mk({ bitcoin, hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, csvBlocks: e.btcCsvBlocks, network: isLtc ? LITECOIN : bitcoin.networks.bitcoin });
  row('htlc address', address); row('rebuilt from', isLtc ? 'hash · maker key · taker key · csv · P2WSH on Litecoin, same script as Bitcoin, ltc1q prefix' : chain === 'wsh' ? 'hash · maker key · taker key · csv · P2WSH, no key path' : 'hash · maker key · taker key · csv · NUMS internal key');
  const txs = (isLtc ? await ltc.addressTxs(address).catch(() => []) : await api(`/address/${address}/txs`)) || [];
  let fund = null, spend = null;
  for (const t of txs) { const o = t.vout.find(o => o.scriptpubkey_address === address); if (o && !fund) fund = { txid: t.txid, sats: o.value, fee: t.fee, h: t.status.block_height };
    const i = t.vin.find(i => i.prevout?.scriptpubkey_address === address); if (i) spend = { txid: t.txid, w: i.witness || [], fee: t.fee, h: t.status.block_height }; }
  row('funded', fund ? `${fund.sats} ${unit} · tx ${fund.txid} · block ${fund.h || 'mempool'} · fee ${fund.fee} ${unit}` : '— nothing received yet');
  if (spend) { const claim = spend.w.length === 4; row(claim ? 'claimed' : 'refunded', `tx ${spend.txid} · block ${spend.h || 'mempool'} · fee ${spend.fee} ${unit} · witness ${spend.w.length} items (${chain === 'wsh' || isLtc ? (claim ? 'sig · secret · 01 · script' : 'sig · empty · script') : (claim ? 'sig · secret · claim leaf · control block' : 'sig · refund leaf · control block')})`);
    if (claim) { const s = preimageFromClaimTx(spend.w); const ok = s && sha256hex(s) === e.hash; (ok ? row : fail)(isLtc ? 'secret on litecoin' : 'secret on bitcoin', (s || '?') + (ok ? ' · sha256 matches the hash' : ' · does NOT match'));
      if (s && e.preimage !== ZERO) (s === e.preimage ? row : fail)('both chains', s === e.preimage ? `same secret on ${isLtc ? 'Litecoin' : 'Bitcoin'} and Solana` : 'secrets differ'); } }
  else row('spent', '— not spent');
}
// Split settlement: other escrows of the same maker behind the same hash. One secret opens all of them.
const siblings = bundleOf(await listEscrows(c, { hash: e.hash }).catch(() => []), e.hash, e.maker.toBase58()).filter(x => x.address.toBase58() !== addr);
if (siblings.length) {
  const b = bundleState([{ ...e, address: new PublicKey(addr) }, ...siblings]);
  console.log(`\nBUNDLE · ${b.size} escrows share this hash (split settlement)`);
  for (const l of b.legs) row(l.escrow === addr ? 'this escrow' : 'sibling', `${l.escrow} · ${l.chain} · ${l.state} · wants ${l.wants}`);
  row('rule', b.rule);
  row('secret', b.revealed ? 'revealed: every leg is open to its taker' : 'not revealed yet');
}
console.log(bad ? `\n${bad} check(s) failed` : '\nconsistent'); process.exit(bad ? 1 : 0);
