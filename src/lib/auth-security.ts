import crypto from 'crypto';

// Password/PIN hashing and request-hardening helpers shared by server.ts and auth-routes.ts.

export const SCRYPT_PREFIX = 'scrypt$';
const SCRYPT_KEYLEN = 64;

export const PASSWORD_MIN_LENGTH = 12;
export const PIN_PATTERN = /^\d{6,12}$/;

export function hashSecret(secret: string, salt: string): string {
  return `${SCRYPT_PREFIX}${crypto.scryptSync(secret, salt, SCRYPT_KEYLEN).toString('hex')}`;
}

export function isLegacyHash(stored: string): boolean {
  return Boolean(stored) && !stored.startsWith(SCRYPT_PREFIX);
}

export function safeEqualStrings(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/** Verifies against a scrypt hash, or a legacy bare SHA-256 hash (migrated on next successful login). */
export function verifySecret(secret: string, salt: string, stored: string): boolean {
  if (!stored) return false;
  if (stored.startsWith(SCRYPT_PREFIX)) {
    const derived = crypto.scryptSync(secret, salt, SCRYPT_KEYLEN).toString('hex');
    return safeEqualStrings(derived, stored.slice(SCRYPT_PREFIX.length));
  }
  const legacy = crypto.createHash('sha256').update(`${salt}:${secret}`).digest('hex');
  return safeEqualStrings(legacy, stored);
}

/** Session tokens are stored hashed; `h$`-prefixed records are hashed, older records are plaintext. */
export function hashSessionToken(token: string): string {
  return `h$${crypto.createHash('sha256').update(token).digest('hex')}`;
}

export function sessionTokenMatches(stored: string, candidate: string): boolean {
  if (stored.startsWith('h$')) {
    return safeEqualStrings(stored, hashSessionToken(candidate));
  }
  return safeEqualStrings(stored, candidate);
}

export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  const a = String(addr).replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1';
}

function headerValue(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return String(v[0] || '').trim();
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Real client IP. Only trusts proxy headers when the TCP peer is the local tunnel
 * (cloudflared connects from 127.0.0.1); direct connections use the socket address,
 * so X-Forwarded-For spoofing cannot bypass rate limits.
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  headers: Record<string, string | string[] | undefined>
): string {
  const remote = String(remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
  if (isLoopbackAddress(remote)) {
    const cf = headerValue(headers['cf-connecting-ip']);
    if (cf && /^[0-9a-fA-F:.]{2,45}$/.test(cf)) return cf;
  }
  return remote;
}

export function validateNewPassword(password: string): string | null {
  const p = String(password || '').trim();
  if (p.length < PASSWORD_MIN_LENGTH) {
    return `Пароль администратора должен содержать минимум ${PASSWORD_MIN_LENGTH} символов`;
  }
  if (p.toLowerCase() === 'zima2026') {
    return 'Дефолтный пароль запрещен политикой безопасности. Задайте уникальный пароль.';
  }
  return null;
}

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
};

// Production CSP: app bundles are same-origin; React inline styles need style-src 'unsafe-inline'.
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
