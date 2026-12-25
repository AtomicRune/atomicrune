// Monero node access, read-only, over plain JSON-RPC to a public node. Monero has no address explorer
// (balances are private by design), so this module only answers what a node answers to anyone:
// height, network, fee estimate, and a transaction by id if the caller already has it.
export const NODES = {
  mainnet: process.env.XMR_NODE || 'https://xmr-node.cakewallet.com:18081',
  stagenet: process.env.XMR_STAGENET_NODE || 'http://node.monerodevs.org:38089',
};
const rpc = (base, method, params = {}) => fetch(base + '/json_rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }) }).then(r => r.ok ? r.json() : null).then(j => j?.result || null).catch(() => null);
export async function info(net = 'mainnet') {
  const r = await rpc(NODES[net] || net, 'get_info'); if (!r) return null;
  return { net: r.nettype || net, height: r.height, topHash: r.top_block_hash, synced: r.synchronized, node: NODES[net] || net };
}
export async function feeEstimate(net = 'mainnet') {
  const r = await rpc(NODES[net] || net, 'get_fee_estimate'); return r ? { feePerByte: r.fee, fees: r.fees } : null;
}
export async function tx(txid, net = 'mainnet') {
  const base = NODES[net] || net;
  const j = await fetch(base + '/get_transactions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txs_hashes: [txid], decode_as_json: true }) }).then(r => r.ok ? r.json() : null).catch(() => null);
  const t = j?.txs?.[0]; if (!t) return null;
  return { txid, height: t.block_height, inPool: t.in_pool, confirmations: t.block_height ? (j.txs[0].confirmations ?? null) : 0, timestamp: t.block_timestamp || null };
}
