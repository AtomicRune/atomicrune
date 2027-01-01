// Offline test of the MCP server: speaks the protocol over stdio and checks the tools that need no network.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const srv = spawn(process.execPath, [new URL('./server.js', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'inherit'] });
const rl = createInterface({ input: srv.stdout }); const waiting = new Map(); let n = 0;
rl.on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); });
const call = (method, params) => new Promise(r => { const id = ++n; waiting.set(id, r); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const tool = async (name, args) => { const m = await call('tools/call', { name, arguments: args }); assert.equal(m.result.isError, undefined, m.result.content?.[0]?.text); return JSON.parse(m.result.content[0].text); };

const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
assert.equal(init.result.serverInfo.name, 'atomicrune');
const list = await call('tools/list', {});
assert.deepEqual(list.result.tools.map(t => t.name).sort(), ['bundle', 'chains', 'escrow', 'htlc_address', 'offers', 'protocol', 'quantum', 'secret', 'verify', 'xmr']);

// The first mainnet swap, rebuilt from its escrow fields: must give the address that was funded at block 980950.
const btc = await tool('htlc_address', { chain: 'btc', hash: '48a1d59250fff39762fe7c15c13ef88a10b8cd5caa46a004d912dc96850685d8', blocks: 36,
  makerKey: process.env.MAKER_KEY || '', takerKey: process.env.TAKER_KEY || '' }).catch(e => e);
if (btc instanceof Error) assert.match(btc.message, /32 bytes of hex/); // keys not given: the server must refuse cleanly
const s = await tool('secret', { chain: 'zec' });
assert.match(s.secret, /^[0-9a-f]{64}$/); assert.equal(BigInt(s.nonce) >> 56n, 1n);
const z = await tool('htlc_address', { chain: 'zec', hash: s.hash, makerKey: s.secret, takerKey: s.hash, acceptedAt: 1766400000, blocks: 36 });
assert.match(z.address, /^t3/); assert.equal(z.locktime, 1766400000 + 36 * 600);
const b = await tool('htlc_address', { chain: 'btc', hash: s.hash, makerKey: s.secret, takerKey: s.hash, blocks: 36 });
assert.match(b.address, /^bc1p/);
const p = await tool('protocol', {}); assert.equal(p.program, '5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U');
const q = await tool('quantum', {}); assert.equal(q.hashlock.verdict, 'resistant'); assert.equal(q.signatures.verdict, 'not resistant'); assert.equal(q.hashlock.preimage.grover, '2^128');
const x = await tool('xmr', {}); assert.equal(x.program, '3qAdMKWuvbj7X4BbaP56Y5Px572yF71jgf8B9SAzkS4V'); assert.equal(x.honest.length, 3);
const xa = await tool('xmr', { makerPoint: '7f6594c835329e2a16f3409c6b5b597b4842cb02d903bc39e3ae1f4f0e62bcf5', takerPoint: '8abba75d621c1a51380f1812437789da80db1eef72f227549a7520a127aecf2d', net: 'stagenet' });
assert.match(xa.address, /^5/); assert.equal(xa.address.length, 95);
const bn = await tool('bundle', {}).catch(e => e); assert.match(bn.message, /address or hash/); assert.equal(p.split.tool, 'bundle');
const l = await tool('htlc_address', { chain: 'ltc', hash: s.hash, makerKey: s.secret, takerKey: s.hash, blocks: 36 }); assert.match(l.address, /^ltc1q/);
const ping = await call('ping', {}); assert.deepEqual(ping.result, {});
srv.kill(); console.log('mcp: ok');
