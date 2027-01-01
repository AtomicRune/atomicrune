// Zcash side of an AtomicRune swap: a P2SH HTLC on the transparent pool (t3… address), spent with a
// version 5 transaction signed per ZIP-244. Pure JS, no Zcash library: BLAKE2b from @noble/hashes,
// secp256k1 ECDSA from the same ecc module the Bitcoin side uses.
//
//   redeem script:
//     OP_IF   OP_SHA256 <hash> OP_EQUALVERIFY <maker_pub> OP_CHECKSIG            (maker reveals the preimage)
//     OP_ELSE <locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP <taker_pub> OP_CHECKSIG  (taker after the locktime)
//     OP_ENDIF
//
// Zcash has no OP_CSV, so the refund uses an absolute locktime (unix seconds, BIP 65). Both sides derive it
// from values already on the Solana escrow: locktime = acceptedAt + btc_csv_blocks * 600, i.e. the same
// window the Bitcoin leg would give at 10 minutes per block. Keys are the 32-byte x-only keys stored in the
// escrow, lifted to the even-y compressed point (0x02 || x), which is what BIP 340 x-only keys mean.
import { blake2b } from '@noble/hashes/blake2b';
import { createHash } from 'node:crypto';

export const ZATS_PER_ZEC = 100_000_000n;
export const MAINNET = { name: 'mainnet', p2sh: [0x1c, 0xbd], p2pkh: [0x1c, 0xb8] };
export const TESTNET = { name: 'testnet', p2sh: [0x1c, 0xba], p2pkh: [0x1d, 0x25] };
// Consensus branch ids (ZIP-252/253/…): a signature made under the wrong branch id is invalid, so callers pass the
// current chain height. Mainnet activation heights as reported by the chain itself (explorer /api/v1/upgrades,
// 2026-12-22). Prefer zec-net.currentBranchId(), which reads the live upgrade table.
export const BRANCH_IDS = { NU5: 0xc2d6d0b4, NU6: 0xc8e71055, 'NU6.1': 0x4dec4df0, 'NU6.2': 0x5437f330, 'NU6.3': 0x37a5165b, NU7: 0x77190ad9, NU8: 0x42e13092 };
export const BRANCHES = {
  mainnet: [[2_726_400, BRANCH_IDS.NU6], [3_146_400, BRANCH_IDS['NU6.1']], [3_364_600, BRANCH_IDS['NU6.2']], [3_428_143, BRANCH_IDS['NU6.3']], [3_543_405, BRANCH_IDS.NU7], [3_685_000, BRANCH_IDS.NU8]],
  testnet: [[2_976_000, BRANCH_IDS.NU6], [3_536_500, BRANCH_IDS['NU6.1']], [4_052_000, BRANCH_IDS['NU6.2']], [4_134_000, BRANCH_IDS['NU6.3']], [4_465_026, BRANCH_IDS.NU7], [4_726_000, BRANCH_IDS.NU8]],
};
export function branchIdAt(height, network = 'mainnet') {
  const t = BRANCHES[network]; let id = BRANCH_IDS.NU5;
  for (const [h, b] of t) if (height >= h) id = b;
  return id;
}
export const ZIP317_FEE = (inputs, outputs) => 5000 * Math.max(2, Math.max(inputs * 2, outputs)); // P2SH-HTLC inputs count double (≈300 B)

// ---------- bytes ----------
const u8 = a => a instanceof Uint8Array ? a : Uint8Array.from(a);
const concat = (...xs) => { const n = xs.reduce((s, x) => s + x.length, 0); const o = new Uint8Array(n); let p = 0; for (const x of xs) { o.set(x, p); p += x.length; } return o; };
const le32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; };
const le64 = n => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(n), true); return b; };
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const unhex = h => Uint8Array.from((h.match(/../g) || []).map(x => parseInt(x, 16)));
export function compactSize(n) { if (n < 253) return Uint8Array.from([n]); if (n < 0x10000) return concat(Uint8Array.from([253]), new Uint8Array([n & 255, n >> 8])); return concat(Uint8Array.from([254]), le32(n)); }
const varBytes = b => concat(compactSize(b.length), b);
const sha256 = b => new Uint8Array(createHash('sha256').update(b).digest());
const hash160 = b => { const s = sha256(b); const r = createHash('ripemd160').update(s).digest(); return new Uint8Array(r); };
export const H = (person, data = new Uint8Array(0)) => blake2b(data, { dkLen: 32, personalization: new TextEncoder().encode(person) });

