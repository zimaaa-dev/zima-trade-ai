import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { registerAuthRoutes } from '../routes/auth-routes.ts';
import {
  hashSecret,
  hashSessionToken,
  sessionTokenMatches,
  verifySecret,
} from './auth-security.ts';

type Handler = (req: any, res: any) => any;

function makeHarness() {
  const routes: Record<string, Handler> = {};
  const app: any = {
    get: (p: string, h: Handler) => { routes[`GET ${p}`] = h; },
    post: (p: string, h: Handler) => { routes[`POST ${p}`] = h; },
  };
  const salt = crypto.randomBytes(16).toString('hex');
  const authState: any = {
    username: 'admin',
    passwordSalt: salt,
    passwordHash: hashSecret('old-password-123456', salt),
    pinHash: hashSecret('123456', salt),
    hasCustomPassword: true,
    requireAuth: true,
    sessions: [],
    failedLoginAttempts: [],
    lastLoginAt: 0,
    updatedAt: 0,
  };
  const loginFailuresByIp = new Map<string, number[]>();
  const loginFailuresByUser = new Map<string, number[]>();
  let saves = 0;
  let lastRateLimitedUser: string | undefined;
  const deps: any = {
    authState,
    extractAuthToken: (req: any) => req._token || null,
    getClientIp: (req: any) => req._ip || '203.0.113.5',
    hashWithSalt: hashSecret,
    isIpRateLimited: (req: any, username?: string) => { lastRateLimitedUser = username; return { limited: false, retryAfterSec: 0 }; },
    loginFailuresByIp,
    loginFailuresByUser,
    recordFailedLoginAttempt: () => {},
    saveAuthConfig: () => { saves += 1; },
    verifySessionToken: (token: string | null) => {
      if (!token) return null;
      const now = Date.now();
      return authState.sessions.find((s: any) => s.expiresAt > now && sessionTokenMatches(s.token, token)) || null;
    },
  };
  registerAuthRoutes(app, deps);

  const call = (method: string, path: string, opts: { body?: any; headers?: any; ip?: string; token?: string } = {}) => {
    const req: any = {
      headers: opts.headers || {},
      body: opts.body || {},
      socket: { remoteAddress: '127.0.0.1' },
      _ip: opts.ip,
      _token: opts.token,
      secure: false,
    };
    const out: any = { status: 200, body: null, cookies: [], cleared: [] };
    const res: any = {
      status(code: number) { out.status = code; return res; },
      json(payload: any) { out.body = payload; return res; },
      cookie(name: string, value: string, options: any) { out.cookies.push({ name, value, options }); return res; },
      clearCookie(name: string) { out.cleared.push(name); return res; },
    };
    const handler = routes[`${method} ${path}`];
    assert.ok(handler, `route ${method} ${path} registered`);
    handler(req, res);
    return out;
  };

  return { call, authState, deps, loginFailuresByUser, getSaves: () => saves, getLastRateLimitedUser: () => lastRateLimitedUser };
}

test('login: valid password creates hashed session + HttpOnly cookie', () => {
  const h = makeHarness();
  const out = h.call('POST', '/api/auth/login', { body: { username: 'admin', password: 'old-password-123456' } });
  assert.equal(out.status, 200);
  assert.equal(out.body.success, true);
  const token = out.body.token as string;
  assert.ok(token && token.length === 64);
  assert.equal(h.authState.sessions.length, 1);
  assert.ok(h.authState.sessions[0].token.startsWith('h$'));
  assert.ok(!h.authState.sessions[0].token.includes(token));
  assert.equal(sessionTokenMatches(h.authState.sessions[0].token, token), true);
  assert.equal(out.cookies[0].name, 'zima_session');
  assert.equal(out.cookies[0].value, token);
  assert.equal(out.cookies[0].options.httpOnly, true);
  assert.equal(out.cookies[0].options.sameSite, 'strict');
});

test('login: wrong password is rejected and user rate-limit is consulted with the username', () => {
  const h = makeHarness();
  const out = h.call('POST', '/api/auth/login', { body: { username: 'admin', password: 'wrong-password-xxxx' } });
  assert.equal(out.status, 401);
  assert.equal(h.getLastRateLimitedUser(), 'admin');
  assert.equal(h.authState.sessions.length, 0);
});

