#!/usr/bin/env node
// AtomicRune MCP server: gives an agent the protocol as tools. Read-only, no keys, no API keys.
// Plain JSON-RPC 2.0 over stdio (one JSON object per line), no SDK. Works with Claude Desktop, Claude Code, Cursor
// or any MCP client. Every tool reads the chains directly: Solana RPC, mempool.space, Zcash Explorer, a Monero node.
import { createInterface } from 'node:readline';
import { Connection, PublicKey, bitcoin, ecc } from '../swap/client/libs.js';
import { decodeEscrow, listEscrows, PROGRAM_ID, sha256hex } from '../swap/client/solana-swap.js';
import { bundleOf, bundleState } from '../swap/client/bundle.js';
import { makeHtlc, makeHtlcWsh, preimageFromClaimTx, LITECOIN } from '../swap/client/btc-htlc.js';
import * as ltc from '../swap/client/ltc-net.js';
import { makeZecHtlc, locktimeFor, chainOfNonce, preimageFromZecRaw, nonceFor } from '../swap/client/zec-htlc.js';
import * as zec from '../swap/client/zec-net.js';
import { decodeEscrow as decodeXmrEscrow, listEscrows as listXmrEscrows, XMR_PROGRAM_ID } from '../swap/client/solana-xmr.js';
import * as xmr from '../swap/client/xmr.js';
import * as xmrNet from '../swap/client/xmr-net.js';

bitcoin.initEccLib(ecc);
const RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const FEED = process.env.ATOMICRUNE_FEED || 'https://www.atomicrune.com/feed/swaps.json';
const ZERO = '00'.repeat(32); const NULL = '11111111111111111111111111111111';
const conn = new Connection(RPC, 'confirmed');
const mempool = p => fetch('https://mempool.space/api' + p).then(r => r.ok ? r.json() : null).catch(() => null);
const iso = t => new Date(Number(t) * 1000).toISOString();
const hex32 = (s, what) => { const h = String(s || '').toLowerCase().replace(/^0x/, ''); if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`${what} must be 32 bytes of hex`); return h; };

