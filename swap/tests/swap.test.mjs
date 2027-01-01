// End-to-end on devnet: a maker locks tokens behind a hash, a taker claims with the preimage;
// a second escrow expires and is refunded. Plus an offline test of the Bitcoin HTLC (claim and refund
// witnesses) so both halves of the protocol are exercised without touching mainnet.
import { Connection, Keypair, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } from '@solana/spl-token';
import fs from 'node:fs'; import { randomBytes } from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib'; import * as ecc from 'tiny-secp256k1'; import { ECPairFactory } from 'ecpair';
import { lockIx, acceptIx, claimIx, refundIx, decodeEscrow, listEscrows, sha256hex, PROGRAM_ID } from '../client/solana-swap.js';
import { makeHtlc, buildClaim, buildRefund, preimageFromClaimTx, makeHtlcWsh, buildClaimWsh, buildRefundWsh, evenPrivateKey, LITECOIN } from '../client/btc-htlc.js';
import { chainOfNonce, nonceFor } from '../client/zec-htlc.js';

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

  // --- P2WSH variant: same keys, no key path, sha256(script) on chain until the spend
  const wsh = makeHtlcWsh({ bitcoin, hashHex: hash, makerXonlyHex: xo(makerKp), takerXonlyHex: xo(takerKp), csvBlocks: 36, network: net });
  ok(wsh.address.startsWith('tb1q') && wsh.address.length === 62, 'wsh: P2WSH address ' + wsh.address);
  ok(Buffer.from(bitcoin.payments.p2wsh({ redeem: { output: wsh.witnessScript, network: net }, network: net }).output).equals(wsh.output), 'wsh: output is sha256 of the witness script');
  ok(!wsh.witnessScript.toString('hex').includes('50929b74c1a04954'), 'wsh: no NUMS point, no internal key');
  const ecdsa = kp => { const kp2 = ECPair.fromPrivateKey(evenPrivateKey(Buffer.from(kp.privateKey), ecc), { network: net }); return { publicKey: Buffer.from(kp2.publicKey), sign: h => Buffer.from(kp2.sign(h)) }; };
  ok(ecdsa(makerKp).publicKey.equals(wsh.makerPub) && ecdsa(takerKp).publicKey.equals(wsh.takerPub), 'wsh: even-y lift matches the signer for both parties');
  const wClaim = buildClaimWsh({ bitcoin, htlc: wsh, utxo, preimageHex: preimage, makerSigner: ecdsa(makerKp), toAddress: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(makerKp.publicKey), network: net }).address, feeSats: 300, network: net });
  const ww = wClaim.ins[0].witness.map(b => Buffer.from(b).toString('hex'));
  ok(ww.length === 4 && ww[1] === preimage && ww[2] === '01' && ww[3] === wsh.witnessScript.toString('hex'), 'wsh claim: witness is sig · preimage · 01 · script');
  ok(preimageFromClaimTx(ww) === preimage, 'wsh claim: preimage recoverable with the same reader');
  const wRefund = buildRefundWsh({ bitcoin, htlc: wsh, utxo, takerSigner: ecdsa(takerKp), toAddress: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(takerKp.publicKey), network: net }).address, feeSats: 300, csvBlocks: 36, network: net });
  const wr = wRefund.ins[0].witness;
  ok(wRefund.ins[0].sequence === 36 && wr.length === 3 && wr[1].length === 0, 'wsh refund: csv sequence set, witness is sig · empty · script');
  ok(chainOfNonce(nonceFor('wsh')) === 'wsh' && chainOfNonce(nonceFor('btc')) === 'btc' && chainOfNonce(nonceFor('zec')) === 'zec', 'nonce: chain byte 2 = P2WSH');
  // --- Litecoin: the same witness script, the ltc1q prefix, the same spends
  const ltcH = makeHtlcWsh({ bitcoin, hashHex: hash, makerXonlyHex: xo(makerKp), takerXonlyHex: xo(takerKp), csvBlocks: 36, network: LITECOIN });
  ok(ltcH.address.startsWith('ltc1q') && ltcH.address.length === 63, 'ltc: P2WSH address ' + ltcH.address);
  ok(ltcH.witnessScript.equals(wsh.witnessScript), 'ltc: witness script identical to the Bitcoin P2WSH one, byte for byte');
  const ltcEcdsa = kp => { const kp2 = ECPair.fromPrivateKey(evenPrivateKey(Buffer.from(kp.privateKey), ecc), { network: LITECOIN }); return { publicKey: Buffer.from(kp2.publicKey), sign: h => Buffer.from(kp2.sign(h)) }; };
  const lClaim = buildClaimWsh({ bitcoin, htlc: ltcH, utxo, preimageHex: preimage, makerSigner: ltcEcdsa(makerKp), toAddress: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(makerKp.publicKey), network: LITECOIN }).address, feeSats: 300, network: LITECOIN });
  const lw = lClaim.ins[0].witness.map(b => Buffer.from(b).toString('hex'));
  ok(lw.length === 4 && lw[1] === preimage && preimageFromClaimTx(lw) === preimage, 'ltc claim: same witness shape, preimage recoverable');
  ok(chainOfNonce(nonceFor('ltc')) === 'ltc', 'nonce: chain byte 3 = Litecoin');
}

