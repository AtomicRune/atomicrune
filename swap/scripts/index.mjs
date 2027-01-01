// Mainnet indexer: reads every escrow of the program, finds the Solana receipts (lock/accept/claim/refund)
// and the paying side (HTLC address on Bitcoin, Litecoin or Zcash, funding tx and amount, claim or refund spend), the fees paid on
// each chain and the minutes from lock to settle, and writes feed/swaps.json. Escrows of one maker that share a hash are
// marked as a bundle (split settlement: one secret, several legs).
// Runs every 15 minutes from GitHub Actions. No keys, read-only.
import { Connection, PublicKey } from '@solana/web3.js';
import fs from 'node:fs';
import * as bitcoin from 'bitcoinjs-lib'; import * as ecc from 'tiny-secp256k1';
import { listEscrows, PROGRAM_ID } from '../client/solana-swap.js';
import { makeHtlc, makeHtlcWsh, LITECOIN } from '../client/btc-htlc.js';
import * as ltc from '../client/ltc-net.js';
import { chainOfNonce, makeZecHtlc, locktimeFor, preimageFromZecRaw } from '../client/zec-htlc.js';
import * as zec from '../client/zec-net.js';
import { bundlesOf } from '../client/bundle.js';

bitcoin.initEccLib(ecc);
const RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const OUT = process.argv[2] || new URL('../../feed/swaps.json', import.meta.url).pathname;
const c = new Connection(RPC, 'confirmed');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async p => { for (let i = 0; i < 4; i++) { const r = await fetch('https://mempool.space/api' + p); if (r.ok) return r.json(); await sleep(1500 * (i + 1)); } return null; };
const ZERO = '00'.repeat(32);
const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT)) : { offers: [] };
const prevBy = Object.fromEntries((prev.offers || []).map(o => [o.escrow, o]));