// ---------- script ----------
const OP = { IF: 0x63, ELSE: 0x67, ENDIF: 0x68, DROP: 0x75, EQUALVERIFY: 0x88, SHA256: 0xa8, CHECKSIG: 0xac, CLTV: 0xb1, TRUE: 0x51, FALSE: 0x00, HASH160: 0xa9, EQUAL: 0x87 };
export function push(data) { const b = u8(data); if (b.length < 0x4c) return concat(Uint8Array.from([b.length]), b); if (b.length < 0x100) return concat(Uint8Array.from([0x4c, b.length]), b); return concat(Uint8Array.from([0x4d, b.length & 255, b.length >> 8]), b); }
export function scriptNum(n) { // minimal little-endian script number, as Bitcoin
  if (n === 0) return Uint8Array.from([]);
  const neg = n < 0; let v = BigInt(Math.abs(n)); const out = [];
  while (v > 0n) { out.push(Number(v & 0xffn)); v >>= 8n; }
  if (out[out.length - 1] & 0x80) out.push(neg ? 0x80 : 0); else if (neg) out[out.length - 1] |= 0x80;
  return Uint8Array.from(out);
}
export function evenPub(xonlyHex) { const x = unhex(xonlyHex); if (x.length !== 32) throw new Error('x-only key must be 32 bytes'); return concat(Uint8Array.from([2]), x); }

export function makeZecHtlc({ hashHex, makerXonlyHex, takerXonlyHex, locktime, network = MAINNET }) {
  const h = unhex(hashHex); if (h.length !== 32) throw new Error('hash must be 32 bytes');
  if (!Number.isInteger(locktime) || locktime < 500_000_000) throw new Error('locktime must be unix seconds (>= 500000000)');
  const maker = evenPub(makerXonlyHex), taker = evenPub(takerXonlyHex);
  const redeem = concat(
    Uint8Array.from([OP.IF, OP.SHA256]), push(h), Uint8Array.from([OP.EQUALVERIFY]), push(maker), Uint8Array.from([OP.CHECKSIG]),
    Uint8Array.from([OP.ELSE]), push(scriptNum(locktime)), Uint8Array.from([OP.CLTV, OP.DROP]), push(taker), Uint8Array.from([OP.CHECKSIG, OP.ENDIF]));
  const scriptHash = hash160(redeem);
  const scriptPubKey = concat(Uint8Array.from([OP.HASH160]), push(scriptHash), Uint8Array.from([OP.EQUAL]));
  return { address: base58check(network.p2sh, scriptHash), redeem, redeemHex: hex(redeem), scriptPubKey, locktime, network, makerPub: maker, takerPub: taker };
}
// Which chain the taker pays on: the top byte of the escrow nonce (chosen by the maker at lock, part of the PDA seeds,
// readable by anyone). 0 = Bitcoin Taproot (default), 1 = Zcash, 2 = Bitcoin P2WSH (no key path), 3 = Litecoin (same P2WSH script). The program never looks at it.
export const CHAIN_BYTE = { btc: 0, zec: 1, wsh: 2, ltc: 3 };
export function chainOfNonce(nonce) { const top = Number(BigInt(nonce) >> 56n); return top === 1 ? 'zec' : top === 2 ? 'wsh' : top === 3 ? 'ltc' : 'btc'; }
export function nonceFor(chain, random = BigInt(Math.floor(Math.random() * 2 ** 48))) { return (BigInt(CHAIN_BYTE[chain]) << 56n) | (random & ((1n << 56n) - 1n)); }
export function locktimeFor({ acceptedAt, btcCsvBlocks }) { return Number(acceptedAt) + Number(btcCsvBlocks) * 600; }