// ---- what an escrow looks like to an agent ----
function viewEscrow(address, e) {
  const chain = chainOfNonce(e.nonce);
  return {
    escrow: address, status: e.statusText, chain, program: PROGRAM_ID.toBase58(),
    maker: e.maker.toBase58(), taker: e.taker.toBase58() === NULL ? null : e.taker.toBase58(),
    mint: e.mint.toBase58(), amount: e.amount.toString(), wantSats: e.wantSats.toString(),
    hash: e.hash, preimage: e.preimage === ZERO ? null : e.preimage,
    createdAt: iso(e.createdAt), acceptedAt: Number(e.acceptedAt) ? iso(e.acceptedAt) : null, expiry: iso(e.expiry),
    refundBlocks: e.btcCsvBlocks, makerKey: e.btcXonly, takerKey: e.takerBtcXonly === ZERO ? null : e.takerBtcXonly,
    nonce: e.nonce.toString(),
  };
}
function htlcOf(e) {
  if (e.takerBtcXonly === ZERO) return null;
  if (chainOfNonce(e.nonce) === 'zec') {
    const locktime = locktimeFor({ acceptedAt: e.acceptedAt, btcCsvBlocks: e.btcCsvBlocks });
    const h = makeZecHtlc({ hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, locktime });
    return { chain: 'zec', address: h.address, kind: 'P2SH', refund: { kind: 'OP_CHECKLOCKTIMEVERIFY', after: iso(locktime) }, explorer: `${zec.EXPLORER}/address/${h.address}` };
  }
  if (chainOfNonce(e.nonce) === 'ltc') {
    const { address } = makeHtlcWsh({ bitcoin, hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, csvBlocks: e.btcCsvBlocks, network: LITECOIN });
    return { chain: 'ltc', address, kind: 'P2WSH', refund: { kind: 'OP_CHECKSEQUENCEVERIFY', blocks: e.btcCsvBlocks }, explorer: ltc.EXPLORER.address(address) };
  }
  const wsh = chainOfNonce(e.nonce) === 'wsh';
  const { address } = (wsh ? makeHtlcWsh : makeHtlc)({ bitcoin, hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, csvBlocks: e.btcCsvBlocks, network: bitcoin.networks.bitcoin });
  return { chain: wsh ? 'wsh' : 'btc', address, kind: wsh ? 'P2WSH' : 'P2TR', refund: { kind: 'OP_CHECKSEQUENCEVERIFY', blocks: e.btcCsvBlocks }, explorer: `https://mempool.space/address/${address}` };
}
async function readEscrow(address) {
  let pk; try { pk = new PublicKey(address); } catch { throw new Error('not a Solana address'); }
  const info = await conn.getAccountInfo(pk);
  if (!info) throw new Error('no account at ' + address);
  if (!info.owner.equals(PROGRAM_ID)) throw new Error('account is not an AtomicRune escrow (owner ' + info.owner.toBase58() + ')');
  return decodeEscrow(info.data);
}
// Split settlement: the other escrows of the same maker behind the same hash (none for a plain swap).
async function siblingsOf(address, e) {
  const all = await listEscrows(conn, { hash: e.hash }).catch(() => []);
  return bundleOf(all, e.hash, e.maker.toBase58()).filter(x => x.address.toBase58() !== address);
}
// The other chain, read: funding, spend, and the secret if the spend was a claim.
async function readOtherChain(e, htlc) {
  if (!htlc) return null;
  if (htlc.chain === 'zec') {
    const txs = await zec.addressTxs(htlc.address).catch(() => []);
    const fund = txs.filter(t => t.delta_zat > 0).at(-1), spend = txs.find(t => t.delta_zat < 0); const inBlock = t => t.status === 'confirmed' || t.status === 'final';
    const out = { funded: fund ? { txid: fund.txid, zats: fund.delta_zat, block: inBlock(fund) ? fund.height : null, time: fund.time || null, feeZats: fund.fee_zat } : null, spend: null, secret: null };
    if (spend) { const raw = await zec.rawTx(spend.txid); const s = raw ? preimageFromZecRaw(raw) : null;
      out.spend = { txid: spend.txid, kind: s ? 'claim' : 'refund', block: inBlock(spend) ? spend.height : null, time: spend.time || null, feeZats: spend.fee_zat }; out.secret = s; }
    return out;
  }
  const txs = (htlc.chain === 'ltc' ? await ltc.addressTxs(htlc.address).catch(() => null) : await mempool(`/address/${htlc.address}/txs`)) || [];
  const out = { funded: null, spend: null, secret: null };
  for (const t of txs) {
    const o = t.vout.find(o => o.scriptpubkey_address === htlc.address); if (o && !out.funded) out.funded = { txid: t.txid, sats: o.value, block: t.status.block_height || null, time: t.status.block_time || null, feeSats: t.fee };
    const i = t.vin.find(i => i.prevout?.scriptpubkey_address === htlc.address);
    if (i) { const claim = (i.witness || []).length === 4; out.spend = { txid: t.txid, kind: claim ? 'claim' : 'refund', block: t.status.block_height || null, time: t.status.block_time || null, feeSats: t.fee }; if (claim) out.secret = preimageFromClaimTx(i.witness) || null; }
  }
  return out;
}

