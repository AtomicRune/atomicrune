// Browser replacement for node:crypto's createHash('sha256') used by the client (sync, via @noble/hashes from bitcoinjs deps).
import { sha256 } from '@noble/hashes/sha256';
export function createHash(name) {
  if (name !== 'sha256') throw new Error('only sha256');
  const chunks = [];
  return { update(d) { chunks.push(d instanceof Uint8Array ? d : new TextEncoder().encode(String(d))); return this; }, digest(enc) { const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0)); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; } const h = sha256(all); return enc === 'hex' ? [...h].map(b => b.toString(16).padStart(2, '0')).join('') : Buffer.from(h); } };
}
export function randomBytes(n) { return Buffer.from(crypto.getRandomValues(new Uint8Array(n))); }
