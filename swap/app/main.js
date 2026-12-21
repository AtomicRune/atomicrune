// AtomicRune Swap web app. Bundled with esbuild into /app/swap.js and mounted by /swap on the site.
// Wallets: Phantom (Solana) through window.solana, Unisat or Xverse (Bitcoin) through window.unisat / sats-connect.
// Everything happens client-side: offers are escrow accounts on the program, Bitcoin is read from mempool.space.
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, getMint } from '@solana/spl-token';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { lockIx, acceptIx, claimIx, refundIx, listEscrows, decodeEscrow, PROGRAM_ID, sha256hex } from '../client/solana-swap.js';
import { makeHtlc, preimageFromClaimTx } from '../client/btc-htlc.js';

bitcoin.initEccLib(ecc);
const CFG = window.ATOMICRUNE_SWAP || {};
const NET = CFG.network === 'mainnet' ? bitcoin.networks.bitcoin : bitcoin.networks.testnet;
const MEMPOOL = CFG.mempool || (CFG.network === 'mainnet' ? 'https://mempool.space/api' : 'https://mempool.space/testnet4/api');
const RPC = CFG.rpc || 'https://api.devnet.solana.com';
const conn = new Connection(RPC, 'confirmed');
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const state = { sol: null, btc: null, btcXonly: null, offers: [], secrets: JSON.parse(localStorage.getItem('ar_secrets') || '{}') };
const saveSecrets = () => localStorage.setItem('ar_secrets', JSON.stringify(state.secrets));
const toast = (m, bad) => { const t = $('toast'); t.textContent = m; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false; clearTimeout(t._t); t._t = setTimeout(() => t.hidden = true, 6000); };

// ---------- wallets ----------
async function connectSolana() {
  const p = window.solana || window.phantom?.solana; if (!p) return toast('Install Phantom to use the Solana side', true);
  const r = await p.connect(); state.sol = new PublicKey(r.publicKey.toString()); $('solBtn').textContent = short(state.sol.toBase58()); render();
}
async function connectBitcoin() {
  if (window.unisat) {
    const accs = await window.unisat.requestAccounts(); const pub = await window.unisat.getPublicKey();
    state.btc = accs[0]; state.btcXonly = pub.length === 66 ? pub.slice(2) : pub; $('btcBtn').textContent = short(state.btc); return render();
  }
  if (window.XverseProviders || window.BitcoinProvider) { toast('Xverse: use the Unisat provider for now (window.unisat)', true); return; }
  toast('Install Unisat (or Xverse) to use the Bitcoin side', true);
}
async function sendSolTx(ixs) {
  const p = window.solana || window.phantom?.solana;
  const tx = new Transaction().add(...ixs); tx.feePayer = state.sol; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  const signed = await p.signTransaction(tx); const sig = await conn.sendRawTransaction(signed.serialize()); await conn.confirmTransaction(sig, 'confirmed'); return sig;
}

// ---------- offers ----------
async function refresh() {
  try { state.offers = (await listOffers()).sort((a, b) => Number(b.createdAt - a.createdAt)); } catch (e) { toast('RPC: ' + e.message, true); }
  for (const o of state.offers) o.htlc = htlcFor(o);
  await Promise.all(state.offers.filter(o => o.statusText === 'accepted').slice(0, 20).map(async o => { o.btc = await htlcStatus(o.htlc.address).catch(() => null); }));
  render();
}
// Public RPCs do not serve getProgramAccounts to browsers, so discovery comes from the indexed feed (refreshed
// every 15 min from chain) plus the escrows this browser created; every state is then read live, account by account.
async function listOffers() {
  try { return await listEscrows(conn); } catch {}
  const feed = await fetch('/feed/swaps.json', { cache: 'no-store' }).then(r => r.json()).catch(() => ({ offers: [] }));
  const addrs = [...new Set([...(feed.offers || []).map(o => o.escrow), ...Object.keys(state.secrets)])].map(a => new PublicKey(a));
  const out = [];
  for (let i = 0; i < addrs.length; i += 100) {
    const infos = await conn.getMultipleAccountsInfo(addrs.slice(i, i + 100));
    infos.forEach((a, j) => { if (a && a.owner.equals(PROGRAM_ID)) out.push({ address: addrs[i + j], ...decodeEscrow(a.data) }); });
  }
  return out;
}
function htlcFor(o) {
  // the HTLC is fully determined once a taker has accepted (their key is on chain); before that there is no address
  if (!o.takerBtcXonly || /^0+$/.test(o.takerBtcXonly)) return { address: null };
  try { return makeHtlc({ bitcoin, hashHex: o.hash, makerXonlyHex: o.btcXonly, takerXonlyHex: o.takerBtcXonly, csvBlocks: o.btcCsvBlocks, network: NET }); } catch { return { address: null }; }
}
async function htlcStatus(address) {
  if (!address) return null;
  const a = await fetch(`${MEMPOOL}/address/${address}`).then(r => r.json());
  const funded = a.chain_stats.funded_txo_sum + a.mempool_stats.funded_txo_sum, spent = a.chain_stats.spent_txo_sum + a.mempool_stats.spent_txo_sum;
  return { funded, spent, confirmedFunded: a.chain_stats.funded_txo_sum, txCount: a.chain_stats.tx_count + a.mempool_stats.tx_count };
}

