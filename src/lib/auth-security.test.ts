import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  hashSecret,
  verifySecret,
  isLegacyHash,
  hashSessionToken,
  sessionTokenMatches,
  resolveClientIp,
  isLoopbackAddress,
  validateNewPassword,
  safeEqualStrings,
  PIN_PATTERN,
  SECURITY_HEADERS,
  CONTENT_SECURITY_POLICY,
} from './auth-security.ts';

test('password hashes are scrypt-prefixed and verify correctly', () => {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = hashSecret('correct horse battery staple', salt);
  assert.ok(h.startsWith('scrypt$'));
  assert.equal(isLegacyHash(h), false);
  assert.equal(verifySecret('correct horse battery staple', salt, h), true);
  assert.equal(verifySecret('wrong password here', salt, h), false);
  assert.equal(verifySecret('correct horse battery staple', salt + 'x', h), false);
});

test('legacy sha256 hashes still verify and are flagged for migration', () => {
  const salt = 'abc123';
  const legacy = crypto.createHash('sha256').update(`${salt}:oldpass`).digest('hex');
  assert.equal(isLegacyHash(legacy), true);
  assert.equal(verifySecret('oldpass', salt, legacy), true);
  assert.equal(verifySecret('other', salt, legacy), false);
  assert.equal(verifySecret('anything', salt, ''), false);
});

test('session tokens are stored hashed and match constant-time', () => {
  const token = crypto.randomBytes(32).toString('hex');
  const stored = hashSessionToken(token);
  assert.ok(stored.startsWith('h$'));
  assert.ok(!stored.includes(token));
  assert.equal(sessionTokenMatches(stored, token), true);
  assert.equal(sessionTokenMatches(stored, token + '0'), false);
  // pre-upgrade plaintext session records keep working
  assert.equal(sessionTokenMatches(token, token), true);
  assert.equal(sessionTokenMatches(token, 'nope'), false);
});

test('X-Forwarded-For cannot spoof the client IP on direct connections', () => {
  const spoofed = { 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' };
  assert.equal(resolveClientIp('203.0.113.9', spoofed), '203.0.113.9');
  assert.equal(resolveClientIp('::ffff:203.0.113.9', spoofed), '203.0.113.9');
});

test('behind the local cloudflared tunnel the real client comes from CF-Connecting-IP only', () => {
  assert.equal(resolveClientIp('127.0.0.1', { 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '198.51.100.7' }), '198.51.100.7');
  assert.equal(resolveClientIp('::1', { 'cf-connecting-ip': ['198.51.100.8'] }), '198.51.100.8');
  assert.equal(resolveClientIp('127.0.0.1', { 'x-forwarded-for': '9.9.9.9' }), '127.0.0.1');
  assert.equal(resolveClientIp('127.0.0.1', { 'cf-connecting-ip': 'not an ip; drop table' }), '127.0.0.1');
});

test('loopback detection', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('203.0.113.9'), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test('password policy rejects short and default passwords, accepts long ones', () => {
  assert.ok(validateNewPassword('short'));
  assert.ok(validateNewPassword('ZIMA2026'));
  assert.ok(validateNewPassword('12345678901'));
  assert.equal(validateNewPassword('long-enough-password'), null);
});

test('PIN policy requires 6-12 digits', () => {
  assert.equal(PIN_PATTERN.test('1234'), false);
  assert.equal(PIN_PATTERN.test('123456'), true);
  assert.equal(PIN_PATTERN.test('123456789012'), true);
  assert.equal(PIN_PATTERN.test('1234567890123'), false);
  assert.equal(PIN_PATTERN.test('12ab56'), false);
});

test('constant-time compare and security headers', () => {
  assert.equal(safeEqualStrings('secret', 'secret'), true);
  assert.equal(safeEqualStrings('secret', 'secreT'), false);
  assert.equal(safeEqualStrings('secret', 'secre'), false);
  assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY');
  assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
  assert.ok(CONTENT_SECURITY_POLICY.includes("frame-ancestors 'none'"));
  assert.ok(CONTENT_SECURITY_POLICY.includes("script-src 'self'"));
});
