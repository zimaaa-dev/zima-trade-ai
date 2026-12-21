// auth API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import crypto from 'crypto';
import type { AuthSessionRecord } from '../../server.ts';

import type * as ServerModule from '../../server.ts';

export interface AuthDeps {
  authState: typeof ServerModule.authState;
  extractAuthToken: typeof ServerModule.extractAuthToken;
  getClientIp: typeof ServerModule.getClientIp;
  hashWithSalt: typeof ServerModule.hashWithSalt;
  isIpRateLimited: typeof ServerModule.isIpRateLimited;
  loginFailuresByIp: typeof ServerModule.loginFailuresByIp;
  recordFailedLoginAttempt: typeof ServerModule.recordFailedLoginAttempt;
  saveAuthConfig: typeof ServerModule.saveAuthConfig;
  verifySessionToken: typeof ServerModule.verifySessionToken;
}

export function registerAuthRoutes(app: Express, deps: AuthDeps): void {
  const {
    authState,
    extractAuthToken,
    getClientIp,
    hashWithSalt,
    isIpRateLimited,
    loginFailuresByIp,
    recordFailedLoginAttempt,
    saveAuthConfig,
    verifySessionToken,
  } = deps;

app.get('/api/auth/status', (req: Request, res: Response) => {
  const token = extractAuthToken(req);
  const session = verifySessionToken(token);

  res.json({
    authenticated: Boolean(session) || !authState.requireAuth,
    hasValidSession: Boolean(session),
    requireAuth: authState.requireAuth,
    hasCustomPassword: authState.hasCustomPassword,
    failedAttemptsCount: (authState.failedLoginAttempts || []).length,
    operator: {
      username: authState.username,
      role: 'ROOT_OPERATOR',
      lastLoginAt: authState.lastLoginAt,
      activeSessionsCount: authState.sessions.filter((s) => s.expiresAt > Date.now()).length,
    },
  });
});

app.post('/api/auth/setup-initial', (req: Request, res: Response) => {
  if (authState.hasCustomPassword) {
    res.status(403).json({
      success: false,
      error: 'Первичный пароль уже установлен. Используйте стандартный вход в терминал.',
    });
    return;
  }

  const { username, newPassword, newPin } = req.body || {};
  const cleanPass = String(newPassword || '').trim();
  if (cleanPass.length < 6) {
    res.status(400).json({
      success: false,
      error: 'Пароль администратора должен содержать минимум 6 символов',
    });
    return;
  }
  if (cleanPass.toLowerCase() === 'zima2026') {
    res.status(400).json({
      success: false,
      error: 'Дефолтный пароль запрещен политикой безопасности. Задайте уникальный пароль.',
    });
    return;
  }

  const newSalt = crypto.randomBytes(16).toString('hex');
  if (typeof username === 'string' && username.trim().length >= 3) {
    authState.username = username.trim();
  }
  authState.passwordSalt = newSalt;
  authState.passwordHash = hashWithSalt(cleanPass, newSalt);
  if (typeof newPin === 'string' && /^\d{4,8}$/.test(newPin.trim())) {
    authState.pinHash = hashWithSalt(newPin.trim(), newSalt);
  } else {
    authState.pinHash = hashWithSalt(crypto.randomBytes(12).toString('hex'), newSalt);
  }
  authState.hasCustomPassword = true;
  authState.requireAuth = true;

  const now = Date.now();
  const token = crypto.randomBytes(32).toString('hex');
  const session: AuthSessionRecord = {
    token,
    username: authState.username,
    createdAt: now,
    expiresAt: now + 30 * 24 * 3600 * 1000,
    userAgent: String(req.headers['user-agent'] || 'Terminal Client').slice(0, 120),
  };

  authState.sessions = [session];
  authState.lastLoginAt = now;
  authState.updatedAt = now;
  saveAuthConfig(authState);

  res.json({
    success: true,
    token,
    operator: {
      username: authState.username,
      role: 'ROOT_OPERATOR',
      lastLoginAt: authState.lastLoginAt,
      activeSessionsCount: authState.sessions.length,
    },
  });
});

app.post('/api/auth/login', (req: Request, res: Response) => {
  const rateCheck = isIpRateLimited(req);
  if (rateCheck.limited) {
    res.status(429).json({
      success: false,
      error: `Слишком много неудачных попыток входа. Повторите через ${rateCheck.retryAfterSec} сек.`,
      retryAfterSec: rateCheck.retryAfterSec,
    });
    return;
  }

  const { username, password, pin, authMethod } = req.body || {};

  if (!authState.hasCustomPassword) {
    recordFailedLoginAttempt(req, String(username || 'admin'), String(authMethod || 'PASSWORD'), 'INITIAL_SETUP_REQUIRED');
    res.status(403).json({
      success: false,
      error: 'Требуется первичная установка пароля администратора перед входом в терминал',
    });
    return;
  }

  if (String(password || '').trim().toLowerCase() === 'zima2026') {
    recordFailedLoginAttempt(req, String(username || 'admin'), 'PASSWORD', 'DEFAULT_PASSWORD_FORBIDDEN');
    res.status(401).json({
      success: false,
      error: 'Дефолтный пароль заблокирован политикой безопасности',
    });
    return;
  }

  let isValid = false;
  if (authMethod === 'PIN' || (typeof pin === 'string' && pin.trim().length > 0 && !password)) {
    const candidateHash = hashWithSalt(String(pin || '').trim(), authState.passwordSalt);
    isValid = candidateHash === authState.pinHash;
  } else {
    const cleanUser = String(username || '').trim().toLowerCase();
    const expectedUser = authState.username.trim().toLowerCase();
    const candidateHash = hashWithSalt(String(password || '').trim(), authState.passwordSalt);
    isValid = cleanUser === expectedUser && candidateHash === authState.passwordHash;
  }

  if (!isValid) {
    recordFailedLoginAttempt(req, String(username || 'admin'), String(authMethod || 'PASSWORD'), 'INVALID_CREDENTIALS');
    res.status(401).json({
      success: false,
      error: 'Неверный логин, пароль или PIN-код доступа к терминалу',
    });
    return;
  }

  // Clear IP rate-limit history on successful authentication
  loginFailuresByIp.delete(getClientIp(req));

  const now = Date.now();
  const token = crypto.randomBytes(32).toString('hex');
  const session: AuthSessionRecord = {
    token,
    username: authState.username,
    createdAt: now,
    expiresAt: now + 30 * 24 * 3600 * 1000, // 30 days
    userAgent: String(req.headers['user-agent'] || 'Terminal Client').slice(0, 120),
  };

  authState.sessions = [
    session,
    ...authState.sessions.filter((s) => s.expiresAt > now).slice(0, 19),
  ];
  authState.lastLoginAt = now;
  saveAuthConfig(authState);

  res.json({
    success: true,
    token,
    operator: {
      username: authState.username,
      role: 'ROOT_OPERATOR',
      lastLoginAt: authState.lastLoginAt,
      activeSessionsCount: authState.sessions.length,
    },
  });
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  const token = extractAuthToken(req);
  if (token) {
    authState.sessions = authState.sessions.filter((s) => s.token !== token);
    saveAuthConfig(authState);
  }
  res.json({ success: true });
});

app.post('/api/auth/update-credentials', (req: Request, res: Response) => {
  const token = extractAuthToken(req);
  const session = verifySessionToken(token);
  const { currentPassword, newUsername, newPassword, newPin, requireAuth } = req.body || {};

  // Verify either active session OR current password
  const currentPassValid =
    typeof currentPassword === 'string' &&
    hashWithSalt(currentPassword.trim(), authState.passwordSalt) === authState.passwordHash;

  if (!session && !currentPassValid) {
    res.status(401).json({
      success: false,
      error: 'Требуется активная сессия или текущий пароль для изменения настроек безопасности',
    });
    return;
  }

  if (typeof newUsername === 'string' && newUsername.trim().length >= 3) {
    authState.username = newUsername.trim();
  }

  if (typeof newPassword === 'string' && newPassword.trim().length >= 4) {
    authState.passwordHash = hashWithSalt(newPassword.trim(), authState.passwordSalt);
    authState.hasCustomPassword = true;
  }

  if (typeof newPin === 'string' && /^\d{4,8}$/.test(newPin.trim())) {
    authState.pinHash = hashWithSalt(newPin.trim(), authState.passwordSalt);
    authState.hasCustomPassword = true;
  }

  if (typeof requireAuth === 'boolean') {
    authState.requireAuth = requireAuth;
  }

  authState.updatedAt = Date.now();
  saveAuthConfig(authState);

  res.json({
    success: true,
    requireAuth: authState.requireAuth,
    hasCustomPassword: authState.hasCustomPassword,
    operator: {
      username: authState.username,
      role: 'ROOT_OPERATOR',
      lastLoginAt: authState.lastLoginAt,
      activeSessionsCount: authState.sessions.length,
    },
  });
});
}
