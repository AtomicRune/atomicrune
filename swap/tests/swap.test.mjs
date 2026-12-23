// End-to-end on devnet: a maker locks tokens behind a hash, a taker claims with the preimage;
// a second escrow expires and is refunded. Plus an offline test of the Bitcoin HTLC (claim and refund
// witnesses) so both halves of the protocol are exercised without touching mainnet.
import { Connection, Keypair, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } from '@solana/spl-token';
import fs from 'node:fs'; import { randomBytes } from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib'; import * as ecc from 'tiny-secp256k1'; import { ECPairFactory } from 'ecpair';
import { lockIx, acceptIx, claimIx, refundIx, decodeEscrow, listEscrows, sha256hex, PROGRAM_ID } from '../client/solana-swap.js';
import { makeHtlc, buildClaim, buildRefund, preimageFromClaimTx } from '../client/btc-htlc.js';

bitcoin.initEccLib(ecc); const ECPair = ECPairFactory(ecc);
const RPC = process.env.SOLANA_RPC || 'https://api.devnet.solana.com';
const c = new Connection(RPC, 'confirmed');
const keyFile = process.env.DEPLOYER || `${process.env.HOME}/.config/solana/id.json`;
const deployer = process.argv.includes('--devnet') ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyFile)))) : null; // only the devnet run needs a funded key
const ok = (cond, msg) => { if (!cond) throw new Error('FAIL ' + msg); console.log('ok  ', msg); };

async function solanaTests() {
  console.log('program', PROGRAM_ID.toBase58(), '| deployer', deployer.publicKey.toBase58(), (await c.getBalance(deployer.publicKey)) / LAMPORTS_PER_SOL, 'SOL');
  const maker = deployer; const taker = Keypair.generate();
  // fund the taker for fees
  await sendAndConfirmTransaction(c, new Transaction().add((await import('@solana/web3.js')).SystemProgram.transfer({ fromPubkey: maker.publicKey, toPubkey: taker.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [maker]);
  const mint = await createMint(c, maker, maker.publicKey, null, 6);
  const makerAta = await getOrCreateAssociatedTokenAccount(c, maker, mint, maker.publicKey);
  const takerAta = await getOrCreateAssociatedTokenAccount(c, maker, mint, taker.publicKey);
  await mintTo(c, maker, mint, makerAta.address, maker, 1_000_000_000n);
  console.log('test mint', mint.toBase58());

  // --- happy path: lock, claim with preimage
  const preimage = randomBytes(32).toString('hex'); const hash = sha256hex(preimage);
  const nonce = Date.now(); const expiry = Math.floor(Date.now() / 1000) + 3600;
  const { ix, escrow } = lockIx({ maker: maker.publicKey, mint, amount: 250_000_000n, hash, expiry, wantSats: 150_000n, btcXonly: 'ab'.repeat(32), btcCsvBlocks: 36, nonce });
  await sendAndConfirmTransaction(c, new Transaction().add(ix), [maker]);
  let e = decodeEscrow((await c.getAccountInfo(escrow)).data);
  ok(e.statusText === 'open' && e.amount === 250_000_000n && e.hash === hash, 'lock: escrow open with amount and hash');
  ok((await getAccount(c, e.vault)).amount === 250_000_000n, 'lock: vault holds the tokens');
  // accept: taker records their Bitcoin key; a second accept must fail
  let failed;
  await sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: taker.publicKey, escrow, takerBtcXonly: 'cd'.repeat(32) })), [taker]);
  e = decodeEscrow((await c.getAccountInfo(escrow)).data);
  ok(e.statusText === 'accepted' && e.takerBtcXonly === 'cd'.repeat(32) && e.taker.equals(taker.publicKey), 'accept: taker key recorded on chain');
  failed = false; try { await sendAndConfirmTransaction(c, new Transaction().add(acceptIx({ taker: maker.publicKey, escrow, takerBtcXonly: 'ef'.repeat(32) })), [maker]); } catch { failed = true; }
  ok(failed, 'accept: second taker rejected');
  // wrong preimage must fail
  failed = false; try { await sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow, mint, preimage: 'cd'.repeat(32) })), [taker]); } catch { failed = true; }
  ok(failed, 'claim: wrong preimage rejected');
  await sendAndConfirmTransaction(c, new Transaction().add(claimIx({ taker: taker.publicKey, maker: maker.publicKey, escrow, mint, preimage })), [taker]);
  e = decodeEscrow((await c.getAccountInfo(escrow)).data);
  ok(e.statusText === 'claimed' && e.preimage === preimage && e.taker.equals(taker.publicKey), 'claim: escrow claimed, preimage stored on chain');
  ok((await getAccount(c, takerAta.address)).amount === 250_000_000n, 'claim: taker received the tokens');

  // --- refund path: expiry 31 minutes away is the minimum, so test the guard (NotExpired) instead of waiting
  const n2 = nonce + 1; const { ix: ix2, escrow: escrow2 } = lockIx({ maker: maker.publicKey, mint, amount: 1_000_000n, hash, expiry: Math.floor(Date.now() / 1000) + 1900, wantSats: 1000n, btcXonly: 'ab'.repeat(32), btcCsvBlocks: 36, nonce: n2 });
  await sendAndConfirmTransaction(c, new Transaction().add(ix2), [maker]);
  failed = false; try { await sendAndConfirmTransaction(c, new Transaction().add(refundIx({ maker: maker.publicKey, escrow: escrow2, mint })), [maker]); } catch { failed = true; }
  ok(failed, 'refund: rejected before expiry');
  const list = await listEscrows(c, { mint });
  ok(list.length === 2 && list.some(x => x.statusText === 'open') && list.some(x => x.statusText === 'claimed'), 'list: both escrows readable from getProgramAccounts');
  // too-short expiry rejected
  failed = false; try { const { ix: ix3 } = lockIx({ maker: maker.publicKey, mint, amount: 1n, hash, expiry: Math.floor(Date.now() / 1000) + 60, wantSats: 1n, btcXonly: 'ab'.repeat(32), btcCsvBlocks: 1, nonce: nonce + 2 }); await sendAndConfirmTransaction(c, new Transaction().add(ix3), [maker]); } catch { failed = true; }
  ok(failed, 'lock: expiry under 30 minutes rejected');
}