const escrows = await listEscrows(c);
const decimalsOf = {}; const offers = [];
for (const e of escrows.sort((a, b) => Number(b.createdAt - a.createdAt))) {
  const id = e.address.toBase58(); const old = prevBy[id] || {};
  const mint = e.mint.toBase58();
  if (decimalsOf[mint] == null) { const mi = await c.getAccountInfo(e.mint); decimalsOf[mint] = mi ? mi.data[44] : 0; }
  // Solana receipts: one signature per instruction, classified by the program log. Reuse what we already have.
  const receipts = { ...(old.receipts || {}) }; let fundedSats = old.fundedSats || 0, settledAt = old.settledAt || null;
  const fees = { solLamports: 0, btcFundSats: 0, btcSpendSats: 0, ...(old.fees || {}) };
  const need = ['lock', e.statusText !== 'open' ? 'accept' : null, e.statusText === 'claimed' ? 'solClaim' : null, e.statusText === 'refunded' ? 'refund' : null].filter(x => x && !receipts[x]);
  if (need.length) {
    const sigs = await c.getSignaturesForAddress(e.address, { limit: 25 });
    for (const s of sigs.reverse()) {
      if (s.err) continue;
      const t = await c.getTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
      const log = (t?.meta?.logMessages || []).find(l => l.startsWith('Program log: Instruction: '));
      const kind = { Lock: 'lock', Accept: 'accept', Claim: 'solClaim', Refund: 'refund' }[log?.split(': ').pop()];
      if (kind && !receipts[kind]) { receipts[kind] = s.signature; fees.solLamports += t?.meta?.fee || 0; if (kind === 'solClaim' && t.blockTime) settledAt = new Date(t.blockTime * 1000).toISOString(); }
      await sleep(200);
    }
  }
  // The paying side: the HTLC exists once a taker has accepted. Chain from the nonce byte: Bitcoin (Taproot or P2WSH) or Zcash.
  const chain = chainOfNonce(e.nonce);
  let htlc = old.htlc || null; let fundedZats = old.fundedZats || 0, fundedLits = old.fundedLits || 0;
  if (!htlc && e.takerBtcXonly && e.takerBtcXonly !== ZERO)
    try { htlc = chain === 'zec' ? makeZecHtlc({ hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, locktime: locktimeFor({ acceptedAt: e.acceptedAt, btcCsvBlocks: e.btcCsvBlocks }) }).address
      : chain === 'ltc' ? makeHtlcWsh({ bitcoin, hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, csvBlocks: e.btcCsvBlocks, network: LITECOIN }).address
      : (chain === 'wsh' ? makeHtlcWsh : makeHtlc)({ bitcoin, hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, csvBlocks: e.btcCsvBlocks, network: bitcoin.networks.bitcoin }).address; } catch {}
  // Litecoin: same P2WSH script, read through litecoinspace (mempool shape) or BlockCypher.
  if (htlc && chain === 'ltc' && !(receipts.ltcFund && (receipts.ltcClaim || receipts.ltcRefund))) {
    const txs = await ltc.addressTxs(htlc).catch(() => []);
    for (const t of txs) {
      const out = t.vout.find(o => o.scriptpubkey_address === htlc);
      if (out && !receipts.ltcFund) { receipts.ltcFund = t.txid; fundedLits = out.value; fees.ltcFundLits = t.fee || 0; }
      const vin = t.vin.find(i => i.prevout?.scriptpubkey_address === htlc);
      if (vin) { const k = vin.witness?.length === 4 ? 'ltcClaim' : 'ltcRefund'; receipts[k] = t.txid; fees.ltcSpendLits = t.fee || 0; }
    }
  }
  if (htlc && chain === 'zec' && !(receipts.zecFund && (receipts.zecClaim || receipts.zecRefund))) {
    const txs = await zec.addressTxs(htlc).catch(() => []);
    const fund = txs.filter(t => t.delta_zat > 0).at(-1), spend = txs.find(t => t.delta_zat < 0);
    if (fund) { receipts.zecFund = fund.txid; fundedZats = fund.delta_zat; fees.zecFundZats = fund.fee_zat || 0; }
    if (spend) { const raw = await zec.rawTx(spend.txid).catch(() => null); const sec = raw ? preimageFromZecRaw(raw) : null; receipts[sec ? 'zecClaim' : 'zecRefund'] = spend.txid; fees.zecSpendZats = spend.fee_zat || 0; }
  }
  if (htlc && chain !== 'zec' && chain !== 'ltc' && !(receipts.btcFund && (receipts.btcClaim || receipts.btcRefund))) {
    const txs = await api(`/address/${htlc}/txs`) || [];
    for (const t of txs) {
      const out = t.vout.find(o => o.scriptpubkey_address === htlc);
      if (out && !receipts.btcFund) { receipts.btcFund = t.txid; fundedSats = out.value; fees.btcFundSats = t.fee || 0; }
      const vin = t.vin.find(i => i.prevout?.scriptpubkey_address === htlc);
      if (vin) { const k = vin.witness?.length === 4 ? 'btcClaim' : 'btcRefund'; receipts[k] = t.txid; fees.btcSpendSats = t.fee || 0; }
    }
  }
  // Older feeds recorded the receipts without the amounts: fill them in once from the transactions themselves.
  if (receipts.btcFund && (!fundedSats || !fees.btcFundSats)) { const t = await api(`/tx/${receipts.btcFund}`); const out = t?.vout?.find(o => o.scriptpubkey_address === htlc); if (out) { fundedSats = out.value; fees.btcFundSats = t.fee || 0; } }
  const spendId = receipts.btcClaim || receipts.btcRefund;
  if (spendId && !fees.btcSpendSats) { const t = await api(`/tx/${spendId}`); if (t) fees.btcSpendSats = t.fee || 0; }
  if (!fees.solLamports) for (const k of ['lock', 'accept', 'solClaim', 'refund']) if (receipts[k]) { const t = await c.getTransaction(receipts[k], { maxSupportedTransactionVersion: 0 }); fees.solLamports += t?.meta?.fee || 0; await sleep(200); }
  const settleMin = settledAt ? Math.round((new Date(settledAt) - Number(e.createdAt) * 1000) / 60000) : null;
  offers.push({
    escrow: id, maker: e.maker.toBase58(), taker: e.taker.toBase58() === '11111111111111111111111111111111' ? null : e.taker.toBase58(),
    mint, decimals: decimalsOf[mint], amount: e.amount.toString(), wantSats: e.wantSats.toString(), hash: e.hash,
    preimage: e.preimage === ZERO ? null : e.preimage, expiry: Number(e.expiry), createdAt: new Date(Number(e.createdAt) * 1000).toISOString(),
    settledAt, settleMin, status: e.statusText, chain, btcCsvBlocks: e.btcCsvBlocks, htlc, fundedSats, ...(chain === 'zec' ? { fundedZats } : {}), ...(chain === 'ltc' ? { fundedLits } : {}), fees, receipts,
  });
}
// Split settlement: escrows of one maker behind one hash. Each row learns its siblings; the secret opens all of them.
let bundles = 0;
for (const legs of bundlesOf(offers)) {
  bundles++;
  const ids = legs.map(l => l.escrow); const allFunded = legs.every(l => l.receipts.btcFund || l.receipts.zecFund || l.receipts.ltcFund);
  for (const l of legs) l.bundle = { size: legs.length, legs: ids.filter(x => x !== l.escrow), chains: [...new Set(legs.map(x => x.chain))], allFunded };
}
const settled = offers.filter(o => o.status === 'claimed' && o.settledAt);
const mins = settled.map(o => (new Date(o.settledAt) - new Date(o.createdAt)) / 60000).sort((a, b) => a - b);
const feed = {
  network: 'mainnet', program: PROGRAM_ID.toBase58(), slot: await c.getSlot(), offers,
  funded: offers.filter(o => o.receipts.btcFund || o.receipts.zecFund || o.receipts.ltcFund).length, bundles,
  medianSettleMin: mins.length ? Math.round(mins[Math.floor(mins.length / 2)]) : null,
  at: new Date().toISOString(),
};
const changed = JSON.stringify({ ...feed, slot: 0, at: 0 }) !== JSON.stringify({ ...prev, slot: 0, at: 0 });
if (changed || process.argv.includes('--force')) { fs.writeFileSync(OUT, JSON.stringify(feed, null, 1)); console.log('feed written:', offers.length, 'offers,', settled.length, 'settled'); }
else console.log('no change');