// maker: lock tokens behind a fresh secret
async function createOffer() {
  if (!state.sol) return toast('Connect Phantom first', true);
  if (!state.btcXonly) return toast('Connect your Bitcoin wallet: the BTC must be locked to your key', true);
  const mint = new PublicKey($('fMint').value.trim()); const info = await getMint(conn, mint);
  const amount = BigInt(Math.round(Number($('fAmount').value) * 10 ** info.decimals));
  const wantSats = BigInt(Math.round(Number($('fSats').value)));
  const hours = Number($('fHours').value || 24); const csv = Number($('fCsv').value || 36);
  // Clock guard: the Bitcoin refund (csv blocks, ~10 min each) must run out well before the Solana expiry,
  // otherwise a maker could claim the sats at the last minute and still refund the tokens. Keep 2x margin.
  const btcHours = csv * 10 / 60;
  if (btcHours * 2 > hours) return toast(`Clocks out of order: ${csv} blocks is ~${btcHours.toFixed(1)} h on Bitcoin, your expiry must be at least ${Math.ceil(btcHours * 2)} h`, true);
  const secret = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  const hash = sha256hex(secret); const nonce = Date.now(); const expiry = Math.floor(Date.now() / 1000) + hours * 3600;
  const { ix, escrow } = lockIx({ maker: state.sol, mint, amount, hash, expiry, wantSats, btcXonly: state.btcXonly, btcCsvBlocks: csv, nonce });
  state.secrets[escrow.toBase58()] = { secret, hash, role: 'maker' }; saveSecrets();   // the secret never leaves this browser
  const sig = await sendSolTx([ix]);
  toast('Offer locked on Solana · ' + short(sig)); await refresh();
}
// taker: accept on chain (records the taker's Bitcoin key, fixes the HTLC address)
async function acceptOffer(o) {
  if (!state.sol) return toast('Connect Phantom first', true);
  if (!state.btcXonly) return toast('Connect your Bitcoin wallet first: your key goes into the escrow', true);
  const sig = await sendSolTx([acceptIx({ taker: state.sol, escrow: o.address, takerBtcXonly: state.btcXonly })]);
  state.secrets[o.address.toBase58()] = { ...(state.secrets[o.address.toBase58()] || {}), role: 'taker', takerXonly: state.btcXonly }; saveSecrets();
  toast('Accepted on Solana · now lock the BTC · ' + short(sig)); await refresh();
}
// taker: fund the HTLC from the Bitcoin wallet
async function fundOffer(o) {
  if (!state.btcXonly) return toast('Connect your Bitcoin wallet first', true);
  if (o.takerBtcXonly !== state.btcXonly) return toast('This offer was accepted with a different Bitcoin key', true);
  const htlc = o.htlc; if (!htlc.address) return toast('Accept the offer first', true);
  if (window.unisat) { const txid = await window.unisat.sendBitcoin(htlc.address, Number(o.wantSats)); toast('BTC locked · ' + short(txid)); }
  else { await navigator.clipboard.writeText(htlc.address); toast('HTLC address copied. Send exactly ' + o.wantSats + ' sats to it.'); }
  await refresh();
}
// maker: claim the BTC by revealing the secret (spends the HTLC with the Unisat key via PSBT signing)
async function claimBtc(o) {
  const s = state.secrets[o.address.toBase58()]; if (!s?.secret) return toast('This browser does not hold the secret for this offer', true);
  toast('Claiming BTC: sign the PSBT in your Bitcoin wallet');
  const utxos = await fetch(`${MEMPOOL}/address/${o.htlc.address}/utxo`).then(r => r.json());
  if (!utxos.length) return toast('HTLC not funded yet', true);
  const htlc = o.htlc; const fee = await fetch(`${MEMPOOL}/v1/fees/recommended`).then(r => r.json());
  const redeem = { output: htlc.claimLeaf, redeemVersion: 192 };
  const p = bitcoin.payments.p2tr({ internalPubkey: htlc.internalPubkey, scriptTree: htlc.scriptTree, redeem, network: NET });
  const psbt = new bitcoin.Psbt({ network: NET });
  let sum = 0; for (const u of utxos) { psbt.addInput({ hash: u.txid, index: u.vout, witnessUtxo: { script: htlc.output, value: BigInt(u.value) }, tapLeafScript: [{ leafVersion: 192, script: htlc.claimLeaf, controlBlock: p.witness[p.witness.length - 1] }] }); sum += u.value; }
  const feeSats = Math.ceil((60 + utxos.length * 180) * fee.halfHourFee);
  psbt.addOutput({ address: state.btc, value: BigInt(sum - feeSats) });
  const pub = await window.unisat.getPublicKey();
  const signedHex = await window.unisat.signPsbt(psbt.toHex(), { autoFinalized: false, toSignInputs: utxos.map((u, i) => ({ index: i, publicKey: pub, disableTweakSigner: true })) });
  const signed = bitcoin.Psbt.fromHex(signedHex, { network: NET });
  for (let i = 0; i < utxos.length; i++) signed.finalizeInput(i, (idx, input) => ({ finalScriptWitness: witnessStack([Buffer.from(input.tapScriptSig[0].signature), Buffer.from(s.secret, 'hex'), htlc.claimLeaf, p.witness[p.witness.length - 1]]) }));
  const hex = signed.extractTransaction().toHex();
  const txid = await fetch(`${MEMPOOL}/tx`, { method: 'POST', body: hex }).then(r => r.text());
  toast('BTC claimed · secret revealed on Bitcoin · ' + short(txid)); await refresh();
}
// taker: read the secret from the maker's Bitcoin claim and claim the tokens on Solana
async function claimTokens(o) {
  if (!state.sol) return toast('Connect Phantom first', true);
  let secret = state.secrets[o.address.toBase58()]?.secret;
  if (!secret) {
    const txs = await fetch(`${MEMPOOL}/address/${o.htlc.address}/txs`).then(r => r.json());
    for (const tx of txs) for (const vin of tx.vin) { const pre = preimageFromClaimTx(vin.witness || []); if (pre && sha256hex(pre) === o.hash) secret = pre; }
    if (!secret) return toast('The maker has not revealed the secret on Bitcoin yet', true);
  }
  const ata = getAssociatedTokenAddressSync(o.mint, state.sol);
  const sig = await sendSolTx([createAssociatedTokenAccountIdempotentInstruction(state.sol, ata, state.sol, o.mint), claimIx({ taker: state.sol, maker: o.maker, escrow: o.address, mint: o.mint, preimage: secret })]);
  toast('Tokens claimed on Solana · ' + short(sig)); await refresh();
}
async function refundTokens(o) { const sig = await sendSolTx([refundIx({ maker: state.sol, escrow: o.address, mint: o.mint })]); toast('Refunded · ' + short(sig)); await refresh(); }

