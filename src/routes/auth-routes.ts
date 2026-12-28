// auth API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import crypto from 'crypto';
import type { AuthSessionRecord } from '../../server.ts';

import type * as ServerModule from '../../server.ts';
import {
  PIN_PATTERN,
  hashSessionToken,
  hashSecret,
  isLegacyHash,
  isLoopbackAddress,
  safeEqualStrings,
  sessionTokenMatches,
  validateNewPassword,
  verifySecret,
} from '../lib/auth-security.ts';

export interface AuthDeps {
  authState: typeof ServerModule.authState;
  extractAuthToken: typeof ServerModule.extractAuthToken;
  getClientIp: typeof ServerModule.getClientIp;
  hashWithSalt: typeof ServerModule.hashWithSalt;
  isIpRateLimited: typeof ServerModule.isIpRateLimited;
  loginFailuresByIp: typeof ServerModule.loginFailuresByIp;
  loginFailuresByUser: typeof ServerModule.loginFailuresByUser;
  recordFailedLoginAttempt: typeof ServerModule.recordFailedLoginAttempt;
  saveAuthConfig: typeof ServerModule.saveAuthConfig;
  verifySessionToken: typeof ServerModule.verifySessionToken;
}

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const MAX_SESSIONS = 20;

export function registerAuthRoutes(app: Express, deps: AuthDeps): void {
  const {
    authState,
    extractAuthToken,
    getClientIp,
    hashWithSalt,
    isIpRateLimited,
    loginFailuresByIp,
    loginFailuresByUser,
    recordFailedLoginAttempt,
    saveAuthConfig,
    verifySessionToken,
  } = deps;

  // The raw token goes to the client; only its hash is persisted in auth_config.json.
  const createSession = (req: Request): { token: string; record: AuthSessionRecord } => {
    const now = Date.now();
    const token = crypto.randomBytes(32).toString('hex');
    const record: AuthSessionRecord = {
      token: hashSessionToken(token),
      username: authState.username,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      userAgent: String(req.headers['user-agent'] || 'Terminal Client').slice(0, 120),
    };
    authState.sessions = [record, ...authState.sessions.filter((s) => s.expiresAt > now).slice(0, MAX_SESSIONS - 1)];
    authState.lastLoginAt = now;
    return { token, record };
  };

  // Session travels to browsers as an HttpOnly, SameSite=Strict cookie (not readable by XSS).
  const setSessionCookie = (req: Request, res: Response, token: string) => {
    const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || req.secure;
    res.cookie('zima_session', token, {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      path: '/',
      maxAge: SESSION_TTL_MS,
    });
  };

  const operatorProfile = () => ({
    username: authState.username,
    role: 'ROOT_OPERATOR',
    lastLoginAt: authState.lastLoginAt,
    activeSessionsCount: authState.sessions.filter((s) => s.expiresAt > Date.now()).length,
  });

  app.get('/api/auth/status', (req: Request, res: Response) => {
    const token = extractAuthToken(req);
    const session = verifySessionToken(token);
    const trusted = Boolean(session) || !authState.requireAuth;

    res.json({
      authenticated: trusted,
      hasValidSession: Boolean(session),
      requireAuth: authState.requireAuth,
      hasCustomPassword: authState.hasCustomPassword,
      // Operator details and failed-attempt counters only for authenticated callers.
      ...(trusted
        ? {
            failedAttemptsCount: (authState.failedLoginAttempts || []).length,
            operator: operatorProfile(),
          }
        : {}),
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

    // First-run admin claim: only from the local machine (SSH tunnel / loopback)
    // or with the one-time ZIMA_SETUP_TOKEN from the server's env.
    const setupToken = String(process.env.ZIMA_SETUP_TOKEN || '').trim();
    const provided = req.headers['x-zima-setup-token'] ?? (req.body && typeof req.body.setupToken === 'string' ? req.body.setupToken : '');
    const tokenOk = Boolean(setupToken) && typeof provided === 'string' && safeEqualStrings(provided.trim(), setupToken);
    if (!isLoopbackAddress(getClientIp(req)) && !tokenOk) {
      res.status(403).json({
        success: false,
        error: 'Первичная настройка доступна только с сервера (SSH-туннель к порту 3000) или с одноразовым токеном ZIMA_SETUP_TOKEN',
      });
      return;
    }

    const { username, newPassword, newPin } = req.body || {};
    const cleanPass = String(newPassword || '').trim();
    const passError = validateNewPassword(cleanPass);
    if (passError) {
      res.status(400).json({ success: false, error: passError });
      return;
    }
    if (typeof newPin === 'string' && newPin.trim() && !PIN_PATTERN.test(newPin.trim())) {
      res.status(400).json({ success: false, error: 'PIN-код должен состоять из 6–12 цифр' });
      return;
    }

    const newSalt = crypto.randomBytes(16).toString('hex');
    if (typeof username === 'string' && username.trim().length >= 3) {
      authState.username = username.trim();
    }
    authState.passwordSalt = newSalt;
    authState.passwordHash = hashSecret(cleanPass, newSalt);
    authState.pinHash = hashSecret(
      typeof newPin === 'string' && newPin.trim() ? newPin.trim() : crypto.randomBytes(12).toString('hex'),
      newSalt
    );
    authState.hasCustomPassword = true;
    authState.requireAuth = true;

    const { token } = createSession(req);
    authState.updatedAt = Date.now();
    saveAuthConfig(authState);
    setSessionCookie(req, res, token);

    res.json({
      success: true,
      token,
      operator: operatorProfile(),
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const { username, password, pin, authMethod } = req.body || {};
    // Rate limit per real client IP and per account (botnet with rotating IPs still hits the account cap).
    const rateCheck = isIpRateLimited(req, String(username || 'admin'));
    if (rateCheck.limited) {
      res.status(429).json({
        success: false,
        error: `Слишком много неудачных попыток входа. Повторите через ${rateCheck.retryAfterSec} сек.`,
        retryAfterSec: rateCheck.retryAfterSec,
      });
      return;
    }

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
    let usedPin = false;
    let usedSecret = '';
    if (authMethod === 'PIN' || (typeof pin === 'string' && pin.trim().length > 0 && !password)) {
      usedPin = true;
      usedSecret = String(pin || '').trim();
      isValid = verifySecret(usedSecret, authState.passwordSalt, authState.pinHash);
    } else {
      const cleanUser = String(username || '').trim().toLowerCase();
      const expectedUser = authState.username.trim().toLowerCase();
      usedSecret = String(password || '').trim();
      isValid = safeEqualStrings(cleanUser, expectedUser) && verifySecret(usedSecret, authState.passwordSalt, authState.passwordHash);
    }

    if (!isValid) {
      recordFailedLoginAttempt(req, String(username || 'admin'), String(authMethod || 'PASSWORD'), 'INVALID_CREDENTIALS');
      res.status(401).json({
        success: false,
        error: 'Неверный логин, пароль или PIN-код доступа к терминалу',
      });
      return;
    }

    // Transparent migration of legacy bare-SHA256 hashes to scrypt.
    if (usedPin && isLegacyHash(authState.pinHash)) {
      authState.pinHash = hashSecret(usedSecret, authState.passwordSalt);
    }
    if (!usedPin && isLegacyHash(authState.passwordHash)) {
      authState.passwordHash = hashSecret(usedSecret, authState.passwordSalt);
    }

    // Clear failed-attempt history on successful authentication
    const ip = getClientIp(req);
    loginFailuresByIp.delete(ip);
    loginFailuresByUser.delete(`user:${String(username || 'admin').trim().toLowerCase().slice(0, 64)}`);
    loginFailuresByUser.delete(`user:${authState.username.trim().toLowerCase().slice(0, 64)}`);

    const { token } = createSession(req);
    saveAuthConfig(authState);
    setSessionCookie(req, res, token);

    res.json({
      success: true,
      token,
      operator: operatorProfile(),
    });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const token = extractAuthToken(req);
    if (token) {
      const before = authState.sessions.length;
      authState.sessions = authState.sessions.filter((s) => !sessionTokenMatches(s.token, token));
      if (authState.sessions.length !== before) saveAuthConfig(authState);
    }
    res.clearCookie('zima_session', { path: '/' });
    res.json({ success: true });
  });

  app.post('/api/auth/update-credentials', (req: Request, res: Response) => {
    const token = extractAuthToken(req);
    const session = verifySessionToken(token);
    const { currentPassword, newUsername, newPassword, newPin, requireAuth } = req.body || {};

    // Changing security settings always requires the current password: a stolen session alone is not enough.
    const currentPassValid =
      typeof currentPassword === 'string' && currentPassword.trim().length > 0 &&
      verifySecret(currentPassword.trim(), authState.passwordSalt, authState.passwordHash);

    if (!currentPassValid) {
      res.status(401).json({
        success: false,
        error: 'Введите текущий пароль для изменения настроек безопасности',
      });
      return;
    }

    const wantsNewPassword = typeof newPassword === 'string' && newPassword.trim().length > 0;
    if (wantsNewPassword) {
      const passError = validateNewPassword(newPassword);
      if (passError) {
        res.status(400).json({ success: false, error: passError });
        return;
      }
    }
    const wantsNewPin = typeof newPin === 'string' && newPin.trim().length > 0;
    if (wantsNewPin && !PIN_PATTERN.test(newPin.trim())) {
      res.status(400).json({ success: false, error: 'PIN-код должен состоять из 6–12 цифр' });
      return;
    }

    if (typeof newUsername === 'string' && newUsername.trim().length >= 3) {
      authState.username = newUsername.trim();
    }

    let revokeOtherSessions = false;
    if (wantsNewPassword) {
      // A fresh salt invalidates the old hash derivation entirely.
      authState.passwordSalt = crypto.randomBytes(16).toString('hex');
      authState.passwordHash = hashWithSalt(newPassword.trim(), authState.passwordSalt);
      authState.hasCustomPassword = true;
      revokeOtherSessions = true;
    }

    if (wantsNewPin) {
      authState.pinHash = hashWithSalt(newPin.trim(), authState.passwordSalt);
      authState.hasCustomPassword = true;
      revokeOtherSessions = true;
    }

    if (typeof requireAuth === 'boolean') {
      authState.requireAuth = requireAuth;
    }

    if (revokeOtherSessions) {
      // Keep only the session that made this change; every other logged-in device is signed out.
      authState.sessions = session ? [session] : [];
    }

    authState.updatedAt = Date.now();
    saveAuthConfig(authState);

    res.json({
      success: true,
      requireAuth: authState.requireAuth,
      hasCustomPassword: authState.hasCustomPassword,
      operator: operatorProfile(),
    });
  });
}
