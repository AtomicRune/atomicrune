// Bitcoin, Zcash and Monero sides of the /verify page: rebuilds the Taproot or P2WSH HTLC address from the four values stored in the escrow
// (hash, maker key, taker key, csv blocks). Bundled with esbuild to ../verify/htlc.js. Pure computation, no network.
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { makeHtlc, makeHtlcWsh, preimageFromClaimTx, LITECOIN } from '../client/btc-htlc.js';
import { makeZecHtlc, preimageFromZecRaw, locktimeFor, chainOfNonce } from '../client/zec-htlc.js';
import { swapAddress as xmrSwapAddress, scalarToPoint, addScalars } from '../client/xmr.js';
bitcoin.initEccLib(ecc);
window.ATOMICRUNE_HTLC = {
  address: (hashHex, makerXonlyHex, takerXonlyHex, csvBlocks) =>
    makeHtlc({ bitcoin, hashHex, makerXonlyHex, takerXonlyHex, csvBlocks, network: bitcoin.networks.bitcoin }).address,
  // P2WSH variant (escrow nonce top byte 2): one witness script, no key path
  wshAddress: (hashHex, makerXonlyHex, takerXonlyHex, csvBlocks) =>
    makeHtlcWsh({ bitcoin, hashHex, makerXonlyHex, takerXonlyHex, csvBlocks, network: bitcoin.networks.bitcoin }).address,
  // Litecoin (nonce top byte 3): the same P2WSH script with the ltc1q prefix
  ltcAddress: (hashHex, makerXonlyHex, takerXonlyHex, csvBlocks) =>
    makeHtlcWsh({ bitcoin, hashHex, makerXonlyHex, takerXonlyHex, csvBlocks, network: LITECOIN }).address,
  preimageFromWitness: preimageFromClaimTx,
  // Zcash side: P2SH HTLC on the transparent pool, locktime = acceptedAt + blocks × 600 s
  zecAddress: (hashHex, makerXonlyHex, takerXonlyHex, locktime) => makeZecHtlc({ hashHex, makerXonlyHex, takerXonlyHex, locktime }).address,
  zecPreimageFromRaw: preimageFromZecRaw, zecLocktime: locktimeFor, chainOfNonce,
  // Monero leg: the swap address from the two points stored in an XMR-program escrow (spend key K_m + K_t, shared view key)
  xmrSwapAddress, xmrScalarToPoint: scalarToPoint, xmrAddScalars: addScalars,
};