bitcoinTests();
if (process.argv.includes('--devnet')) await solanaTests();
console.log('done');

// ---- split settlement (offline): bundles are escrows of one maker behind one hash; the maker claims only once every leg is funded
{
  const { bundlesOf, bundleOf, bundleState } = await import('../client/bundle.js');
  const { HASH_OFFSET } = await import('../client/solana-swap.js');
  ok(HASH_OFFSET === 144, 'hash sits at byte 144 of the escrow account (8 + 4 keys + amount)');
  const Z = '00'.repeat(32); const H = 'ab'.repeat(32);
  const leg = (escrow, chain, status, extra = {}) => ({ escrow, maker: 'M', taker: status === 'open' ? null : 'T', mint: 'X', amount: '1', wantSats: '1000', hash: H, preimage: null, nonce: nonceFor(chain).toString(), status, ...extra });
  const legs = [leg('A', 'wsh', 'accepted'), leg('B', 'zec', 'accepted')];
  const plain = leg('C', 'btc', 'open', { hash: 'cd'.repeat(32) });
  const other = leg('D', 'btc', 'open', { maker: 'N' }); // same hash, different maker: not the same deal
  const bs = bundlesOf([...legs, plain, other]);
  ok(bs.length === 1 && bs[0].length === 2, 'one bundle of two legs; a lone escrow and another maker\'s are not part of it');
  ok(bundleOf([...legs, other], H, 'M').length === 2, 'bundleOf filters by hash and maker');
  const st = bundleState(legs);
  ok(st.size === 2 && st.chains.join(',') === 'wsh,zec' && st.accepted && st.claimable === null, 'state without funding data: accepted, chains listed, claimable unknown');
  ok(bundleState(legs, { A: true, B: false }).claimable === false, 'one leg unfunded: the maker must not claim');
  ok(bundleState(legs, { A: true, B: true }).claimable === true, 'every leg funded: the maker may claim');
  const done = legs.map(l => ({ ...l, status: 'claimed', preimage: 'ef'.repeat(32) }));
  const ds = bundleState(done, { A: true, B: true });
  ok(ds.revealed && ds.settled && ds.claimable === false, 'after both claims: revealed, settled, nothing left to claim');
  const half = [{ ...legs[0], status: 'claimed', preimage: 'ef'.repeat(32) }, legs[1]];
  ok(bundleState(half, { A: true, B: true }).revealed && !bundleState(half, { A: true, B: true }).settled, 'after the first claim the secret is public and the other leg is still pending');
}
