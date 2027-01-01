// Split settlement: several escrows that share one hash form a bundle. The maker locks two (or more) escrows behind
// the same sha256(secret), each leg paid on the chain its nonce byte names (Bitcoin Taproot, Bitcoin P2WSH, Zcash),
// each with its own price. One secret opens every leg: the maker's first claim on any paying chain reveals it, and the
// taker then claims every escrow with it. So a Rune sale can be paid half in BTC and half in ZEC, or two Runes can be
// sold for one payment, with no change to the program (it only ever checks sha256(preimage) == hash).
//
// The one rule that keeps a bundle atomic: the maker claims nothing until every leg is funded. The secret is shared,
// so the first claim opens all the escrows at once; a leg left unfunded at that moment is tokens given away.
import { chainOfNonce } from './zec-htlc.js';

const ZERO = '00'.repeat(32); const NULL = '11111111111111111111111111111111';
const idOf = e => typeof e.escrow === 'string' ? e.escrow : e.address?.toBase58?.() || String(e.address);
const makerOf = e => typeof e.maker === 'string' ? e.maker : e.maker.toBase58();
const takerOf = e => { const t = typeof e.taker === 'string' || e.taker == null ? e.taker : e.taker.toBase58(); return t === NULL ? null : t; };
const stateOf = e => e.status === 'open' || e.status === 'accepted' || e.status === 'claimed' || e.status === 'refunded' ? e.status : e.statusText;

// Group escrows by (maker, hash). Only groups of two or more are bundles. Works on decoded escrows and on feed rows.
export function bundlesOf(escrows) {
  const by = new Map();
  for (const e of escrows) { const k = makerOf(e) + ':' + e.hash; if (!by.has(k)) by.set(k, []); by.get(k).push(e); }
  const out = [];
  for (const legs of by.values()) if (legs.length > 1) out.push(legs);
  return out;
}
export function bundleOf(escrows, hash, maker) {
  return escrows.filter(e => e.hash === hash && (!maker || makerOf(e) === maker));
}
// What a bundle looks like right now. `funded` says, per escrow id, whether its paying leg has received the coins
// (the readers fill it from the chains); without it, `claimable` is null: not known.
export function bundleState(legs, funded = null) {
  const rows = legs.map(e => ({ escrow: idOf(e), chain: e.chain || chainOfNonce(e.nonce), state: stateOf(e), taker: takerOf(e), wants: (e.wantSats ?? '').toString(), amount: (e.amount ?? '').toString(), mint: typeof e.mint === 'string' ? e.mint : e.mint?.toBase58?.(), funded: funded ? !!funded[idOf(e)] : null }));
  const accepted = rows.every(r => r.state !== 'open');
  const revealed = legs.some(e => e.preimage && e.preimage !== ZERO && e.preimage !== null);
  const settled = rows.every(r => r.state === 'claimed');
  const allFunded = funded ? rows.every(r => r.funded) : null;
  return {
    hash: legs[0]?.hash, maker: legs[0] && makerOf(legs[0]), legs: rows, size: rows.length,
    chains: [...new Set(rows.map(r => r.chain))], accepted, allFunded, revealed, settled,
    // the maker may claim a paying leg only once every leg is funded (the first claim opens all the escrows)
    claimable: allFunded === null ? null : accepted && allFunded && !settled,
    rule: 'the maker claims nothing until every leg is funded: the secret is shared, so the first claim opens every escrow',
  };
}
