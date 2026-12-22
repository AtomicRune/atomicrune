#!/usr/bin/env node
// Self-test of the Zcash leg on mainnet, without the Solana side: generates maker/taker keys and a secret,
// derives the t3 HTLC address, waits for anyone to fund it, then claims with the preimage (or refunds after
// the locktime). Keys live in scripts/.zec-test.json (gitignored). Never commit that file.
//   node swap/scripts/zec-selftest.mjs new [hours]       new keys + secret, print the t3 address and the minimum amount
//   node swap/scripts/zec-selftest.mjs status            funded? confirmed? spent?
//   node swap/scripts/zec-selftest.mjs claim [to]        maker claims to `to` (default: the maker's own t1), broadcasts
//   node swap/scripts/zec-selftest.mjs refund [to]       taker refunds after the locktime, broadcasts
//   node swap/scripts/zec-selftest.mjs sweep <to>        move whatever sits on the maker's t1 to `to` (P2PKH spend)
import fs from 'node:fs'; import { createHash, randomBytes } from 'node:crypto';
import * as ecc from 'tiny-secp256k1';
import * as Z from '../client/zec-htlc.js';
import * as N from '../client/zec-net.js';
const FILE = new URL('./.zec-test.json', import.meta.url).pathname;
const hex = b => Buffer.from(b).toString('hex'); const row = (k, v) => console.log(k.padEnd(12), v);
const evenKey = () => { for (;;) { const k = randomBytes(32); if (!ecc.isPrivate(k)) continue; const p = ecc.pointFromScalar(k, true); return p[0] === 2 ? k : Buffer.from(ecc.privateNegate(k)); } };
const p2pkh = priv => Z.base58check(Z.MAINNET.p2pkh, (() => { const pub = ecc.pointFromScalar(priv, true); const s = createHash('sha256').update(pub).digest(); return new Uint8Array(createHash('ripemd160').update(s).digest()); })());
const [cmd, arg] = process.argv.slice(2);

if (cmd === 'new') {
  const hours = Number(arg || 3); const maker = evenKey(), taker = evenKey(), preimage = randomBytes(32);
  const t = { makerPriv: hex(maker), takerPriv: hex(taker), preimage: hex(preimage), hash: createHash('sha256').update(preimage).digest('hex'),
    makerXonly: hex(ecc.pointFromScalar(maker, true).subarray(1)), takerXonly: hex(ecc.pointFromScalar(taker, true).subarray(1)), locktime: Math.floor(Date.now() / 1000) + hours * 3600, created: new Date().toISOString() };
  fs.writeFileSync(FILE, JSON.stringify(t, null, 1), { mode: 0o600 });
  const h = Z.makeZecHtlc({ hashHex: t.hash, makerXonlyHex: t.makerXonly, takerXonlyHex: t.takerXonly, locktime: t.locktime });
  row('htlc t3', h.address); row('hash', t.hash); row('refund after', new Date(t.locktime * 1000).toISOString()); row('min amount', `${Z.ZIP317_FEE(1, 1) * 3} zats = ${(Z.ZIP317_FEE(1, 1) * 3 / 1e8).toFixed(5)} ZEC (fee 10,000 + a non-dust output)`); row('maker t1', p2pkh(maker));
  process.exit(0);
}
const t = JSON.parse(fs.readFileSync(FILE)); const makerPriv = Buffer.from(t.makerPriv, 'hex'), takerPriv = Buffer.from(t.takerPriv, 'hex');
const htlc = Z.makeZecHtlc({ hashHex: t.hash, makerXonlyHex: t.makerXonly, takerXonlyHex: t.takerXonly, locktime: t.locktime });
const { height, branchId, name: nuName } = await N.currentBranchId();
const dashboard = async addr => { const [a, utxos, txs] = await Promise.all([N.addressInfo(addr), N.utxos(addr), N.addressTxs(addr)]); return { a, utxos, txs }; };
const { a, utxos, txs } = await dashboard(htlc.address);
row('htlc t3', htlc.address); row('height', `${height} · ${nuName} · branch ${branchId.toString(16)}`); row('received', `${a.received_zat} zats · ${txs.length} tx`);
row('unspent', utxos.length ? utxos.map(u => `${u.value} zats · ${u.txid} · ${u.height > 0 ? 'block ' + u.height : 'mempool'}`).join('\n' + ' '.repeat(13)) : '—');
for (const t of txs.filter(t => t.delta_zat < 0)) { const raw = await N.rawTx(t.txid); const p = raw ? Z.preimageFromZecRaw(raw, htlc.scriptPubKey) : null; row(p ? 'claimed' : 'spent', `${t.txid}${p ? ' · preimage ' + p : ''} · ${t.status === 'confirmed' ? 'block ' + t.height : 'mempool'}`); }
if (cmd === 'status') process.exit(0);

const broadcast = async built => { row('txid', built.txid); row('raw', built.hex); try { const r = await N.broadcast(built.hex); console.log('broadcast ok:', r || built.txid); } catch (e) { console.error('broadcast failed:', e.message); process.exit(1); } };
if (cmd === 'claim' || cmd === 'refund') {
  const utxo = utxos.find(u => u.height > 0) || utxos[0]; if (!utxo) { console.error('not funded yet'); process.exit(1); }
  if (utxo.height <= 0) console.error('note: spending an unconfirmed funding output');
  const to = arg || p2pkh(makerPriv);
  const built = cmd === 'claim' ? Z.buildZecClaim({ ecc, htlc, utxo, preimageHex: t.preimage, makerPriv, toAddress: to, branchId }) : Z.buildZecRefund({ ecc, htlc, utxo, takerPriv, toAddress: to, branchId });
  row(cmd, `${utxo.value} zats → ${to} · fee ${utxo.value - Number(built.tx.outputs[0].value)} zats`); await broadcast(built); process.exit(0);
}
if (cmd === 'sweep') {
  if (!arg) { console.error('destination required'); process.exit(2); } const from = p2pkh(makerPriv); const d = await dashboard(from);
  const u = d.utxos[0]; if (!u) { console.error('nothing on', from); process.exit(1); }
  const built = Z.buildP2pkhSpend({ ecc, utxo: u, priv: makerPriv, fromAddress: from, toAddress: arg, branchId });
  row('sweep', `${u.value} zats ${from} → ${arg} · fee ${u.value - Number(built.tx.outputs[0].value)} zats`); await broadcast(built); process.exit(0);
}
console.error('usage: new|status|claim|refund|sweep');
