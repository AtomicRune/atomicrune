// The Monero leg from the terminal, end to end. Keys live in scripts/.xmr-test.json (gitignored).
//   node scripts/xmr.mjs keys                      the two halves and the stagenet swap address
//   node scripts/xmr.mjs lock [rpc]                maker locks test tokens on the XMR program (creates a mint)
//   node scripts/xmr.mjs accept                    taker records K_t
//   node scripts/xmr.mjs claim                     taker reveals k_t and takes the tokens
//   node scripts/xmr.mjs refund                    maker reveals k_m after expiry
//   node scripts/xmr.mjs watch                     view-only wallet: did the XMR land? (monero-ts, needs `npm i monero-ts` somewhere, see WALLET_LIB)
//   node scripts/xmr.mjs sweep <to>                full wallet from k_m + k_t, sends everything to <to>
import fs from 'node:fs';
import { Connection, Keypair, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL, SystemProgram, PublicKey } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } from '@solana/spl-token';
import { lockIx, acceptIx, claimIx, refundIx, decodeEscrow, XMR_PROGRAM_ID } from '../client/solana-xmr.js';
import * as xmr from '../client/xmr.js';
import * as net from '../client/xmr-net.js';

const F = new URL('./.xmr-test.json', import.meta.url).pathname;
const S = fs.existsSync(F) ? JSON.parse(fs.readFileSync(F)) : null;
const save = () => fs.writeFileSync(F, JSON.stringify(S, null, 2));
const [cmd, arg] = process.argv.slice(2);
const RPC = process.env.SOLANA_RPC || arg || 'https://api.devnet.solana.com';
const WALLET_LIB = process.env.MONERO_TS || new URL('../node_modules/monero-ts/dist/index.js', import.meta.url).pathname;
const log = (...a) => console.log(...a);

if (!S) { const maker = xmr.newHalf(), taker = xmr.newHalf(); const sw = xmr.swapAddress(maker.point, taker.point, 'stagenet');
  fs.writeFileSync(F, JSON.stringify({ net: 'stagenet', maker, taker, address: sw.address, viewSecret: sw.viewSecret, spendPoint: sw.spendPoint, createdAt: new Date().toISOString() }, null, 2)); log('new halves written to', F); process.exit(0); }

const conn = () => new Connection(RPC, 'confirmed');
// DEPLOYER names the maker keypair file; default: the Solana CLI keypair.
const deployer = () => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.DEPLOYER || `${process.env.HOME}/.config/solana/id.json`))));
const takerKp = () => { if (!S.takerKeypair) { S.takerKeypair = [...Keypair.generate().secretKey]; save(); } return Keypair.fromSecretKey(Uint8Array.from(S.takerKeypair)); };

