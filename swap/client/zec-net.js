// Network access for the Zcash leg, without a Zcash library or an API key.
//  - reads: Zcash Explorer (mainnet.zcashexplorer.app, by Nighthawk): address utxos, address txs, tx detail, blocks
//  - broadcast and chain height: lightwalletd over gRPC (node:http2, hand-encoded protobuf), zec.rocks by default
//  - fallback: Blockchair (rate-limited without a key)
import http2 from 'node:http2';

export const EXPLORER = process.env.ZEC_EXPLORER || 'https://mainnet.zcashexplorer.app';
export const LIGHTWALLETD = process.env.ZEC_LIGHTWALLETD || 'https://zec.rocks:443';
const UA = { 'user-agent': 'atomicrune/1.0 (+https://www.atomicrune.com)' };
const get = async (url) => { const r = await fetch(url, { headers: UA }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.message || j.error || `${r.status} ${url}`); return j; };

export async function utxos(address) {
  const j = await get(`${EXPLORER}/api/v1/address/${address}/utxos`);
  return (j.utxos || []).map(u => ({ txid: u.txid, vout: u.vout, value: u.value_zat, height: u.status === 'confirmed' || u.status === 'final' ? u.height : 0, status: u.status })); // 'final' = confirmed past the reorg window
}
export async function addressTxs(address) { const j = await get(`${EXPLORER}/api/v1/address/${address}/txs`); return j.txs || []; }
export async function addressInfo(address) { return get(`${EXPLORER}/api/v1/address/${address}`); }
export async function tx(txid) { return get(`${EXPLORER}/api/v1/tx/${txid}`); }
export async function rawTx(txid) { const r = await fetch(`${EXPLORER}/transactions/${txid}/raw`, { headers: UA }); const t = (await r.text()).trim(); const m = t.match(/[0-9a-f]{100,}/i); return m ? m[0] : null; }
// Live branch id: the newest active upgrade in the explorer's table, mapped to its id. Falls back to the static table.
export async function currentBranchId() {
  const { BRANCH_IDS, branchIdAt } = await import('./zec-htlc.js');
  try { const j = await get(`${EXPLORER}/api/v1/upgrades`); const active = j.upgrades.filter(u => u.status === 'active' && BRANCH_IDS[u.name]); return { height: j.height, branchId: BRANCH_IDS[active[active.length - 1].name], name: active[active.length - 1].name }; }
  catch { const height = await tipHeight(); return { height, branchId: branchIdAt(height), name: 'static' }; }
}
export async function tipHeight() { try { return await grpcLatestHeight(); } catch { const j = await get(`${EXPLORER}/api/v1/blocks`); return j.blocks[0].height; } }

// ---- lightwalletd gRPC (CompactTxStreamer) ----
const varint = n => { const o = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v > 0n) b |= 0x80; o.push(b); } while (v > 0n); return Uint8Array.from(o); };
const frame = msg => { const h = new Uint8Array(5); new DataView(h.buffer).setUint32(1, msg.length); return Buffer.concat([h, msg]); };
function grpc(method, body, base = LIGHTWALLETD) {
  return new Promise((resolve, reject) => {
    const c = http2.connect(base); const chunks = []; let headers = {}, trailers = {};
    const req = c.request({ ':method': 'POST', ':path': `/cash.z.wallet.sdk.rpc.CompactTxStreamer/${method}`, 'content-type': 'application/grpc', te: 'trailers', ...UA });
    req.on('response', h => { headers = h; }); req.on('trailers', t => { trailers = t; });
    req.on('data', d => chunks.push(d)); req.on('error', e => { c.close(); reject(e); });
    req.on('end', () => { c.close(); const st = trailers['grpc-status'] ?? headers['grpc-status']; if (st && st !== '0') return reject(new Error(`grpc ${st}: ${decodeURIComponent(trailers['grpc-message'] || headers['grpc-message'] || '')}`)); const b = Buffer.concat(chunks); resolve(b.length >= 5 ? b.subarray(5, 5 + b.readUInt32BE(1)) : Buffer.alloc(0)); });
    req.end(frame(body)); setTimeout(() => { req.close(); c.close(); reject(new Error('grpc timeout')); }, 20000).unref();
  });
}
// minimal protobuf reader: returns { fieldNumber: [values] } with varints as BigInt and length-delimited as Buffer
function pbDecode(b) {
  const out = {}; let o = 0;
  const rv = () => { let r = 0n, s = 0n; for (;;) { const x = b[o++]; r |= BigInt(x & 0x7f) << s; if (!(x & 0x80)) return r; s += 7n; } };
  while (o < b.length) { const k = Number(rv()); const f = k >> 3, w = k & 7; let v; if (w === 0) v = rv(); else if (w === 2) { const n = Number(rv()); v = b.subarray(o, o + n); o += n; } else if (w === 1) { v = b.subarray(o, o + 8); o += 8; } else if (w === 5) { v = b.subarray(o, o + 4); o += 4; } else throw new Error('wire ' + w); (out[f] ||= []).push(v); }
  return out;
}
export async function grpcLatestHeight() { const r = pbDecode(await grpc('GetLatestBlock', Buffer.alloc(0))); return Number(r[1][0]); } // BlockID.height = 1
export async function broadcast(hex) {
  const data = Buffer.from(hex, 'hex'); const msg = Buffer.concat([Buffer.from([0x0a]), varint(data.length), data]); // RawTransaction.data = 1
  const r = pbDecode(await grpc('SendTransaction', msg)); const code = Number(BigInt.asIntN(32, r[1]?.[0] ?? 0n)), message = r[2]?.[0]?.toString() || '';
  if (code !== 0) throw new Error(`node rejected: ${code} ${message}`); return message; // zcashd returns the txid as the message
}
