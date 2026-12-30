/** Password hashes, login tokens and unsubscribe tokens, using only Web Crypto. */
import { normalizeEmail } from "./normalize.ts";

const enc = new TextEncoder();
export const MIN_PASSWORD_LENGTH = 12;
// The most Workers allows for PBKDF2.
const ITERATIONS = 100_000;

export function b64url(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (ch) => ch.charCodeAt(0));
}

export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return b64url(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** "pbkdf2$iterations$salt$hash" */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${ITERATIONS}$${b64url(salt)}$${await pbkdf2(password, salt, ITERATIONS)}`;
}

/** False for missing, malformed or old-format (scrypt) hashes: reset those with create-user. */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const [scheme, iterations, salt, digest] = (stored ?? "").split("$");
  if (scheme !== "pbkdf2" || !digest) {
    await pbkdf2(password, new Uint8Array(16), ITERATIONS); // same timing for unknown users
    return false;
  }
  return safeEqual(await pbkdf2(password, unb64url(salt), Number(iterations)), digest);
}

async function hmac(key: BufferSource, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

export async function signToken(payload: Record<string, unknown>, secret: string, expiresIn: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(enc.encode(JSON.stringify({ ...payload, iat: now, exp: now + expiresIn, typ: "access" })));
  return `${head}.${body}.${await hmac(enc.encode(secret), `${head}.${body}`)}`;
}

/** Null for a bad, expired or wrong-type token. The algorithm is fixed, never read from the token. */
export async function verifyToken(token: string, secret: string): Promise<any | null> {
  const [head, body, sig, extra] = token.split(".");
  if (!head || !body || !sig || extra !== undefined) return null;
  if (!safeEqual(await hmac(enc.encode(secret), `${head}.${body}`), sig)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(unb64url(body)));
    if (payload.typ !== "access" || !payload.sub || !(payload.exp > Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function unsubscribeToken(email: string, secret: string): Promise<string> {
  const key = await crypto.subtle.digest("SHA-256", enc.encode("unsubscribe:" + secret));
  return hmac(key, normalizeEmail(email));
}
