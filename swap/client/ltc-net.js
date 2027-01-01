// Network access for the Litecoin leg, shaped like mempool.space so the Bitcoin readers work unchanged:
//  - litecoinspace.org first (a mempool instance for Litecoin: same endpoints, same JSON)
//  - BlockCypher when it is down (free tier, no key), with its answers mapped to the mempool shape
const UA = { 'user-agent': 'atomicrune/1.0 (+https://www.atomicrune.com)' };
export const SPACE = process.env.LTC_SPACE || 'https://litecoinspace.org';
export const CYPHER = 'https://api.blockcypher.com/v1/ltc/main';
export const EXPLORER = { address: a => `${SPACE}/address/${a}`, tx: t => `${SPACE}/tx/${t}` };
const space = async p => { const r = await fetch(SPACE + '/api' + p, { headers: UA, signal: AbortSignal.timeout(12000) }); if (!r.ok) throw new Error(`litecoinspace ${r.status}`); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const cypher = async (p, opt) => { const r = await fetch(CYPHER + p, { headers: UA, signal: AbortSignal.timeout(15000), ...opt }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `blockcypher ${r.status}`); return j; };
// BlockCypher tx → mempool tx
const mapTx = t => ({
  txid: t.hash, fee: t.fees, status: { confirmed: t.block_height > 0, block_height: t.block_height > 0 ? t.block_height : undefined, block_time: t.confirmed ? Math.floor(new Date(t.confirmed) / 1000) : undefined },
  vin: (t.inputs || []).map(i => ({ prevout: { scriptpubkey_address: i.addresses?.[0], value: i.output_value }, witness: i.witness || [] })),
  vout: (t.outputs || []).map(o => ({ scriptpubkey_address: o.addresses?.[0], value: o.value })),
});
export async function addressTxs(address) {
  try { return await space(`/address/${address}/txs`); }
  catch { const j = await cypher(`/addrs/${address}/full?limit=50&txlimit=50`); return (j.txs || []).map(mapTx); }
}
export async function tx(txid) { try { return await space(`/tx/${txid}`); } catch { return mapTx(await cypher(`/txs/${txid}?limit=50`)); } }
export async function txStatus(txid) { try { return await space(`/tx/${txid}/status`); } catch { const t = await cypher(`/txs/${txid}`); return { confirmed: t.block_height > 0, block_height: t.block_height > 0 ? t.block_height : undefined }; } }
export async function utxos(address) {
  try { return (await space(`/address/${address}/utxo`)).map(u => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: !!u.status?.confirmed })); }
  catch {
    const j = await cypher(`/addrs/${address}?unspentOnly=true`);
    const out = (j.txrefs || []).map(u => ({ txid: u.tx_hash, vout: u.tx_output_n, value: u.value, confirmed: u.confirmations > 0 }));
    // BlockCypher's address index lags its transaction index by minutes: ask the transaction itself before calling a utxo unconfirmed
    for (const u of j.unconfirmed_txrefs || []) { let c = false; try { c = (await cypher(`/txs/${u.tx_hash}`)).block_height > 0; } catch {} out.push({ txid: u.tx_hash, vout: u.tx_output_n, value: u.value, confirmed: c }); }
    return out;
  }
}
export async function tipHeight() { try { return await space('/blocks/tip/height'); } catch { return (await cypher('')).height; } }
// sat/vB hint (litoshis per vbyte). Litecoin blocks are rarely full: 1 lit/vB is usually next block.
export async function feeRate() { try { const f = await space('/v1/fees/recommended'); return Math.max(1, f.fastestFee || 1); } catch { try { const c = await cypher(''); return Math.max(1, Math.ceil((c.medium_fee_per_kb || 1000) / 1000)); } catch { return 2; } } }
export async function broadcast(hex) {
  try { return await space('/tx', { method: 'POST', body: hex }); }
  catch { const j = await cypher('/txs/push', { method: 'POST', headers: { ...UA, 'content-type': 'application/json' }, body: JSON.stringify({ tx: hex }) }); return j.tx?.hash; }
}
