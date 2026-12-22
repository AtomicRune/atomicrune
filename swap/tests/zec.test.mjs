// Zcash HTLC tests, offline. 1) ZIP-244 txid and signature digests against the official zcash-test-vectors
// (the vectors carry Sapling/Orchard bundles, so the test parses those and hashes them per ZIP-244 too).
// 2) Address encoding. 3) A full claim and refund build, signature verified, preimage read back.
import fs from 'node:fs'; import assert from 'node:assert/strict'; import { createHash } from 'node:crypto';
import * as ecc from 'tiny-secp256k1';
import * as Z from '../client/zec-htlc.js';
const { H, hex, unhex, concat, le32, le64, varBytes } = Z;

// ---- v5 parser (enough of ZIP-225 to compute ZIP-244 digests) ----
function parseV5(raw) {
  const b = unhex(raw); let o = 0;
  const u32 = () => { const v = new DataView(b.buffer, b.byteOffset + o, 4).getUint32(0, true); o += 4; return v; };
  const cs = () => { const x = b[o++]; if (x < 253) return x; if (x === 253) { const v = b[o] | (b[o + 1] << 8); o += 2; return v; } const v = new DataView(b.buffer, b.byteOffset + o, 4).getUint32(0, true); o += 4; return v; };
  const take = n => { const v = b.subarray(o, o + n); o += n; return v; };
  const tx = { header: u32(), versionGroupId: u32(), branchId: u32(), lockTime: u32(), expiryHeight: u32() };
  tx.inputs = []; for (let n = cs(); n > 0; n--) { const txid = hex(take(32).slice().reverse()); const vout = u32(); const scriptSig = take(cs()); const sequence = u32(); tx.inputs.push({ txid, vout, scriptSig, sequence }); }
  tx.outputs = []; for (let n = cs(); n > 0; n--) { const value = new DataView(b.buffer, b.byteOffset + o, 8).getBigInt64(0, true); o += 8; tx.outputs.push({ value, scriptPubKey: take(cs()) }); }
  const nSp = cs(); const spends = []; for (let i = 0; i < nSp; i++) spends.push({ cv: take(32), nullifier: take(32), rk: take(32) });
  const nOut = cs(); const outs = []; for (let i = 0; i < nOut; i++) outs.push({ cv: take(32), cmu: take(32), ephemeralKey: take(32), enc: take(580), out: take(80) });
  let valueBalance = null, anchor = null;
  if (nSp + nOut > 0) { valueBalance = take(8); if (nSp > 0) anchor = take(32); take(192 * nSp); take(64 * nSp); take(192 * nOut); take(64); }
  const nAct = cs(); const acts = []; for (let i = 0; i < nAct; i++) acts.push({ cv: take(32), nullifier: take(32), rk: take(32), cmx: take(32), ephemeralKey: take(32), enc: take(580), out: take(80) });
  let flags = null, vbO = null, anchorO = null;
  if (nAct > 0) { flags = take(1); vbO = take(8); anchorO = take(32); take(cs()); take(64 * nAct); take(64); }
  assert.equal(o, b.length, 'parser consumed the whole transaction');
  // sapling digest
  let sapling;
  if (nSp + nOut === 0) sapling = H('ZTxIdSaplingHash');
  else {
    const sd = nSp === 0 ? H('ZTxIdSSpendsHash') : H('ZTxIdSSpendsHash', concat(H('ZTxIdSSpendCHash', concat(...spends.map(s => s.nullifier))), H('ZTxIdSSpendNHash', concat(...spends.map(s => concat(s.cv, anchor, s.rk))))));
    const od = nOut === 0 ? H('ZTxIdSOutputHash') : H('ZTxIdSOutputHash', concat(
      H('ZTxIdSOutC__Hash', concat(...outs.map(x => concat(x.cmu, x.ephemeralKey, x.enc.subarray(0, 52))))),
      H('ZTxIdSOutM__Hash', concat(...outs.map(x => x.enc.subarray(52, 564)))),
      H('ZTxIdSOutN__Hash', concat(...outs.map(x => concat(x.cv, x.enc.subarray(564), x.out))))));
    sapling = H('ZTxIdSaplingHash', concat(sd, od, valueBalance));
  }
  let orchard;
  if (nAct === 0) orchard = H('ZTxIdOrchardHash');
  else orchard = H('ZTxIdOrchardHash', concat(
    H('ZTxIdOrcActCHash', concat(...acts.map(a => concat(a.nullifier, a.cmx, a.ephemeralKey, a.enc.subarray(0, 52))))),
    H('ZTxIdOrcActMHash', concat(...acts.map(a => a.enc.subarray(52, 564)))),
    H('ZTxIdOrcActNHash', concat(...acts.map(a => concat(a.cv, a.rk, a.enc.subarray(564), a.out)))),
    flags, vbO, anchorO));
  return { tx, sapling, orchard };
}

