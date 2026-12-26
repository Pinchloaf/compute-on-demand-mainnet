// Wallet signatures for gossip/market messages (EIP-191 over the JSON body).
import { ethers } from "ethers";
/**
 * Audit t346 #1: a hosting voucher signature in the one form JobEscrow accepts (EscrowBase._recoverDigest): 65 bytes, v = 27/28,
 * low s. 64-byte compact and v = 0/1 signatures become that form; anything else returns null.
 */
export function canonicalVoucherSig(sig) {
  if (typeof sig !== "string") return null; // (ethers turns null into an all-zero signature)
  try {
    const s = ethers.Signature.from(sig);
    if (BigInt(s.s) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n) return null;
    return s.serialized;
  } catch {
    return null;
  }
}
export async function signOffer(signer, offer) {
  const body = JSON.stringify(offer);
  return { ...offer, walletSig: await signer.signMessage(body) };
}
export function verifyOfferSig(o) {
  if (!o || typeof o.walletSig !== "string") return false;
  const { walletSig, ...rest } = o;
  try {
    return ethers.verifyMessage(JSON.stringify(rest), walletSig).toLowerCase() === String(o.wallet).toLowerCase();
  } catch {
    return false;
  }
}
