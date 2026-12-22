#!/usr/bin/env node
// Zcash leg of a swap, from the terminal. Reads the escrow on Solana, derives the t3 HTLC address, reads it on
// Zcash through Blockchair, and builds + broadcasts the maker's claim or the taker's refund.
//   node swap/scripts/zec.mjs address <escrow>                      derive the HTLC address for an accepted escrow
//   node swap/scripts/zec.mjs status  <escrow>                      funded? spent? preimage?
//   node swap/scripts/zec.mjs claim   <escrow> <to t1/t3> [--send]  maker: spend with the preimage (ZEC_MAKER_WIF or ZEC_MAKER_PRIV)
//   node swap/scripts/zec.mjs refund  <escrow> <to t1/t3> [--send]  taker: spend after the locktime (ZEC_TAKER_PRIV)
// Keys: 32-byte hex private keys in env (ZEC_MAKER_PRIV / ZEC_TAKER_PRIV); the preimage in ZEC_PREIMAGE for claim.
// Without --send the signed transaction is printed and nothing is broadcast.
import { Connection, PublicKey } from '@solana/web3.js';
import * as ecc from 'tiny-secp256k1';
import { decodeEscrow, PROGRAM_ID } from '../client/solana-swap.js';
import * as Z from '../client/zec-htlc.js';

const [cmd, escrowArg, toArg] = process.argv.slice(2); const send = process.argv.includes('--send');
if (!cmd || !escrowArg) { console.error('usage: zec.mjs address|status|claim|refund <escrow> [to] [--send]'); process.exit(2); }
const RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const BC = 'https://api.blockchair.com/zcash';
const ZERO = '00'.repeat(32);
const api = async p => { const r = await fetch(BC + p); const j = await r.json(); if (!r.ok) throw new Error(j?.context?.error || r.statusText); return j; };

const c = new Connection(RPC, 'confirmed');
const info = await c.getAccountInfo(new PublicKey(escrowArg));
if (!info || !info.owner.equals(PROGRAM_ID)) { console.error('not an AtomicRune escrow'); process.exit(1); }
const e = decodeEscrow(info.data);
if (e.takerBtcXonly === ZERO) { console.error('escrow not accepted yet: no taker key, so no Zcash address'); process.exit(1); }
if (Z.chainOfNonce(e.nonce) !== 'zec') console.error('note: this escrow is not flagged as a Zcash swap (nonce chain byte). Deriving anyway.');
const locktime = Z.locktimeFor({ acceptedAt: e.acceptedAt, btcCsvBlocks: e.btcCsvBlocks });
const htlc = Z.makeZecHtlc({ hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, locktime });
const row = (k, v) => console.log(k.padEnd(14), v);
row('escrow', escrowArg); row('state', e.statusText); row('hash', e.hash); row('wants', `${e.wantSats} zats (want_sats field)`);
row('htlc', htlc.address); row('refund after', new Date(locktime * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'); row('redeem', htlc.redeemHex);
if (cmd === 'address') process.exit(0);

const stats = await api('/stats'); const height = stats.data.blocks; const branchId = Z.branchIdAt(height);
const dash = await api(`/dashboards/address/${htlc.address}?limit=50`); const a = dash.data[htlc.address];
const utxos = (a.utxo || []).map(u => ({ txid: u.transaction_hash, vout: u.index, value: u.value, height: u.block_id }));
row('height', `${height} · branch ${branchId.toString(16)}`); row('received', `${a.address.received} zats in ${a.address.transaction_count} tx`); row('unspent', utxos.length ? utxos.map(u => `${u.value} zats · ${u.txid.slice(0, 16)}… · ${u.height > 0 ? 'block ' + u.height : 'mempool'}`).join('\n' + ' '.repeat(15)) : '—');
if (a.address.spent > 0) {
  // find the spending tx and read the preimage from its scriptSig
  for (const txh of a.transactions || []) { const t = (await api(`/dashboards/transaction/${txh}`)).data[txh]; const vin = t.inputs.find(i => i.recipient === htlc.address); if (vin) { const p = Z.preimageFromZecClaim(vin.spending_signature_hex); row(p ? 'claimed' : 'refunded', `${txh}${p ? ' · preimage ' + p : ''}`); } }
}
if (cmd === 'status') process.exit(0);
if (!toArg) { console.error('destination address required'); process.exit(2); }
const utxo = utxos.find(u => u.height > 0) || utxos[0]; if (!utxo) { console.error('nothing to spend'); process.exit(1); }
let built;
if (cmd === 'claim') {
  const priv = Buffer.from(process.env.ZEC_MAKER_PRIV || '', 'hex'); const pre = process.env.ZEC_PREIMAGE || (e.preimage !== ZERO ? e.preimage : '');
  if (priv.length !== 32 || pre.length !== 64) { console.error('need ZEC_MAKER_PRIV (32-byte hex) and ZEC_PREIMAGE (or a claimed escrow)'); process.exit(2); }
  built = Z.buildZecClaim({ ecc, htlc, utxo, preimageHex: pre, makerPriv: priv, toAddress: toArg, branchId });
} else if (cmd === 'refund') {
  const priv = Buffer.from(process.env.ZEC_TAKER_PRIV || '', 'hex'); if (priv.length !== 32) { console.error('need ZEC_TAKER_PRIV'); process.exit(2); }
  if (Date.now() / 1000 < locktime) console.error(`warning: locktime not reached (${new Date(locktime * 1000).toISOString()}); nodes will reject it until then`);
  built = Z.buildZecRefund({ ecc, htlc, utxo, takerPriv: priv, toAddress: toArg, branchId });
} else { console.error('unknown command'); process.exit(2); }
row('spend', `${utxo.value} zats → ${toArg} · fee ${utxo.value - Number(built.tx.outputs[0].value)} zats`); row('txid', built.txid); row('raw', built.hex);
if (!send) { console.log('\n(dry run: add --send to broadcast)'); process.exit(0); }
const r = await fetch(BC + '/push/transaction', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'data=' + built.hex });
const j = await r.json(); if (!r.ok) { console.error('broadcast failed:', j?.context?.error); process.exit(1); }
console.log('broadcast ok:', j.data?.transaction_hash);
