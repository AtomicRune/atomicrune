// End-to-end for the Monero leg (program atomicrune_xmr). Runs against a local test validator by
// default (solana-test-validator --bpf-program <id> target/deploy/atomicrune_xmr.so) or devnet with
// --devnet and a funded DEPLOYER keypair. Monero itself is not touched: the test checks that the
// Solana program only releases tokens against the right scalar, that the revealed scalar plus the
// other half gives the spend key of the swap address, and that the refund path forces k_m into the open.
import { Connection, Keypair, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL, SystemProgram } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } from '@solana/spl-token';
import fs from 'node:fs';
import { lockIx, acceptIx, claimIx, refundIx, decodeEscrow, listEscrows, XMR_PROGRAM_ID } from '../client/solana-xmr.js';
import * as xmr from '../client/xmr.js';

const devnet = process.argv.includes('--devnet');
const RPC = process.env.SOLANA_RPC || (devnet ? 'https://api.devnet.solana.com' : 'http://127.0.0.1:8899');
const c = new Connection(RPC, 'confirmed');
const ok = (cond, msg) => { if (!cond) throw new Error('FAIL ' + msg); console.log('ok  ', msg); };
const fails = async (p, msg, needle) => { try { await p; } catch (e) { const s = String(e.message || e) + JSON.stringify(e.logs || ''); if (!needle || s.includes(needle)) { console.log('ok  ', msg); return; } throw new Error('FAIL ' + msg + ' (wrong error): ' + s.slice(0, 300)); } throw new Error('FAIL ' + msg + ' (did not fail)'); };

let maker;
if (devnet) maker = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.DEPLOYER || `${process.env.HOME}/.config/solana/id.json`))));
else { maker = Keypair.generate(); const sig = await c.requestAirdrop(maker.publicKey, 10 * LAMPORTS_PER_SOL); await c.confirmTransaction(sig, 'confirmed'); }
console.log('program', XMR_PROGRAM_ID.toBase58(), '| rpc', RPC, '| maker', maker.publicKey.toBase58(), (await c.getBalance(maker.publicKey)) / LAMPORTS_PER_SOL, 'SOL');
const taker = Keypair.generate(); const stranger = Keypair.generate();
await sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.transfer({ fromPubkey: maker.publicKey, toPubkey: taker.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL }), SystemProgram.transfer({ fromPubkey: maker.publicKey, toPubkey: stranger.publicKey, lamports: 0.02 * LAMPORTS_PER_SOL })), [maker]);
const mint = await createMint(c, maker, maker.publicKey, null, 6);
const makerAta = await getOrCreateAssociatedTokenAccount(c, maker, mint, maker.publicKey);
await getOrCreateAssociatedTokenAccount(c, maker, mint, taker.publicKey);
await getOrCreateAssociatedTokenAccount(c, maker, mint, stranger.publicKey);
await mintTo(c, maker, mint, makerAta.address, maker, 1_000_000_000n);
console.log('test mint', mint.toBase58());