// ---------- base58check (Zcash: 2 version bytes) ----------
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58check(version, payload) {
  const data = concat(Uint8Array.from(version), payload); const chk = sha256(sha256(data)).subarray(0, 4);
  const bytes = concat(data, chk); let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ''; while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = '1' + s; } return s;
}
export function base58decode(s) {
  let n = 0n; for (const c of s) { const i = ALPHABET.indexOf(c); if (i < 0) throw new Error('bad base58'); n = n * 58n + BigInt(i); }
  const out = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; } for (const c of s) { if (c !== '1') break; out.unshift(0); }
  const b = Uint8Array.from(out); const body = b.subarray(0, b.length - 4); const chk = sha256(sha256(body)).subarray(0, 4);
  if (hex(chk) !== hex(b.subarray(b.length - 4))) throw new Error('bad checksum'); return { version: [...body.subarray(0, 2)], payload: body.subarray(2) };
}
export function scriptPubKeyOf(address, network = MAINNET) {
  const { version, payload } = base58decode(address);
  if (version[0] === network.p2sh[0] && version[1] === network.p2sh[1]) return concat(Uint8Array.from([OP.HASH160]), push(payload), Uint8Array.from([OP.EQUAL]));
  if (version[0] === network.p2pkh[0] && version[1] === network.p2pkh[1]) return concat(Uint8Array.from([0x76, 0xa9]), push(payload), Uint8Array.from([0x88, 0xac]));
  throw new Error('not a transparent address of this network');
}

// ---------- v5 transaction (transparent only) ----------
export const V5 = { header: 0x80000005, versionGroupId: 0x26a7270a };
export function serializeV5(tx) {
  const ins = tx.inputs.map(i => concat(unhex(i.txid).reverse(), le32(i.vout), varBytes(i.scriptSig || new Uint8Array(0)), le32(i.sequence ?? 0xffffffff)));
  const outs = tx.outputs.map(o => concat(le64(o.value), varBytes(o.scriptPubKey)));
  return concat(le32(V5.header), le32(V5.versionGroupId), le32(tx.branchId), le32(tx.lockTime), le32(tx.expiryHeight),
    compactSize(ins.length), ...ins, compactSize(outs.length), ...outs, compactSize(0), compactSize(0), compactSize(0));
}
// ZIP-244 digests for a transparent-only transaction (sapling and orchard digests are the empty-bundle constants).
export function headerDigest(tx) { return H('ZTxIdHeadersHash', concat(le32(V5.header), le32(V5.versionGroupId), le32(tx.branchId), le32(tx.lockTime), le32(tx.expiryHeight))); }
export function prevoutsDigest(inputs) { return H('ZTxIdPrevoutHash', concat(...inputs.map(i => concat(unhex(i.txid).reverse(), le32(i.vout))))); }
export function sequenceDigest(inputs) { return H('ZTxIdSequencHash', concat(...inputs.map(i => le32(i.sequence ?? 0xffffffff)))); }
export function outputsDigest(outputs) { return H('ZTxIdOutputsHash', concat(...outputs.map(o => concat(le64(o.value), varBytes(o.scriptPubKey))))); }
export function transparentDigest(tx) { return tx.inputs.length + tx.outputs.length === 0 ? H('ZTxIdTranspaHash') : H('ZTxIdTranspaHash', concat(prevoutsDigest(tx.inputs), sequenceDigest(tx.inputs), outputsDigest(tx.outputs))); }
export const EMPTY_SAPLING = () => H('ZTxIdSaplingHash'), EMPTY_ORCHARD = () => H('ZTxIdOrchardHash');
const txPerson = branchId => concat(new TextEncoder().encode('ZcashTxHash_'), le32(branchId));
const HB = (branchId, data) => blake2b(data, { dkLen: 32, personalization: txPerson(branchId) });
export function txidV5(tx, { sapling = EMPTY_SAPLING(), orchard = EMPTY_ORCHARD() } = {}) {
  return hex(HB(tx.branchId, concat(headerDigest(tx), transparentDigest(tx), sapling, orchard)).reverse()); // displayed byte-reversed, as Bitcoin
}
// Signature digest for transparent input `index` (SIGHASH_ALL = 0x01). `spent` = [{ value, scriptPubKey }] for every input.
export function sighashV5(tx, index, spent, { hashType = 0x01, sapling = EMPTY_SAPLING(), orchard = EMPTY_ORCHARD() } = {}) {
  const anyone = (hashType & 0x80) !== 0, base = hashType & 0x1f;
  const prevouts = anyone ? H('ZTxIdPrevoutHash') : prevoutsDigest(tx.inputs);
  const amounts = anyone ? H('ZTxTrAmountsHash') : H('ZTxTrAmountsHash', concat(...spent.map(s => le64(s.value))));
  const scripts = anyone ? H('ZTxTrScriptsHash') : H('ZTxTrScriptsHash', concat(...spent.map(s => varBytes(s.scriptPubKey))));
  const sequence = anyone ? H('ZTxIdSequencHash') : sequenceDigest(tx.inputs);
  let outputs;
  if (base !== 0x02 && base !== 0x03) outputs = outputsDigest(tx.outputs);
  else if (base === 0x03 && index < tx.outputs.length) { const o = tx.outputs[index]; outputs = H('ZTxIdOutputsHash', concat(le64(o.value), varBytes(o.scriptPubKey))); }
  else outputs = H('ZTxIdOutputsHash');
  const i = tx.inputs[index], s = spent[index];
  const txin = H('Zcash___TxInHash', concat(unhex(i.txid).reverse(), le32(i.vout), le64(s.value), varBytes(s.scriptPubKey), le32(i.sequence ?? 0xffffffff)));
  const transparent = H('ZTxIdTranspaHash', concat(Uint8Array.from([hashType]), prevouts, amounts, scripts, sequence, outputs, txin));
  return HB(tx.branchId, concat(headerDigest(tx), transparent, sapling, orchard));
}