test('login: legacy sha256 hash verifies and is upgraded to scrypt', () => {
  const h = makeHarness();
  const legacy = crypto.createHash('sha256').update(`${h.authState.passwordSalt}:legacy-pass-1234`).digest('hex');
  h.authState.passwordHash = legacy;
  const out = h.call('POST', '/api/auth/login', { body: { username: 'admin', password: 'legacy-pass-1234' } });
  assert.equal(out.status, 200);
  assert.ok(h.authState.passwordHash.startsWith('scrypt$'));
  assert.equal(verifySecret('legacy-pass-1234', h.authState.passwordSalt, h.authState.passwordHash), true);
});

test('setup-initial: refused from a public IP, allowed with ZIMA_SETUP_TOKEN, password policy enforced', () => {
  const h = makeHarness();
  h.authState.hasCustomPassword = false;
  const prev = process.env.ZIMA_SETUP_TOKEN;
  process.env.ZIMA_SETUP_TOKEN = 'one-time-setup-token';
  try {
    const denied = h.call('POST', '/api/auth/setup-initial', {
      ip: '198.51.100.7',
      body: { username: 'admin', newPassword: 'brand-new-password-1' },
    });
    assert.equal(denied.status, 403);

    const weak = h.call('POST', '/api/auth/setup-initial', {
      body: { username: 'admin', newPassword: 'short', setupToken: 'one-time-setup-token' },
    });
    assert.equal(weak.status, 400);

    const ok = h.call('POST', '/api/auth/setup-initial', {
      ip: '198.51.100.7',
      body: { username: 'admin', newPassword: 'brand-new-password-1', newPin: '654321', setupToken: 'one-time-setup-token' },
    });
    assert.equal(ok.status, 200);
    assert.equal(h.authState.hasCustomPassword, true);
    assert.ok(h.authState.passwordHash.startsWith('scrypt$'));
    assert.ok(h.authState.pinHash.startsWith('scrypt$'));
  } finally {
    if (prev === undefined) delete process.env.ZIMA_SETUP_TOKEN; else process.env.ZIMA_SETUP_TOKEN = prev;
  }
});

test('update-credentials: requires current password, rotates hash, revokes other sessions only', () => {
  const h = makeHarness();
  const login1 = h.call('POST', '/api/auth/login', { body: { username: 'admin', password: 'old-password-123456' } });
  const tok1 = login1.body.token;
  const login2 = h.call('POST', '/api/auth/login', { body: { username: 'admin', password: 'old-password-123456' } });
  const tok2 = login2.body.token;
  assert.equal(h.authState.sessions.length, 2);

  const noPass = h.call('POST', '/api/auth/update-credentials', { token: tok1, body: { newPassword: 'another-password-123' } });
  assert.equal(noPass.status, 401);

  const shortPass = h.call('POST', '/api/auth/update-credentials', {
    token: tok1,
    body: { currentPassword: 'old-password-123456', newPassword: 'short' },
  });
  assert.equal(shortPass.status, 400);

  const ok = h.call('POST', '/api/auth/update-credentials', {
    token: tok1,
    body: { currentPassword: 'old-password-123456', newPassword: 'another-password-123', newPin: '987654' },
  });
  assert.equal(ok.status, 200);
  assert.equal(verifySecret('another-password-123', h.authState.passwordSalt, h.authState.passwordHash), true);
  assert.equal(verifySecret('old-password-123456', h.authState.passwordSalt, h.authState.passwordHash), false);
  // only the session that made the change survives
  assert.equal(h.authState.sessions.length, 1);
  assert.equal(sessionTokenMatches(h.authState.sessions[0].token, tok1), true);
  assert.equal(sessionTokenMatches(h.authState.sessions[0].token, tok2), false);
});

test('logout removes the session and clears the cookie', () => {
  const h = makeHarness();
  const login = h.call('POST', '/api/auth/login', { body: { username: 'admin', password: 'old-password-123456' } });
  const token = login.body.token;
  const out = h.call('POST', '/api/auth/logout', { token });
  assert.equal(out.status, 200);
  assert.equal(h.authState.sessions.length, 0);
  assert.deepEqual(out.cleared, ['zima_session']);
});

test('status: operator profile is hidden from unauthenticated callers', () => {
  const h = makeHarness();
  const anon = h.call('GET', '/api/auth/status');
  assert.equal(anon.body.authenticated, false);
  assert.equal(anon.body.operator, undefined);

  const login = h.call('POST', '/api/auth/login', { body: { username: 'admin', password: 'old-password-123456' } });
  const authed = h.call('GET', '/api/auth/status', { token: login.body.token });
  assert.equal(authed.body.authenticated, true);
  assert.equal(authed.body.operator.username, 'admin');
});