// --- happy path: lock with K_m, accept with K_t, claim reveals k_t, maker rebuilds the spend key
const M = xmr.newHalf(), T = xmr.newHalf();
const nonce = Date.now(); const expiry = Math.floor(Date.now() / 1000) + 3600;
const { ix, escrow } = lockIx({ maker: maker.publicKey, mint, amount: 250_000_000n, makerPoint: M.point, expiry, wantPiconero: 1_500_000_000_000n, xmrNet: 1, nonce });
await sendAndConfirmTransaction(c, new Transaction().add(ix), [maker]);
let e = decodeEscrow((await c.getAccountInfo(escrow)).data);
ok(e.statusText === 'open' && e.amount === 250_000_000n && e.makerPoint === M.point && e.net === 'stagenet', 'lock: escrow open with amount, maker point and net');
ok((await getAccount(c, e.vault)).amount === 250_000_000n, 'lock: vault holds the tokens');
await fails(sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow, mint, takerScalar: T.scalar })), [taker]), 'claim before accept is rejected', 'NotAccepted');
// a point that is not on the curve is rejected
await fails(sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: taker.publicKey, escrow, takerPoint: 'c2cb3cf3840aa9893e00ec77093d3d44dba7da840b51c48462072d58d8efd183' })), [taker]), 'accept with a point that is not on the curve is rejected', 'BadPoint');
await fails(sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: taker.publicKey, escrow, takerPoint: 'ff'.repeat(32) })), [taker]), 'accept with a non-canonical point encoding is rejected', 'BadPoint');
await sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: taker.publicKey, escrow, takerPoint: T.point })), [taker]);
e = decodeEscrow((await c.getAccountInfo(escrow)).data);
ok(e.statusText === 'accepted' && e.takerPoint === T.point && e.taker.equals(taker.publicKey), 'accept: taker point recorded');
const addr = xmr.swapAddress(e.makerPoint, e.takerPoint, e.xmrNet);
console.log('     swap address (stagenet)', addr.address);
ok(addr.spendPoint === xmr.addPoints(M.point, T.point), 'address: spend point = K_m + K_t');
await fails(sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: stranger.publicKey, escrow, takerPoint: xmr.newHalf().point })), [stranger]), 'second accept is rejected', 'NotOpen');
await fails(sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow, mint, takerScalar: xmr.randomScalar() })), [taker]), 'claim with a wrong scalar is rejected', 'WrongScalar');
await fails(sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow, mint, takerScalar: 'ff'.repeat(32) })), [taker]), 'claim with a non-canonical scalar is rejected', 'WrongScalar');
await fails(sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: stranger.publicKey, maker: maker.publicKey, escrow, mint, takerScalar: T.scalar })), [stranger]), 'claim by someone else, even with k_t, is rejected', 'NotTaker');
await fails(sendAndConfirmTransaction(c, new Transaction().add(refundIx({ maker: maker.publicKey, escrow, mint, makerScalar: M.scalar })), [maker]), 'refund before expiry is rejected', 'NotExpired');
await sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow, mint, takerScalar: T.scalar })), [taker]);
e = decodeEscrow((await c.getAccountInfo(escrow)).data);
ok(e.statusText === 'claimed' && e.takerScalar === T.scalar, 'claim: tokens released, k_t on chain');
ok((await getAccount(c, (await getOrCreateAssociatedTokenAccount(c, maker, mint, taker.publicKey)).address)).amount === 250_000_000n, 'claim: taker holds the tokens');
ok((await c.getAccountInfo(e.vault)) === null, 'claim: vault closed');
// the maker reads k_t from the escrow and now owns the swap address
const full = xmr.fullSpendKey(M.scalar, e.takerScalar, e.makerPoint, e.takerPoint);
ok(xmr.scalarToPoint(full.spendSecret) === addr.spendPoint && full.viewSecret === addr.viewSecret, 'maker: k_m + k_t is the spend key of the swap address');

// --- refund path, only with --short-lock (program built with --features short-lock, MIN_LOCK_SECS = 10):
// lock, accept, let it expire; a refund with a wrong k_m fails, the right one releases the tokens and
// puts k_m on chain, and the taker rebuilds the spend key of the swap address from it.
if (process.argv.includes('--short-lock')) {
  const M2 = xmr.newHalf(), T2 = xmr.newHalf(); const nonce2 = nonce + 1; const expiry2 = Math.floor(Date.now() / 1000) + 12;
  const l2 = lockIx({ maker: maker.publicKey, mint, amount: 100_000_000n, makerPoint: M2.point, expiry: expiry2, wantPiconero: 1n, xmrNet: 1, nonce: nonce2 });
  await sendAndConfirmTransaction(c, new Transaction().add(l2.ix), [maker]);
  await sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: taker.publicKey, escrow: l2.escrow, takerPoint: T2.point })), [taker]);
  console.log('     waiting for expiry (short-lock build)…'); await new Promise(r => setTimeout(r, 16000));
  await fails(sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow: l2.escrow, mint, takerScalar: T2.scalar })), [taker]), 'claim after expiry is rejected', 'Expired');
  await fails(sendAndConfirmTransaction(c, new Transaction().add(refundIx({ maker: maker.publicKey, escrow: l2.escrow, mint, makerScalar: xmr.randomScalar() })), [maker]), 'refund with a wrong k_m is rejected', 'WrongScalar');
  await sendAndConfirmTransaction(c, new Transaction().add(refundIx({ maker: maker.publicKey, escrow: l2.escrow, mint, makerScalar: M2.scalar })), [maker]);
  const e2 = decodeEscrow((await c.getAccountInfo(l2.escrow)).data);
  ok(e2.statusText === 'refunded' && e2.makerScalar === M2.scalar, 'refund: tokens back, k_m on chain');
  const back = xmr.fullSpendKey(T2.scalar, e2.makerScalar, e2.makerPoint, e2.takerPoint);
  ok(xmr.scalarToPoint(back.spendSecret) === xmr.swapAddress(e2.makerPoint, e2.takerPoint, e2.xmrNet).spendPoint, 'taker: k_m + k_t is the spend key, XMR can be swept back');
}
// --- a refund without the right k_m is rejected even after expiry: covered by WrongScalar on claim; the
// same `opens` check guards refund (see lib.rs). Listing:
const list = await listEscrows(c, { mint });
ok(list.some(x => x.address.equals(escrow)), 'listEscrows: finds the escrow by mint');
console.log('\nxmr leg: all good');
