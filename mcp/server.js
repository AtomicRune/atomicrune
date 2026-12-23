#!/usr/bin/env node
// AtomicRune MCP server: gives an agent the protocol as tools. Read-only, no keys, no API keys.
// Plain JSON-RPC 2.0 over stdio (one JSON object per line), no SDK. Works with Claude Desktop, Claude Code, Cursor
// or any MCP client. Every tool reads the chains directly: Solana RPC, mempool.space, Zcash Explorer.
import { createInterface } from 'node:readline';
import { Connection, PublicKey, bitcoin, ecc } from '../swap/client/libs.js';
import { decodeEscrow, listEscrows, PROGRAM_ID, sha256hex } from '../swap/client/solana-swap.js';
import { makeHtlc, preimageFromClaimTx } from '../swap/client/btc-htlc.js';
import { makeZecHtlc, locktimeFor, chainOfNonce, preimageFromZecRaw, nonceFor } from '../swap/client/zec-htlc.js';
import * as zec from '../swap/client/zec-net.js';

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
  const { address } = makeHtlc({ bitcoin, hashHex: e.hash, makerXonlyHex: e.btcXonly, takerXonlyHex: e.takerBtcXonly, csvBlocks: e.btcCsvBlocks, network: bitcoin.networks.bitcoin });
  return { chain: 'btc', address, kind: 'P2TR', refund: { kind: 'OP_CHECKSEQUENCEVERIFY', blocks: e.btcCsvBlocks }, explorer: `https://mempool.space/address/${address}` };
}
async function readEscrow(address) {
  let pk; try { pk = new PublicKey(address); } catch { throw new Error('not a Solana address'); }
  const info = await conn.getAccountInfo(pk);
  if (!info) throw new Error('no account at ' + address);
  if (!info.owner.equals(PROGRAM_ID)) throw new Error('account is not an AtomicRune escrow (owner ' + info.owner.toBase58() + ')');
  return decodeEscrow(info.data);
}
// The other chain, read: funding, spend, and the secret if the spend was a claim.
async function readOtherChain(e, htlc) {
  if (!htlc) return null;
  if (htlc.chain === 'zec') {
    const txs = await zec.addressTxs(htlc.address).catch(() => []);
    const fund = txs.filter(t => t.delta_zat > 0).at(-1), spend = txs.find(t => t.delta_zat < 0);
    const out = { funded: fund ? { txid: fund.txid, zats: fund.delta_zat, block: fund.status === 'confirmed' ? fund.height : null, feeZats: fund.fee_zat } : null, spend: null, secret: null };
    if (spend) { const raw = await zec.rawTx(spend.txid); const s = raw ? preimageFromZecRaw(raw) : null;
      out.spend = { txid: spend.txid, kind: s ? 'claim' : 'refund', block: spend.status === 'confirmed' ? spend.height : null, feeZats: spend.fee_zat }; out.secret = s; }
    return out;
  }
  const txs = await mempool(`/address/${htlc.address}/txs`) || [];
  const out = { funded: null, spend: null, secret: null };
  for (const t of txs) {
    const o = t.vout.find(o => o.scriptpubkey_address === htlc.address); if (o && !out.funded) out.funded = { txid: t.txid, sats: o.value, block: t.status.block_height || null, feeSats: t.fee };
    const i = t.vin.find(i => i.prevout?.scriptpubkey_address === htlc.address);
    if (i) { const claim = (i.witness || []).length === 4; out.spend = { txid: t.txid, kind: claim ? 'claim' : 'refund', block: t.status.block_height || null, feeSats: t.fee }; if (claim) out.secret = preimageFromClaimTx(i.witness) || null; }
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
      summary: 'Atomic swaps between SPL tokens on Solana (Runes brought to Solana, or any SPL token) and BTC or ZEC. The maker locks tokens behind sha256(secret) on Solana; the taker locks BTC or ZEC behind the same hash on the other chain. Claiming either side publishes the secret that opens the other. Timelocks refund both sides if anyone stalls.',
      chains: { btc: { script: 'Taproot P2TR, claim leaf OP_SHA256 <hash> OP_EQUALVERIFY <maker> OP_CHECKSIG, refund leaf <n> OP_CHECKSEQUENCEVERIFY OP_DROP <taker> OP_CHECKSIG, NUMS internal key' },
                zec: { script: 'P2SH on the transparent pool (t3), OP_IF OP_SHA256 <hash> OP_EQUALVERIFY <maker> OP_CHECKSIG OP_ELSE <locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP <taker> OP_CHECKSIG OP_ENDIF, locktime = acceptedAt + blocks × 600 s' } },
      chainByte: 'the top byte of the escrow nonce: 0 Bitcoin, 1 Zcash',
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
    description: 'Decode one escrow account from Solana: parties, amount, sats wanted, hash, secret if claimed, expiry, chain (btc or zec) and, once a taker has accepted, the HTLC address on the other chain rebuilt from the on-chain data.',
    input: { type: 'object', properties: { address: { type: 'string', description: 'escrow account (base58)' } }, required: ['address'] },
    run: async ({ address }) => { const e = await readEscrow(address); return { ...viewEscrow(address, e), htlc: htlcOf(e), explorer: `https://solscan.io/account/${address}` }; },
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
      return { escrow: viewEscrow(address, e), htlc, otherChain: other, expired, consistent: checks.every(c => c.ok), checks };
    },
  },
  htlc_address: {
    description: 'Rebuild the address the taker must pay, from the swap parameters, without reading any chain. Lets an agent check an address someone sent it before paying. BTC needs the CSV block count; ZEC needs the absolute locktime (unix seconds) or acceptedAt + blocks.',
    input: { type: 'object', properties: { chain: { type: 'string', enum: ['btc', 'zec'] }, hash: { type: 'string' }, makerKey: { type: 'string', description: 'maker x-only key, 32-byte hex' }, takerKey: { type: 'string', description: 'taker x-only key, 32-byte hex' }, blocks: { type: 'integer', description: 'refund blocks (CSV on BTC; on ZEC multiplied by 600 s and added to acceptedAt)' }, acceptedAt: { type: 'integer', description: 'ZEC: unix seconds of the accept' }, locktime: { type: 'integer', description: 'ZEC: absolute locktime, overrides acceptedAt + blocks' } }, required: ['chain', 'hash', 'makerKey', 'takerKey'] },
    run: async ({ chain, hash, makerKey, takerKey, blocks, acceptedAt, locktime }) => {
      const h = hex32(hash, 'hash'), mk = hex32(makerKey, 'makerKey'), tk = hex32(takerKey, 'takerKey');
      if (chain === 'zec') { const lt = locktime ?? (acceptedAt != null && blocks != null ? locktimeFor({ acceptedAt, btcCsvBlocks: blocks }) : null); if (lt == null) throw new Error('zec needs locktime, or acceptedAt and blocks');
        const z = makeZecHtlc({ hashHex: h, makerXonlyHex: mk, takerXonlyHex: tk, locktime: lt }); return { chain, address: z.address, redeemScript: z.redeemHex, locktime: lt, refundAfter: iso(lt) }; }
      if (blocks == null) throw new Error('btc needs blocks');
      const b = makeHtlc({ bitcoin, hashHex: h, makerXonlyHex: mk, takerXonlyHex: tk, csvBlocks: blocks, network: bitcoin.networks.bitcoin });
      return { chain, address: b.address, claimLeaf: b.claimLeaf.toString('hex'), refundLeaf: b.refundLeaf.toString('hex'), refundBlocks: blocks };
    },
  },
  secret: {
    description: 'Generate a fresh 32-byte secret and its sha256 hash, and a nonce for the chosen chain, for a maker who is about to lock. The secret is returned to the caller only; this server stores nothing. Keep it private until you claim.',
    input: { type: 'object', properties: { chain: { type: 'string', enum: ['btc', 'zec'], description: 'which chain the taker will pay on (sets the top byte of the nonce)' } } },
    run: async ({ chain = 'btc' } = {}) => { const { randomBytes } = await import('node:crypto'); const s = randomBytes(32).toString('hex'); return { secret: s, hash: sha256hex(s), chain, nonce: nonceFor(chain).toString(), note: 'lock with this hash and nonce; reveal the secret only when you claim the other side' }; },
  },
  chains: {
    description: 'Live tips and fee hints of the three chains: Solana slot, Bitcoin height and recommended sat/vB, Zcash height and active network upgrade. Useful before picking expiries and refund blocks.',
    input: { type: 'object', properties: {} },
    run: async () => {
      const [slot, btcH, fees, z] = await Promise.all([conn.getSlot().catch(() => null), mempool('/blocks/tip/height'), mempool('/v1/fees/recommended'), zec.currentBranchId().catch(() => null)]);
      return { solana: { slot, rpc: RPC }, bitcoin: { height: btcH, feesSatPerVb: fees }, zcash: { height: z?.height ?? null, upgrade: z?.name ?? null, branchId: z ? '0x' + z.branchId.toString(16) : null, explorer: zec.EXPLORER } };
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
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'atomicrune', version: '1.0.0' }, instructions: 'AtomicRune: atomic swaps BTC/ZEC ⇄ SPL tokens on Solana. Read-only tools. Start with `protocol`, then `offers` or `verify`.' } });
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
