// Monero side of an AtomicRune swap: keys, the shared address and the secrets, nothing else.
// Monero signs on ed25519 (same curve as Solana), so a scalar k and its point K = k·G mean the same
// thing on both chains. The swap address is the standard Monero address whose spend key is
// K_m + K_t (maker point + taker point) and whose view key both sides derive from those two points.
// Spending from it needs k_m + k_t: whichever scalar the Solana program forces into the open
// (k_t on claim, k_m on refund) hands the other party the full key. No adaptor signatures, no code
// on Monero. Sweeping is done with any Monero wallet restored from the two keys this module prints.
import { ed25519 } from '@noble/curves/ed25519';
import { keccak_256 } from '@noble/hashes/sha3';
import { randomBytes } from 'node:crypto';

const P = ed25519.ExtendedPoint;
export const L = ed25519.CURVE.n;                      // group order l = 2^252 + 27742317777372353535851937790883648493
export const NETS = { mainnet: 18, stagenet: 24, testnet: 53 }; // standard-address prefix bytes
const hex = b => Buffer.from(b).toString('hex');
const bytes = h => Buffer.from(h, 'hex');
const leToBig = b => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]); return n; };
const bigToLe = n => { const b = Buffer.alloc(32); for (let i = 0; i < 32; i++) { b[i] = Number(n & 0xffn); n >>= 8n; } return b; };

/// sc_reduce32: 32 little-endian bytes reduced mod l (how Monero turns random bytes into a scalar).
export const reduce32 = b => hex(bigToLe(leToBig(bytes(hex(b))) % L));
export const randomScalar = () => reduce32(randomBytes(32));
export const isCanonicalScalar = h => h.length === 64 && leToBig(bytes(h)) < L;
/// secret_key_to_public_key: k·G, compressed.
export const scalarToPoint = k => { if (!isCanonicalScalar(k)) throw new Error('scalar not canonical'); return hex(P.BASE.multiply(leToBig(bytes(k))).toRawBytes()); };
export const addPoints = (a, b) => hex(P.fromHex(a).add(P.fromHex(b)).toRawBytes());
export const addScalars = (a, b) => hex(bigToLe((leToBig(bytes(a)) + leToBig(bytes(b))) % L));
export const isValidPoint = h => { try { P.fromHex(h); return true; } catch { return false; } };
/// hash_to_scalar: keccak256 reduced mod l.
export const hashToScalar = (...parts) => reduce32(keccak_256(Buffer.concat(parts.map(p => Buffer.isBuffer(p) ? p : bytes(p)))));

/// The shared view key: both sides can derive it from the two public points, nobody else can
/// guess it without them (and the points only ever sit in the Solana escrow).
export function sharedView(makerPoint, takerPoint) {
  const v = hashToScalar(Buffer.from('AtomicRune/xmr/view'), makerPoint, takerPoint);
  return { viewSecret: v, viewPoint: scalarToPoint(v) };
}

// Monero base58: 8-byte blocks → 11 chars, the last block shorter per the table below.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BLOCK_CHARS = [0, 2, 3, 5, 6, 7, 9, 10, 11];
export function b58encode(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i += 8) {
    const block = buf.subarray(i, i + 8); let n = 0n; for (const x of block) n = (n << 8n) | BigInt(x);
    let s = ''; while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
    out += s.padStart(BLOCK_CHARS[block.length], '1');
  }
  return out;
}
export function b58decode(str) {
  const out = [];
  for (let i = 0; i < str.length; i += 11) {
    const chunk = str.slice(i, i + 11); const size = BLOCK_CHARS.indexOf(chunk.length);
    if (size < 0) throw new Error('bad base58 length');
    let n = 0n; for (const c of chunk) { const d = ALPHABET.indexOf(c); if (d < 0) throw new Error('bad base58 char'); n = n * 58n + BigInt(d); }
    const b = []; for (let j = 0; j < size; j++) { b.unshift(Number(n & 0xffn)); n >>= 8n; }
    if (n !== 0n) throw new Error('base58 block overflow');
    out.push(...b);
  }
  return Buffer.from(out);
}

/// Standard address = base58(prefix ‖ spendPoint ‖ viewPoint ‖ keccak(prefix ‖ spend ‖ view)[0..4]).
export function address(spendPoint, viewPoint, net = 'mainnet') {
  const prefix = typeof net === 'number' ? net : NETS[net]; if (prefix === undefined) throw new Error('unknown net');
  const body = Buffer.concat([Buffer.from([prefix]), bytes(spendPoint), bytes(viewPoint)]);
  return b58encode(Buffer.concat([body, Buffer.from(keccak_256(body)).subarray(0, 4)]));
}
export function decodeAddress(addr) {
  const raw = b58decode(addr); if (raw.length !== 69) throw new Error('not a standard address');
  const body = raw.subarray(0, 65); const sum = Buffer.from(keccak_256(body)).subarray(0, 4);
  if (!sum.equals(raw.subarray(65))) throw new Error('bad checksum');
  const net = Object.keys(NETS).find(k => NETS[k] === raw[0]);
  return { net, prefix: raw[0], spendPoint: hex(raw.subarray(1, 33)), viewPoint: hex(raw.subarray(33, 65)) };
}

/// Everything about one swap's Monero side, from the two points the escrow stores.
/// `net`: 0 mainnet, 1 stagenet, 2 testnet (the escrow's xmr_net byte) or a name.
export function swapAddress(makerPoint, takerPoint, net = 0) {
  const name = typeof net === 'number' ? ['mainnet', 'stagenet', 'testnet'][net] : net;
  const spendPoint = addPoints(makerPoint, takerPoint);
  const { viewSecret, viewPoint } = sharedView(makerPoint, takerPoint);
  return { net: name, address: address(spendPoint, viewPoint, name), spendPoint, viewPoint, viewSecret };
}
/// One side's fresh half: keep `scalar` private, put `point` in the escrow.
export function newHalf() { const scalar = randomScalar(); return { scalar, point: scalarToPoint(scalar) }; }
/// Once the other half is public (claim or refund on Solana), the full spend key for any wallet.
export function fullSpendKey(myScalar, theirScalar, makerPoint, takerPoint) {
  const spendSecret = addScalars(myScalar, theirScalar);
  const expect = addPoints(makerPoint, takerPoint);
  if (scalarToPoint(spendSecret) !== expect) throw new Error('scalars do not add up to the escrow points');
  return { spendSecret, viewSecret: sharedView(makerPoint, takerPoint).viewSecret };
}