let pass = 0;
const vectors = JSON.parse(fs.readFileSync(new URL('./zip_0244.json', import.meta.url)));
const keys = vectors[1][0].split(', ');
for (const row of vectors.slice(2)) {
  const v = Object.fromEntries(keys.map((k, i) => [k, row[i]]));
  const { tx, sapling, orchard } = parseV5(v.tx);
  assert.equal(tx.header, Z.V5.header); assert.equal(tx.versionGroupId, Z.V5.versionGroupId);
  const txid = Z.txidV5(tx, { sapling, orchard });
  assert.equal(txid, hex(unhex(v.txid).reverse()), 'txid'); pass++;
  if (v.transparent_input != null) {
    const spent = v.amounts.map((a, i) => ({ value: BigInt(a), scriptPubKey: unhex(v.script_pubkeys[i]) }));
    const i = v.transparent_input;
    const cases = { sighash_all: 0x01, sighash_none: 0x02, sighash_single: 0x03, sighash_all_anyone: 0x81, sighash_none_anyone: 0x82, sighash_single_anyone: 0x83 };
    for (const [k, ht] of Object.entries(cases)) if (v[k]) { assert.equal(hex(Z.sighashV5(tx, i, spent, { hashType: ht, sapling, orchard })), v[k], `${k} input ${i}`); pass++; }
  } else if (v.sighash_shielded) { assert.equal(hex(unhex(Z.txidV5(tx, { sapling, orchard })).reverse()), v.sighash_shielded); pass++; }
}
console.log(`ZIP-244 vectors: ${pass} digests match`);

// ---- addresses ----
// real mainnet addresses and their scriptPubKeys (from the chain)
assert.deepEqual(Z.base58decode('t1SqwRAAdSig6dE4EBPLonAait219VmkUjP').version, [0x1c, 0xb8], 'mainnet t1 prefix');
assert.equal(hex(Z.scriptPubKeyOf('t3XwJjD2i6ViErPv9kcpkN2ZwkeFpp3np31')), 'a91492b397bdee561b60d7911abf1b20fb4bfd95a12687', 't3 scriptPubKey');
assert.equal(Z.base58check(Z.MAINNET.p2sh, unhex('3927fc6d6abde224c0854ea249d5634c759cfa40')), 't3PmqM6HWmm6ge3vty2239azBSWuCZVdBxy', 't3 encoding');
console.log('addresses: t1 decodes, t3 encodes and decodes against mainnet samples');

// ---- claim and refund ----
const rnd = () => { const k = new Uint8Array(32); for (let i = 0; i < 32; i++) k[i] = (Math.random() * 256) | 0; return k; };
const makerPriv = rnd(), takerPriv = rnd();
const makerPub = ecc.pointFromScalar(makerPriv, true), takerPub = ecc.pointFromScalar(takerPriv, true);
// x-only keys with even y, as the escrow stores them: flip the private key when the point is odd
const fix = (priv, pub) => pub[0] === 3 ? ecc.privateNegate(priv) : priv;
const mk = fix(makerPriv, makerPub), tk = fix(takerPriv, takerPub);
const mx = hex(ecc.pointFromScalar(mk, true).subarray(1)), tx_ = hex(ecc.pointFromScalar(tk, true).subarray(1));
const preimage = hex(rnd()); const hash = hex(new Uint8Array(createHash('sha256').update(unhex(preimage)).digest()));
const locktime = Z.locktimeFor({ acceptedAt: 1797781756, btcCsvBlocks: 36 });
const htlc = Z.makeZecHtlc({ hashHex: hash, makerXonlyHex: mx, takerXonlyHex: tx_, locktime });
assert.ok(htlc.address.startsWith('t3'));
const utxo = { txid: 'aa'.repeat(32), vout: 1, value: 1_500_000 };
const branchId = Z.branchIdAt(3_704_957);
const to = Z.base58check(Z.MAINNET.p2pkh, new Uint8Array(20).fill(9));
const claim = Z.buildZecClaim({ ecc, htlc, utxo, preimageHex: preimage, makerPriv: mk, toAddress: to, branchId });
const refund = Z.buildZecRefund({ ecc, htlc, utxo, takerPriv: tk, toAddress: to, branchId });
for (const [name, s, pub] of [['claim', claim, ecc.pointFromScalar(mk, true)], ['refund', refund, ecc.pointFromScalar(tk, true)]]) {
  const { tx } = parseV5(s.hex); assert.equal(Z.txidV5(tx), s.txid, name + ' re-parses to the same txid');
  assert.equal(tx.outputs[0].value, 1_500_000n - 10_000n);
  const sigPush = tx.inputs[0].scriptSig; const sigLen = sigPush[0]; const der = sigPush.subarray(1, 1 + sigLen);
  // decode DER r,s to 64 bytes and verify against the sighash
  const rl = der[3], r = der.subarray(4, 4 + rl), sl = der[5 + rl], sv = der.subarray(6 + rl, 6 + rl + sl);
  const pad = x => { const o = new Uint8Array(32); o.set(x.subarray(Math.max(0, x.length - 32)), 32 - Math.min(32, x.length)); return o; };
  assert.ok(ecc.verify(unhex(s.sighash), pub, concat(pad(r), pad(sv))), name + ' signature verifies');
  assert.equal(der[der.length - 1], 0x01, 'SIGHASH_ALL');
}
assert.equal(claim.tx.lockTime, 0); assert.equal(refund.tx.lockTime, locktime); assert.equal(refund.tx.inputs[0].sequence, 0xfffffffe);
assert.equal(Z.preimageFromZecClaim(hex(claim.tx.inputs[0].scriptSig)), preimage, 'preimage read back from the claim');
console.log('claim and refund: built, signed, verified, preimage recovered');
console.log('zcash side: all tests pass');