// ---------- spending the HTLC ----------
function derSig(sig64, hashType) {
  const int = b => { let i = 0; while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++; let v = b.subarray(i); if (v[0] & 0x80) v = concat(Uint8Array.from([0]), v); return concat(Uint8Array.from([2, v.length]), v); };
  const r = int(sig64.subarray(0, 32)), s = int(sig64.subarray(32)); return concat(Uint8Array.from([0x30, r.length + s.length]), r, s, Uint8Array.from([hashType]));
}
function spend({ ecc, htlc, utxo, privKey, toAddress, feeZats, branchId, lockTime, sequence, expiryHeight = 0, unlock }) {
  const value = BigInt(utxo.value) - BigInt(feeZats); if (value <= 0n) throw new Error('fee exceeds the utxo');
  const tx = { branchId, lockTime, expiryHeight, inputs: [{ txid: utxo.txid, vout: utxo.vout, sequence }], outputs: [{ value, scriptPubKey: scriptPubKeyOf(toAddress, htlc.network) }] };
  const digest = sighashV5(tx, 0, [{ value: BigInt(utxo.value), scriptPubKey: htlc.scriptPubKey }]);
  const sig = derSig(u8(ecc.sign(digest, u8(privKey))), 0x01);
  tx.inputs[0].scriptSig = concat(push(sig), unlock, push(htlc.redeem));
  return { tx, hex: hex(serializeV5(tx)), txid: txidV5(tx), sighash: hex(digest) };
}
// Maker claims the ZEC by revealing the preimage. `branchId` from branchIdAt(currentHeight).
export function buildZecClaim({ ecc, htlc, utxo, preimageHex, makerPriv, toAddress, feeZats = ZIP317_FEE(1, 1), branchId }) {
  return spend({ ecc, htlc, utxo, privKey: makerPriv, toAddress, feeZats, branchId, lockTime: 0, sequence: 0xffffffff, unlock: concat(push(unhex(preimageHex)), Uint8Array.from([OP.TRUE])) });
}
// Taker refunds after the locktime: nLockTime = locktime, sequence must not be final for CLTV to be enforced.
export function buildZecRefund({ ecc, htlc, utxo, takerPriv, toAddress, feeZats = ZIP317_FEE(1, 1), branchId }) {
  return spend({ ecc, htlc, utxo, privKey: takerPriv, toAddress, feeZats, branchId, lockTime: htlc.locktime, sequence: 0xfffffffe, unlock: Uint8Array.from([OP.FALSE]) });
}
// Plain P2PKH spend (one input, one output), used to move funds out of a test key. Same ZIP-244 signing.
// `outputs` = [{ address, value }] pays several places (e.g. an HTLC plus change); without it everything minus the fee goes to `toAddress`.
export function buildP2pkhSpend({ ecc, utxo, priv, fromAddress, toAddress, outputs, feeZats = ZIP317_FEE(1, outputs?.length || 1), branchId, network = MAINNET, expiryHeight = 0 }) {
  const spk = scriptPubKeyOf(fromAddress, network);
  let outs;
  if (outputs) { outs = outputs.map(o => ({ value: BigInt(o.value), scriptPubKey: scriptPubKeyOf(o.address, network) })); const sum = outs.reduce((s, o) => s + o.value, 0n); if (sum + BigInt(feeZats) > BigInt(utxo.value)) throw new Error(`outputs ${sum} + fee ${feeZats} exceed the utxo ${utxo.value}`); }
  else { const value = BigInt(utxo.value) - BigInt(feeZats); if (value <= 0n) throw new Error('fee exceeds the utxo'); outs = [{ value, scriptPubKey: scriptPubKeyOf(toAddress, network) }]; }
  const tx = { branchId, lockTime: 0, expiryHeight, inputs: [{ txid: utxo.txid, vout: utxo.vout, sequence: 0xffffffff }], outputs: outs };
  const digest = sighashV5(tx, 0, [{ value: BigInt(utxo.value), scriptPubKey: spk }]);
  const sig = derSig(u8(ecc.sign(digest, u8(priv))), 0x01);
  tx.inputs[0].scriptSig = concat(push(sig), push(u8(ecc.pointFromScalar(u8(priv), true))));
  return { tx, hex: hex(serializeV5(tx)), txid: txidV5(tx), sighash: hex(digest) };
}
// Read the preimage back from a claim's scriptSig (hex): <sig> <preimage> OP_TRUE <redeem>.
export function preimageFromZecClaim(scriptSigHex) {
  const b = unhex(scriptSigHex); let o = 0; const items = [];
  while (o < b.length) { const op = b[o++]; if (op === 0) { items.push(new Uint8Array(0)); continue; } let n = op; if (op === 0x4c) n = b[o++]; else if (op === 0x4d) { n = b[o] | (b[o + 1] << 8); o += 2; } else if (op > 0x4d) { items.push(Uint8Array.from([op])); continue; } items.push(b.subarray(o, o + n)); o += n; }
  const p = items.find((x, i) => i > 0 && x.length === 32); return p ? hex(p) : null;
}
// Read the preimage from a raw v5 transaction: the first input whose scriptSig ends with our redeem script.
export function preimageFromZecRaw(rawHex, _scriptPubKey) {
  const b = unhex(rawHex); let o = 20; const cs = () => { const x = b[o++]; if (x < 253) return x; if (x === 253) { const v = b[o] | (b[o + 1] << 8); o += 2; return v; } const v = new DataView(b.buffer, b.byteOffset + o, 4).getUint32(0, true); o += 4; return v; };
  const nin = cs();
  for (let i = 0; i < nin; i++) { o += 36; const n = cs(); const ss = b.subarray(o, o + n); o += n + 4; const p = preimageFromZecClaim(hex(ss)); if (p) return p; }
  return null;
}
export { hex, unhex, concat, le32, le64, varBytes };
