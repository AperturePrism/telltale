/**
 * Admin authentication: PBKDF2-SHA256 password hashing, opaque session
 * tokens in a HttpOnly cookie. No JWT — a session row can be revoked.
 *
 * Iteration count is deliberately modest. Cloudflare Workers gives the free
 * plan 10 ms of CPU per invocation, and 210k iterations costs ~29 ms even on
 * a fast laptop, so a "properly" hardened count would make login fail with a
 * 500 on the free plan. 100k is the OWASP floor for PBKDF2-SHA256 and fits
 * the budget; if you are on a paid plan you can raise it freely, since the
 * iteration count is stored alongside each hash.
 */

import { sha256Hex, timingSafeEqual } from './http';
import type { Env } from './types';
import * as db from './db';

/** Stored per-hash, so raising this later does not invalidate old hashes. */
const PBKDF2_ITERATIONS = 100_000;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days
export const SESSION_COOKIE = 'devmon_session';

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toB64(salt)}$${toB64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 1) return false;
  const salt = fromB64(parts[2] ?? '');
  const expected = parts[3] ?? '';
  const actual = toB64(await pbkdf2(password, salt, iterations));
  return timingSafeEqual(actual, expected);
}

// ---------------------------------------------------------------- sessions

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

export function sessionCookie(token: string, maxAgeSec: number): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ].join('; ');
}

export function clearCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export async function startSession(env: Env, req: Request): Promise<{ token: string; cookie: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const now = Date.now();
  await db.createSession(env, await sha256Hex(token), now, SESSION_TTL_MS, req.headers.get('user-agent'));
  return { token, cookie: sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)) };
}

export async function currentSession(env: Env, req: Request): Promise<{ tokenHash: string } | null> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await db.getSession(env, tokenHash, Date.now());
  return row ? { tokenHash } : null;
}

export async function endSession(env: Env, req: Request): Promise<void> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return;
  await db.deleteSession(env, await sha256Hex(token));
}
