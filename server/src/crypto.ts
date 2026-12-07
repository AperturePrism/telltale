/**
 * Ed25519 request signing.
 *
 * Canonical string signed by the client:
 *   <UPPERCASE METHOD>\n<PATH+QUERY>\n<TIMESTAMP_MS>\n<SHA256_HEX(raw body)>
 *
 * Headers sent alongside:
 *   X-Device-Id   device id issued at pairing
 *   X-Timestamp   epoch milliseconds, must be within CLOCK_SKEW_MS of server
 *   X-Signature   base64url(raw 64-byte Ed25519 signature)
 *
 * The server never sees the private key, so a leaked token is useless.
 */

import { fromBase64url, sha256Hex, timingSafeEqual } from './http';

export const CLOCK_SKEW_MS = 120_000;

export interface DeviceSignatureHeaders {
  deviceId: string;
  timestamp: number;
  signature: string;
}

export function readSignatureHeaders(req: Request): DeviceSignatureHeaders | null {
  const deviceId = req.headers.get('x-device-id');
  const tsRaw = req.headers.get('x-timestamp');
  const signature = req.headers.get('x-signature');
  if (!deviceId || !tsRaw || !signature) return null;
  const timestamp = Number(tsRaw);
  if (!Number.isFinite(timestamp)) return null;
  return { deviceId, timestamp, signature };
}

export async function canonicalString(req: Request, body: string, timestamp: number): Promise<string> {
  const url = new URL(req.url);
  const path = url.pathname + url.search;
  const bodyHash = await sha256Hex(body);
  return [req.method.toUpperCase(), path, String(timestamp), bodyHash].join('\n');
}

/**
 * Import a raw 32-byte Ed25519 public key. Cloudflare Workers supports
 * "raw" format for Ed25519 in crypto.subtle.importKey.
 */
export async function importEd25519Key(publicKeyBase64: string): Promise<CryptoKey> {
  const raw = fromBase64url(publicKeyBase64);
  if (raw.length !== 32) throw new Error('ed25519 public key must be 32 bytes');
  return crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
}

export async function verifySignature(
  publicKeyBase64: string,
  message: string,
  signatureBase64: string,
): Promise<boolean> {
  try {
    const key = await importEd25519Key(publicKeyBase64);
    const sig = fromBase64url(signatureBase64);
    if (sig.length !== 64) return false;
    return await crypto.subtle.verify('Ed25519', key, sig, new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

export { timingSafeEqual };