if (cmd === 'keys') { log({ address: S.address, makerPoint: S.maker.point, takerPoint: S.taker.point, viewSecret: S.viewSecret, net: S.net, escrow: S.escrow || null, receipts: S.receipts || {} }); }
else if (cmd === 'lock') {
  const c = conn(), maker = deployer(); log('maker', maker.publicKey.toBase58(), (await c.getBalance(maker.publicKey)) / LAMPORTS_PER_SOL, 'SOL on', RPC);
  const mint = S.mint ? new PublicKey(S.mint) : await createMint(c, maker, maker.publicKey, null, 6); S.mint = mint.toBase58();
  const ata = await getOrCreateAssociatedTokenAccount(c, maker, mint, maker.publicKey); if ((await getAccount(c, ata.address)).amount < 1_000_000n) await mintTo(c, maker, mint, ata.address, maker, 1_000_000_000n);
  const nonce = Date.now(); const expiry = Math.floor(Date.now() / 1000) + 2 * 3600;
  const { ix, escrow } = lockIx({ maker: maker.publicKey, mint, amount: 100_000_000n, makerPoint: S.maker.point, expiry, wantPiconero: 100_000_000_000n, xmrNet: 1, nonce });
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(ix), [maker]);
  S.escrow = escrow.toBase58(); S.rpc = RPC; S.receipts = { ...(S.receipts || {}), lock: { sig, at: new Date().toISOString(), expiry } }; save();
  log('locked', escrow.toBase58(), 'sig', sig, 'expiry', new Date(expiry * 1000).toISOString());
} else if (cmd === 'accept') {
  const c = conn(), maker = deployer(), taker = takerKp(); const escrow = new PublicKey(S.escrow);
  if ((await c.getBalance(taker.publicKey)) < 0.02 * LAMPORTS_PER_SOL) await sendAndConfirmTransaction(c, new Transaction().add(SystemProgram.transfer({ fromPubkey: maker.publicKey, toPubkey: taker.publicKey, lamports: 0.03 * LAMPORTS_PER_SOL })), [maker]);
  await getOrCreateAssociatedTokenAccount(c, maker, new PublicKey(S.mint), taker.publicKey);
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: taker.publicKey, escrow, takerPoint: S.taker.point })), [taker]);
  const e = decodeEscrow((await c.getAccountInfo(escrow)).data); const sw = xmr.swapAddress(e.makerPoint, e.takerPoint, e.xmrNet);
  S.receipts.accept = { sig, at: new Date().toISOString(), taker: taker.publicKey.toBase58() }; save();
  log('accepted', sig, '\nswap address from chain data', sw.address, sw.address === S.address ? '(matches the local one)' : '(DIFFERS)');
} else if (cmd === 'claim') {
  const c = conn(), maker = deployer(), taker = takerKp(); const escrow = new PublicKey(S.escrow);
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow, mint: new PublicKey(S.mint), takerScalar: S.taker.scalar })), [taker]);
  const e = decodeEscrow((await c.getAccountInfo(escrow)).data);
  S.receipts.claim = { sig, at: new Date().toISOString(), takerScalarOnChain: e.takerScalar }; save();
  log('claimed', sig, '\nk_t on chain:', e.takerScalar, '\nmaker now holds k_m + k_t =', xmr.addScalars(S.maker.scalar, e.takerScalar));
} else if (cmd === 'refund') {
  const c = conn(), maker = deployer(); const escrow = new PublicKey(S.escrow);
  const sig = await sendAndConfirmTransaction(c, new Transaction().add(refundIx({ maker: maker.publicKey, escrow, mint: new PublicKey(S.mint), makerScalar: S.maker.scalar })), [maker]);
  S.receipts.refund = { sig, at: new Date().toISOString() }; save(); log('refunded', sig);
} else if (cmd === 'watch' || cmd === 'sweep') {
  const { default: moneroTs } = await import(WALLET_LIB);
  const full = cmd === 'sweep';
  // the maker sweeps with its own half plus the half the claim put on chain (not the local copy), as a real maker would
  const spend = full ? xmr.addScalars(S.maker.scalar, S.receipts?.claim?.takerScalarOnChain || S.taker.scalar) : undefined;
  const w = await moneroTs.createWalletFull({ networkType: moneroTs.MoneroNetworkType.STAGENET, primaryAddress: S.address, privateViewKey: S.viewSecret, privateSpendKey: spend, server: { uri: net.NODES.stagenet }, restoreHeight: S.restoreHeight || 2280000, proxyToWorker: false });
  log((full ? 'full' : 'view-only') + ' wallet restored from keys, address matches:', (await w.getPrimaryAddress()) === S.address);
  await w.sync(); const h = await w.getHeight(); const bal = await w.getBalance(), unl = await w.getUnlockedBalance();
  log('synced to', h, '| balance', Number(bal) / 1e12, 'XMR | unlocked', Number(unl) / 1e12);
  const txs = await w.getTxs(); for (const t of txs) log(' tx', t.getHash(), 'height', t.getHeight(), 'in', t.getIncomingAmount() != null ? Number(t.getIncomingAmount()) / 1e12 : 0, 'out', t.getOutgoingAmount() != null ? Number(t.getOutgoingAmount()) / 1e12 : 0, t.getIsConfirmed?.() ?? t.isConfirmed?.() ? 'confirmed' : 'pending');
  S.receipts = S.receipts || {}; S.receipts.monero = { height: h, balance: Number(bal) / 1e12, txs: txs.map(t => ({ hash: t.getHash(), height: t.getHeight(), in: Number(t.getIncomingAmount() || 0) / 1e12, out: Number(t.getOutgoingAmount() || 0) / 1e12 })) }; save();
  if (full) { if (!arg) throw new Error('sweep needs a destination address'); if (unl === 0n) { log('nothing unlocked yet'); } else {
    const txsOut = await w.sweepUnlocked({ address: arg, relay: true }); for (const t of txsOut) { log('swept', t.getHash(), 'fee', Number(t.getFee()) / 1e12, 'XMR → ', arg); S.receipts.sweep = { hash: t.getHash(), to: arg, fee: Number(t.getFee()) / 1e12, at: new Date().toISOString(), txKey: await w.getTxKey(t.getHash()).catch(() => null) }; } save(); } }
  await w.close();
} else log('usage: keys | lock [rpc] | accept | claim | refund | watch | sweep <to>');