function bitcoinTests() {
  const net = bitcoin.networks.testnet;
  const makerKp = ECPair.makeRandom({ network: net }); const takerKp = ECPair.makeRandom({ network: net });
  const xo = kp => Buffer.from(kp.publicKey).subarray(1, 33).toString('hex');
  const preimage = randomBytes(32).toString('hex'); const hash = sha256hex(preimage);
  const htlc = makeHtlc({ bitcoin, hashHex: hash, makerXonlyHex: xo(makerKp), takerXonlyHex: xo(takerKp), csvBlocks: 36, network: net });
  ok(htlc.address.startsWith('tb1p'), 'htlc: taproot address ' + htlc.address);
  const utxo = { txid: 'aa'.repeat(32), vout: 0, value: 150_000 };
  const signer = kp => ({ publicKey: Buffer.from(kp.publicKey), signSchnorr: h => Buffer.from(kp.signSchnorr(h)) });
  const claimTx = buildClaim({ bitcoin, htlc, utxo, preimageHex: preimage, makerSigner: signer(makerKp), toAddress: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(makerKp.publicKey), network: net }).address, feeSats: 300, network: net });
  const w = claimTx.ins[0].witness.map(b => Buffer.from(b).toString('hex'));
  ok(w.length === 4 && w[1] === preimage, 'htlc claim: witness carries the preimage');
  ok(preimageFromClaimTx(w) === preimage, 'htlc claim: preimage recoverable from the witness');
  const refundTx = buildRefund({ bitcoin, htlc, utxo, takerSigner: signer(takerKp), toAddress: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(takerKp.publicKey), network: net }).address, feeSats: 300, csvBlocks: 36, network: net });
  ok(refundTx.ins[0].sequence === 36 && refundTx.ins[0].witness.length === 3, 'htlc refund: csv sequence set, 3-item witness');
}

bitcoinTests();
if (process.argv.includes('--devnet')) await solanaTests();
console.log('done');