// ---- tools ----
const tools = {
  protocol: {
    description: 'What AtomicRune is, in one object: program id, chains, the two scripts, the timelock rule, and the links. Call this first.',
    input: { type: 'object', properties: {} },
    run: async () => ({
      name: 'AtomicRune', program: PROGRAM_ID.toBase58(), network: 'mainnet', immutable: true, admin: null, fees: 'none at the protocol level',
      summary: 'Atomic swaps between SPL tokens on Solana (Runes brought to Solana, or any SPL token) and BTC, LTC or ZEC. The maker locks tokens behind sha256(secret) on Solana; the taker locks BTC or ZEC behind the same hash on the other chain. Claiming either side publishes the secret that opens the other. Timelocks refund both sides if anyone stalls.',
      chains: { btc: { script: 'Taproot P2TR, claim leaf OP_SHA256 <hash> OP_EQUALVERIFY <maker> OP_CHECKSIG, refund leaf <n> OP_CHECKSEQUENCEVERIFY OP_DROP <taker> OP_CHECKSIG, NUMS internal key' },
               wsh: { script: 'P2WSH, one witness script: OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <maker> OP_CHECKSIG OP_ELSE <n> OP_CHECKSEQUENCEVERIFY OP_DROP <taker> OP_CHECKSIG OP_ENDIF. No key path: the chain shows sha256(script) until the spend. Escrow nonce top byte 2' },
               ltc: { script: 'Litecoin, the same P2WSH witness script as wsh, byte for byte, with the ltc1q prefix. Escrow nonce top byte 3. CSV blocks are 2.5-minute blocks there' },
                zec: { script: 'P2SH on the transparent pool (t3), OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <maker> OP_CHECKSIG OP_ELSE <locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP <taker> OP_CHECKSIG OP_ENDIF, locktime = acceptedAt + blocks × 600 s' } },
      chainByte: 'the top byte of the escrow nonce: 0 Bitcoin Taproot, 1 Zcash, 2 Bitcoin P2WSH, 3 Litecoin',
      split: { what: 'several escrows of one maker behind one hash are one deal: a Rune sale paid part in BTC and part in ZEC, or two Runes for one payment. One secret opens every leg', rule: 'the maker claims nothing until every leg is funded', tool: 'bundle', doc: 'docs/split.md' },
      monero: { program: XMR_PROGRAM_ID.toBase58(), status: 'live on mainnet since 2026-12-25, immutable (upgrade authority burned)', lock: 'no hash: the escrow stores two ed25519 points K_m and K_t. The taker pays XMR to the address whose spend key is k_m + k_t. claim must reveal k_t (maker then sweeps the XMR), refund after expiry must reveal k_m (taker sweeps it back). Monero runs no script.', tool: 'xmr', doc: 'docs/monero.md' },
      instructions: ['lock', 'accept', 'claim', 'refund'], expiryBounds: '30 minutes to 14 days',
      rule: "the taker's refund on BTC/ZEC must open before the maker's Solana expiry, with margin on each side",
      links: { site: 'https://www.atomicrune.com', app: 'https://www.atomicrune.com/app', verify: 'https://www.atomicrune.com/verify', code: 'https://github.com/AtomicRune/atomicrune', feed: FEED },
    }),
  },
  offers: {
    description: 'List escrows of the program: open offers waiting for a taker, accepted ones, and settled swaps with their receipts. Reads the public ledger feed (fast) or the chain (live).',
    input: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'accepted', 'claimed', 'refunded'], description: 'filter by state' }, source: { type: 'string', enum: ['feed', 'chain'], description: 'feed (default, with receipts and fees) or chain (every escrow account, right now)' }, limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    run: async ({ status, source = 'feed', limit = 50 } = {}) => {
      let list;
      if (source === 'chain') list = (await listEscrows(conn)).map(e => viewEscrow(e.address.toBase58(), e)).sort((a, b) => a.createdAt < b.createdAt ? 1 : -1);
      else { const f = await fetch(FEED).then(r => r.json()); list = f.offers.map(o => ({ ...o, chain: o.chain || 'btc' })); }
      if (status) list = list.filter(o => o.status === status);
      return { count: list.length, offers: list.slice(0, limit) };
    },
  },
  escrow: {
    description: 'Decode one escrow account from Solana: parties, amount, sats wanted, hash, secret if claimed, expiry, chain (btc, wsh or zec) and, once a taker has accepted, the HTLC address on the other chain rebuilt from the on-chain data. If the maker has other escrows behind the same hash (a split settlement), `bundle` lists them.',
    input: { type: 'object', properties: { address: { type: 'string', description: 'escrow account (base58)' } }, required: ['address'] },
    run: async ({ address }) => { const e = await readEscrow(address); const sib = await siblingsOf(address, e);
      return { ...viewEscrow(address, e), htlc: htlcOf(e), bundle: sib.length ? bundleState([{ ...e, address: new PublicKey(address) }, ...sib]) : null, explorer: `https://solscan.io/account/${address}` }; },
  },
  verify: {
    description: 'Verify a swap end to end, like atomicrune.com/verify: reads the escrow on Solana, rebuilds the HTLC on Bitcoin or Zcash, reads funding and spend there, extracts the secret from the claim and checks it against the hash on both chains. Returns every check with pass/fail. Optionally checks a secret you hold.',
    input: { type: 'object', properties: { address: { type: 'string', description: 'escrow account (base58)' }, secret: { type: 'string', description: 'optional: 32-byte hex secret to test against the hash' } }, required: ['address'] },
    run: async ({ address, secret }) => {
      const e = await readEscrow(address); const htlc = htlcOf(e); const other = await readOtherChain(e, htlc);
      const checks = [];
      const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail });
      check('escrow owned by the program', true, PROGRAM_ID.toBase58());
      if (e.preimage !== ZERO) check('secret on Solana opens the hash', sha256hex(e.preimage) === e.hash, e.preimage);
      if (secret) { const s = hex32(secret, 'secret'); check('your secret opens this escrow', sha256hex(s) === e.hash, s); }
      if (htlc) {
        check('HTLC address rebuilt from on-chain data', true, htlc.address);
        check(`HTLC funded on ${htlc.chain.toUpperCase()}`, !!other?.funded, other?.funded || 'nothing received yet');
        if (other?.spend) {
          check(`HTLC ${other.spend.kind} seen`, true, other.spend);
          if (other.secret) { check(`secret on ${htlc.chain.toUpperCase()} opens the hash`, sha256hex(other.secret) === e.hash, other.secret);
            if (e.preimage !== ZERO) check('same secret on both chains', other.secret === e.preimage); }
        }
      } else check('HTLC exists', false, 'no taker yet, so no address exists');
      const expired = Date.now() / 1000 > Number(e.expiry);
      // split settlement: every sibling leg must be funded before the maker's first claim, since that claim opens all of them
      const sib = await siblingsOf(address, e); let bundle = null;
      if (sib.length) {
        const funded = { [address]: !!other?.funded };
        for (const x of sib) { const h = htlcOf(x); const o = await readOtherChain(x, h); funded[x.address.toBase58()] = !!o?.funded; }
        bundle = bundleState([{ ...e, address: new PublicKey(address) }, ...sib], funded);
        check('bundle: every leg funded before the secret was revealed', !bundle.revealed || bundle.allFunded, bundle.legs.map(l => `${l.escrow.slice(0, 8)}… ${l.chain} ${l.funded ? 'funded' : 'not funded'}`).join(' · '));
      }
      return { escrow: viewEscrow(address, e), htlc, otherChain: other, bundle, expired, consistent: checks.every(c => c.ok), checks };
    },
  },
  bundle: {
    description: 'Split settlement: the escrows of one maker that share a hash, read as one deal. Give any escrow of the bundle or the hash itself. Returns every leg (chain, state, price, taker), whether each paying leg is funded, and whether the maker may claim yet: only when every leg is funded, because the first claim reveals the secret that opens all the escrows.',
    input: { type: 'object', properties: { address: { type: 'string', description: 'any escrow of the bundle (base58)' }, hash: { type: 'string', description: 'or the 32-byte hex hash the legs share' }, maker: { type: 'string', description: 'with hash: restrict to this maker' } } },
    run: async ({ address, hash, maker }) => {
      let legs;
      if (address) { const e = await readEscrow(address); legs = [{ ...e, address: new PublicKey(address) }, ...await siblingsOf(address, e)]; }
      else if (hash) { const h = hex32(hash, 'hash'); legs = bundleOf(await listEscrows(conn, { hash: h }), h, maker); if (!legs.length) throw new Error('no escrow with that hash'); }
      else throw new Error('give address or hash');
      const funded = {}; const htlcs = {};
      for (const x of legs) { const h = htlcOf(x); const o = await readOtherChain(x, h); const id = x.address.toBase58(); funded[id] = !!o?.funded; htlcs[id] = h ? { chain: h.chain, address: h.address, funded: o?.funded || null, spend: o?.spend || null } : null; }
      const b = bundleState(legs, funded);
      return { ...b, legs: b.legs.map(l => ({ ...l, htlc: htlcs[l.escrow] })), isBundle: legs.length > 1, doc: 'https://github.com/AtomicRune/atomicrune/blob/main/docs/split.md' };
    },
  },
  htlc_address: {
    description: 'Rebuild the address the taker must pay, from the swap parameters, without reading any chain. Lets an agent check an address someone sent it before paying. BTC (Taproot) and WSH (P2WSH, no key path) need the CSV block count; ZEC needs the absolute locktime (unix seconds) or acceptedAt + blocks.',
    input: { type: 'object', properties: { chain: { type: 'string', enum: ['btc', 'wsh', 'ltc', 'zec'] }, hash: { type: 'string' }, makerKey: { type: 'string', description: 'maker x-only key, 32-byte hex' }, takerKey: { type: 'string', description: 'taker x-only key, 32-byte hex' }, blocks: { type: 'integer', description: 'refund blocks (CSV on BTC; on ZEC multiplied by 600 s and added to acceptedAt)' }, acceptedAt: { type: 'integer', description: 'ZEC: unix seconds of the accept' }, locktime: { type: 'integer', description: 'ZEC: absolute locktime, overrides acceptedAt + blocks' } }, required: ['chain', 'hash', 'makerKey', 'takerKey'] },
    run: async ({ chain, hash, makerKey, takerKey, blocks, acceptedAt, locktime }) => {
      const h = hex32(hash, 'hash'), mk = hex32(makerKey, 'makerKey'), tk = hex32(takerKey, 'takerKey');
      if (chain === 'zec') { const lt = locktime ?? (acceptedAt != null && blocks != null ? locktimeFor({ acceptedAt, btcCsvBlocks: blocks }) : null); if (lt == null) throw new Error('zec needs locktime, or acceptedAt and blocks');
        const z = makeZecHtlc({ hashHex: h, makerXonlyHex: mk, takerXonlyHex: tk, locktime: lt }); return { chain, address: z.address, redeemScript: z.redeemHex, locktime: lt, refundAfter: iso(lt) }; }
      if (blocks == null) throw new Error('btc needs blocks');
      if (chain === 'ltc') { const w = makeHtlcWsh({ bitcoin, hashHex: h, makerXonlyHex: mk, takerXonlyHex: tk, csvBlocks: blocks, network: LITECOIN }); return { chain, address: w.address, witnessScript: w.witnessScript.toString('hex'), refundBlocks: blocks, note: 'same witness script as Bitcoin P2WSH, Litecoin address prefix' }; }
      if (chain === 'wsh') { const w = makeHtlcWsh({ bitcoin, hashHex: h, makerXonlyHex: mk, takerXonlyHex: tk, csvBlocks: blocks, network: bitcoin.networks.bitcoin }); return { chain, address: w.address, witnessScript: w.witnessScript.toString('hex'), refundBlocks: blocks, keyPath: false }; }
      const b = makeHtlc({ bitcoin, hashHex: h, makerXonlyHex: mk, takerXonlyHex: tk, csvBlocks: blocks, network: bitcoin.networks.bitcoin });
      return { chain, address: b.address, claimLeaf: b.claimLeaf.toString('hex'), refundLeaf: b.refundLeaf.toString('hex'), refundBlocks: blocks };
    },
  },
  secret: {
    description: 'Generate a fresh 32-byte secret and its sha256 hash, and a nonce for the chosen chain, for a maker who is about to lock. The secret is returned to the caller only; this server stores nothing. Keep it private until you claim.',
    input: { type: 'object', properties: { chain: { type: 'string', enum: ['btc', 'wsh', 'ltc', 'zec'], description: 'which chain and script the taker will pay on (sets the top byte of the nonce): btc = Taproot, wsh = P2WSH, ltc = Litecoin P2WSH with no key path, zec = Zcash' } } },
    run: async ({ chain = 'btc' } = {}) => { const { randomBytes } = await import('node:crypto'); const s = randomBytes(32).toString('hex'); return { secret: s, hash: sha256hex(s), chain, nonce: nonceFor(chain).toString(), note: 'lock with this hash and nonce; reveal the secret only when you claim the other side' }; },
  },
  chains: {
    description: 'Live tips and fee hints: Solana slot, Bitcoin height and recommended sat/vB, Zcash height and active network upgrade, Monero height. Useful before picking expiries and refund blocks.',
    input: { type: 'object', properties: {} },
    run: async () => {
      const [slot, btcH, fees, z, m, ltcH] = await Promise.all([conn.getSlot().catch(() => null), mempool('/blocks/tip/height'), mempool('/v1/fees/recommended'), zec.currentBranchId().catch(() => null), xmrNet.info().catch(() => null), ltc.tipHeight().catch(() => null)]);
      return { solana: { slot, rpc: RPC }, bitcoin: { height: btcH, feesSatPerVb: fees }, litecoin: { height: ltcH, explorer: ltc.SPACE }, zcash: { height: z?.height ?? null, upgrade: z?.name ?? null, branchId: z ? '0x' + z.branchId.toString(16) : null, explorer: zec.EXPLORER }, monero: { height: m?.height ?? null, node: m?.node ?? null, note: 'no address explorer: balances are private by design' } };
    },
  },
  xmr: {
    description: 'The Monero leg (program 3qAd…kS4V on mainnet). Without arguments: how it works. With an escrow address of the XMR program: the escrow decoded, the swap address on Monero rebuilt from the two on-chain points (spend key K_m + K_t, shared view key), which scalar has been revealed and who can therefore sweep the XMR. With makerPoint and takerPoint: the address computed locally, to check one before paying it. Monero has no explorer: this never reads a Monero balance.',
    input: { type: 'object', properties: { address: { type: 'string', description: 'escrow account of the XMR program (base58)' }, makerPoint: { type: 'string', description: 'K_m, 32 bytes hex' }, takerPoint: { type: 'string', description: 'K_t, 32 bytes hex' }, net: { type: 'string', enum: ['mainnet', 'stagenet', 'testnet'], description: 'Monero network for a local address computation (default mainnet)' }, rpc: { type: 'string', description: 'Solana RPC to read the escrow from (default: the server RPC, mainnet)' } } },
    run: async ({ address, makerPoint, takerPoint, net = 'mainnet', rpc } = {}) => {
      const how = {
        program: XMR_PROGRAM_ID.toBase58(), status: 'on mainnet since 2026-12-25, immutable; the XMR side of the first runs used stagenet coins', beside: PROGRAM_ID.toBase58() + ' (untouched)',
        idea: 'Monero has no script, so the lock lives on Solana. The escrow stores K_m = k_m·G and K_t = k_t·G on ed25519, the curve Monero signs with. The taker pays XMR to the standard address whose spend key is K_m + K_t and whose view key both sides derive from the two points. claim releases the tokens only against k_t (checked by the curve25519 syscall: k_t·G == K_t), so the maker then holds k_m + k_t and sweeps. refund after expiry releases them only against k_m, so the taker holds both halves and sweeps back. Exactly one scalar ever becomes public.',
        steps: ['maker: lock(amount, K_m, expiry, want_piconero, xmr_net)', 'taker: accept(K_t), then pays XMR to the swap address', 'taker: claim(k_t) takes the tokens', 'maker: restores any Monero wallet from spend key k_m + k_t and the shared view key, sweeps', 'or, after expiry: maker refund(k_m), taker restores the wallet with k_m + k_t and sweeps back'],
        honest: ['not post-quantum: this leg rests on the discrete log of ed25519, not on a hash', 'the swap address is watchable by anyone who reads the escrow: the view key derives from the two public points. The payer\'s other funds stay private through Monero\'s own ring signatures', 'no public explorer on Monero: the receipt is the Solana side plus a transaction key the payer can publish'],
        doc: 'https://github.com/AtomicRune/atomicrune/blob/main/docs/monero.md',
      };
      if (makerPoint && takerPoint) { const a = xmr.swapAddress(hex32(makerPoint, 'makerPoint'), hex32(takerPoint, 'takerPoint'), net); return { ...a, note: 'computed locally from the two points; pay only if it matches the escrow' }; }
      if (!address) return how;
      let pk; try { pk = new PublicKey(address); } catch { throw new Error('not a Solana address'); }
      const c2 = rpc ? new Connection(rpc, 'confirmed') : conn;
      const info = await c2.getAccountInfo(pk); if (!info) throw new Error('no account at ' + address + ' on ' + (rpc || RPC));
      if (!info.owner.equals(XMR_PROGRAM_ID)) throw new Error('account is not an AtomicRune XMR escrow (owner ' + info.owner.toBase58() + ')');
      const e = decodeXmrEscrow(info.data); const taker = e.taker.toBase58() === NULL ? null : e.taker.toBase58();
      const out = { escrow: address, program: XMR_PROGRAM_ID.toBase58(), status: e.statusText, maker: e.maker.toBase58(), taker, mint: e.mint.toBase58(), amount: e.amount.toString(),
        wantXmr: (Number(e.wantPiconero) / 1e12).toString(), wantPiconero: e.wantPiconero.toString(), net: e.net, makerPoint: e.makerPoint, takerPoint: e.takerPoint === ZERO ? null : e.takerPoint,
        createdAt: iso(e.createdAt), acceptedAt: Number(e.acceptedAt) ? iso(e.acceptedAt) : null, expiry: iso(e.expiry), nonce: e.nonce.toString(), monero: null, revealed: null, sweep: null };
      if (out.takerPoint) { const a = xmr.swapAddress(e.makerPoint, e.takerPoint, e.xmrNet); out.monero = { address: a.address, spendPoint: a.spendPoint, viewPoint: a.viewPoint, viewSecret: a.viewSecret, note: 'anyone who reads the escrow can watch this address; only k_m + k_t can spend it' }; }
      if (e.takerScalar !== ZERO) { out.revealed = { which: 'k_t', scalar: e.takerScalar, by: 'claim' }; out.sweep = 'the maker: spend key = k_m + k_t, view key as above, restore any Monero wallet from keys'; }
      if (e.makerScalar !== ZERO) { out.revealed = { which: 'k_m', scalar: e.makerScalar, by: 'refund' }; out.sweep = 'the taker: spend key = k_m + k_t, view key as above, restore any Monero wallet from keys'; }
      return out;
    },
  },
  quantum: {
    description: 'Post-quantum posture, stated plainly: what a large quantum computer would break here and what it would not. Without an address: the static map (hashlock, signatures, key exposure per chain, the attack, what holds). With an escrow address: the live exposure of that swap, read from the chains: which keys are public since when, whether the HTLC has a key path, how long the coins sat exposed.',
    input: { type: 'object', properties: { address: { type: 'string', description: 'optional escrow account (base58)' } } },
    run: async ({ address } = {}) => {
      const posture = {
        hashlock: { primitive: 'sha256', secretBytes: 32, preimage: { classical: '2^256', grover: '2^128' }, verdict: 'resistant',
          note: 'Grover halves the exponent and nothing more. 2^128 is out of reach for any machine. The lock does not depend on a curve.' },
        signatures: { solana: 'ed25519', bitcoin: 'schnorr on secp256k1', zcash: 'ecdsa on secp256k1', verdict: 'not resistant',
          note: 'Shor on a large fault-tolerant quantum computer derives each private key from its public key. No such machine exists today.' },
        exposure: {
          solana: 'the escrow stores the maker Solana key and the maker x-only key for BTC or ZEC from lock; the taker keys from accept',
          bitcoin: 'P2TR: the output key sits in the scriptPubKey from funding on, so a key path exists. The internal key is NUMS: nobody holds it today; Shor could derive it',
          bitcoinWsh: 'P2WSH: sha256 of the script is all the chain shows until the spend. No key path, no output key, nothing to derive while funded. Keys appear only in the spending input',
          zcash: 'P2SH: only HASH160(script) is on chain until the spend; the public keys appear in the spending input',
        },
        attack: 'With such a machine: derive the maker key from the escrow, wait for the claim to put the secret in the mempool, outbid it with a competing spend. On Bitcoin, also a key-path spend at any moment while the HTLC is funded. Without the secret, nothing else opens.',
        holds: ['the secret: 256 bits behind sha256', 'atomicity: one secret opens both sides, or neither opens', 'the refund timelocks: consensus rules, not cryptography'],
        breaks: ['the maker and taker signatures on all three chains', 'the Taproot key path, held by nobody today but derivable'],
        mitigations: { now: ['fresh keys for every swap, never reused', 'short refund windows: exposure is minutes, not years', 'coins sit in the HTLC only between funding and claim'],
                       shipped: ['the P2WSH leg on Bitcoin (escrow nonce top byte 2): script hidden until spend, no key path, the same posture as the Zcash leg'] },
      };
      if (!address) return posture;
      const e = await readEscrow(address); const htlc = htlcOf(e); const other = await readOtherChain(e, htlc);
      const taker = e.taker.toBase58() === NULL ? null : e.taker.toBase58();
      const keysPublic = { makerSolana: { key: e.maker.toBase58(), curve: 'ed25519', since: iso(e.createdAt), where: 'escrow account' },
        makerOtherChain: { key: e.btcXonly, curve: 'secp256k1', since: iso(e.createdAt), where: 'escrow account' } };
      if (taker) { keysPublic.takerSolana = { key: taker, curve: 'ed25519', since: iso(e.acceptedAt), where: 'escrow account' };
        keysPublic.takerOtherChain = { key: e.takerBtcXonly, curve: 'secp256k1', since: iso(e.acceptedAt), where: 'escrow account' }; }
      const funded = other?.funded, spend = other?.spend;
      const coins = funded ? { from: { txid: funded.txid, block: funded.block, time: funded.time ? iso(funded.time) : null },
        until: spend ? { txid: spend.txid, kind: spend.kind, block: spend.block, time: spend.time ? iso(spend.time) : null } : 'still in the HTLC',
        seconds: funded.time ? (spend?.time || Math.floor(Date.now() / 1000)) - funded.time : null } : null;
      const keyPath = htlc?.kind === 'P2TR';
      return {
        escrow: address, chain: chainOfNonce(e.nonce), status: e.statusText,
        secret: other?.secret ? 'published in the claim on ' + htlc.chain.toUpperCase() + ', as designed' : e.preimage !== ZERO ? 'published on Solana, as designed' : 'not revealed yet',
        keysPublic, htlc: htlc ? { address: htlc.address, kind: htlc.kind, keyPath, scriptHiddenUntilSpend: !keyPath } : null, coinsExposed: coins,
        quantumSteal: keyPath ? 'key path: at any moment while funded, no secret needed' : 'only by outbidding the claim in the seconds between broadcast and block, after deriving the maker key',
        holds: posture.holds, breaks: posture.breaks,
      };
    },
  },
};

// ---- MCP over stdio ----
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const text = v => ({ content: [{ type: 'text', text: JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x, 2) }] });
const rl = createInterface({ input: process.stdin });
rl.on('line', async line => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg; if (id === undefined) return; // notifications need no answer
  try {
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'atomicrune', version: '1.0.0' }, instructions: 'AtomicRune: atomic swaps BTC/ZEC/XMR ⇄ SPL tokens on Solana. Read-only tools. Chains: BTC (Taproot or P2WSH), LTC, ZEC, XMR. Start with `protocol`, then `offers`, `verify` or `bundle` (split settlement).' } });
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.input })) } });
    if (method === 'tools/call') {
      const t = tools[params?.name]; if (!t) throw new Error('unknown tool ' + params?.name);
      try { return send({ jsonrpc: '2.0', id, result: text(await t.run(params.arguments || {})) }); }
      catch (e) { return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message }] } }); }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
  } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }); }
});