// ---------- render ----------
function short(s) { s = String(s); return s.slice(0, 4) + '…' + s.slice(-4); }
function stage(o) {
  if (o.statusText === 'claimed') return ['done', 'Settled'];
  if (o.statusText === 'refunded') return ['no', 'Refunded'];
  if (Date.now() / 1000 > Number(o.expiry)) return ['no', 'Expired'];
  if (o.statusText === 'accepted') {
    if (o.btc?.spent > 0) return ['on', 'Secret revealed on Bitcoin'];
    if (o.btc?.funded > 0) return ['on', o.btc.confirmedFunded > 0 ? 'BTC locked' : 'BTC locking (mempool)'];
    return ['on', 'Accepted: waiting for BTC'];
  }
  return ['open', 'Open: waiting for a taker'];
}
function render() {
  const mine = (o) => state.sol && o.maker.equals(state.sol);
  const rows = state.offers.map(o => {
    const [cls, label] = stage(o); const s = state.secrets[o.address.toBase58()];
    const acts = [];
    const live = Date.now() / 1000 < Number(o.expiry);
    const isTaker = state.sol && o.taker.equals(state.sol);
    if (o.statusText === 'open' && live && !mine(o)) acts.push(`<button data-act="accept" data-id="${o.address}">Accept</button>`);
    if (o.statusText === 'accepted' && live) {
      if (isTaker && !(o.btc?.funded > 0)) acts.push(`<button data-act="fund" data-id="${o.address}">Lock BTC</button>`);
      if (mine(o) && o.btc?.confirmedFunded > 0 && !(o.btc?.spent > 0) && s?.secret) acts.push(`<button data-act="claimBtc" data-id="${o.address}">Claim BTC</button>`);
      if (isTaker && (o.btc?.spent > 0 || s?.secret)) acts.push(`<button data-act="claimTokens" data-id="${o.address}">Claim tokens</button>`);
    }
    if ((o.statusText === 'open' || o.statusText === 'accepted') && mine(o) && !live) acts.push(`<button data-act="refund" data-id="${o.address}">Refund</button>`);
    return `<tr><td class="m"><a href="${solscan(o.address.toBase58(), 'account')}" target="_blank" rel="noopener">${short(o.address.toBase58())}</a></td><td class="m">${short(o.mint.toBase58())}</td><td class="m">${Number(o.amount)}</td><td class="m">${Number(o.wantSats).toLocaleString()} sat</td><td class="m">${o.htlc.address ? `<a href="${MEMPOOL.replace('/api', '')}/address/${o.htlc.address}" target="_blank" rel="noopener">${short(o.htlc.address)}</a>` : '—'}</td><td class="m">${new Date(Number(o.expiry) * 1000).toISOString().slice(0, 16).replace('T', ' ')}</td><td><span class="tag ${cls}">${label}</span></td><td>${acts.join(' ')}</td></tr>`;
  }).join('');
  $('offers').innerHTML = rows || '<tr><td colspan="8" class="empty">No offers yet. Lock the first one.</td></tr>';
  $('stats').innerHTML = `<span>Open <b>${state.offers.filter(o => o.statusText === 'open').length}</b></span><span>Accepted <b>${state.offers.filter(o => o.statusText === 'accepted').length}</b></span><span>Settled <b>${state.offers.filter(o => o.statusText === 'claimed').length}</b></span><span>Program <b class="m">${short(PROGRAM_ID.toBase58())}</b></span><span>Network <b>${CFG.network || 'devnet'} · ${NET === bitcoin.networks.bitcoin ? 'bitcoin' : 'testnet4'}</b></span>`;
}
const solscan = (a, k) => `https://solscan.io/${k}/${a}${(CFG.network || 'devnet') === 'devnet' ? '?cluster=devnet' : ''}`;
function witnessStack(items) { const parts = [Buffer.from([items.length])]; for (const el of items) { const b = Buffer.from(el); parts.push(Buffer.from([b.length])); parts.push(b); } return Buffer.concat(parts); }

document.addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const o = state.offers.find(x => x.address.toBase58() === b.dataset.id); if (!o) return;
  try { b.disabled = true; await ({ accept: acceptOffer, fund: fundOffer, claimBtc, claimTokens, refund: refundTokens })[b.dataset.act](o); } catch (err) { toast(err.message || String(err), true); } finally { b.disabled = false; }
});
$('solBtn').onclick = () => connectSolana().catch(e => toast(e.message, true));
$('btcBtn').onclick = () => connectBitcoin().catch(e => toast(e.message, true));
$('offerForm').onsubmit = e => { e.preventDefault(); createOffer().catch(err => toast(err.message || String(err), true)); };
refresh(); setInterval(refresh, 30_000);
