import type { Config } from '../../platform/config.ts';
import {
  dummyPasswordHash,
  hashPassword,
  randomToken,
  sha256,
  verifyPassword,
} from '../../platform/crypto.ts';
import type { Db } from '../../platform/db.ts';
import { AppError, badRequest, tooManyRequests, unauthorized } from '../../platform/errors.ts';
import type { AuthUser } from '../../platform/http.ts';
import { addMinutes, newId, nowIso, RateLimiter } from '../../platform/util.ts';
import { writeAudit, type Actor } from '../audit/audit.ts';

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  status: string;
  is_super_admin: number;
  failed_logins: number;
  locked_until: string | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  csrf_token: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface AuthenticatedSession {
  user: AuthUser;
  sessionId: string;
  csrfToken: string;
}

const LOCK_AFTER_FAILURES = 10;
const LOCK_MINUTES = 15;

export function validatePasswordStrength(password: string): void {
  if (typeof password !== 'string' || password.length < 12) {
    throw badRequest('password must be at least 12 characters');
  }
  if (password.length > 200) throw badRequest('password is too long');
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    throw badRequest('password must contain letters and numbers');
  }
}

export class AuthService {
  private readonly loginByAccount = new RateLimiter(10, 15 * 60_000);
  private readonly loginByIp = new RateLimiter(50, 15 * 60_000);

  private readonly db: Db;
  private readonly config: Config;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
  }

  login(
    email: string,
    password: string,
    actor: Actor,
    userAgent: string | undefined,
  ): { token: string; session: AuthenticatedSession } {
    const ip = actor.ip ?? 'unknown';
    const normalized = email.trim().toLowerCase();
    if (!this.loginByIp.take(ip) || !this.loginByAccount.take(`${ip}|${normalized}`)) {
      writeAudit(this.db, actor, {
        action: 'auth.login',
        outcome: 'denied',
        details: { email: normalized, reason: 'rate_limited' },
      });
      throw tooManyRequests('Too many sign-in attempts. Try again in 15 minutes.');
    }
    const user = this.db.get<UserRow>('SELECT * FROM users WHERE email = ?', normalized);
    if (!user) {
      verifyPassword(password, dummyPasswordHash());
      writeAudit(this.db, actor, {
        action: 'auth.login',
        outcome: 'failure',
        details: { email: normalized, reason: 'unknown_user' },
      });
      throw unauthorized('Email or password is incorrect');
    }
    const now = nowIso();
    if (user.locked_until && user.locked_until > now) {
      writeAudit(
        this.db,
        { ...actor, id: user.id },
        {
          action: 'auth.login',
          outcome: 'denied',
          entityType: 'user',
          entityId: user.id,
          details: { reason: 'locked' },
        },
      );
      throw new AppError(
        423,
        'account_locked',
        'This account is temporarily locked after repeated failed sign-ins',
      );
    }
    if (!verifyPassword(password, user.password_hash)) {
      const failures = user.failed_logins + 1;
      const lockedUntil = failures >= LOCK_AFTER_FAILURES ? addMinutes(now, LOCK_MINUTES) : null;
      this.db.run(
        'UPDATE users SET failed_logins = ?, locked_until = ?, updated_at = ? WHERE id = ?',
        lockedUntil ? 0 : failures,
        lockedUntil,
        now,
        user.id,
      );
      writeAudit(
        this.db,
        { ...actor, id: user.id },
        {
          action: 'auth.login',
          outcome: 'failure',
          entityType: 'user',
          entityId: user.id,
          details: { reason: 'bad_password', locked: Boolean(lockedUntil) },
        },
      );
      throw unauthorized('Email or password is incorrect');
    }
    if (user.status !== 'active') {
      writeAudit(
        this.db,
        { ...actor, id: user.id },
        {
          action: 'auth.login',
          outcome: 'denied',
          entityType: 'user',
          entityId: user.id,
          details: { reason: 'suspended' },
        },
      );
      throw new AppError(403, 'account_suspended', 'This account is suspended');
    }
    const token = randomToken();
    const session: SessionRow = {
      id: newId(),
      user_id: user.id,
      csrf_token: randomToken(24),
      created_at: now,
      last_seen_at: now,
      expires_at: addMinutes(now, this.config.sessionIdleMinutes),
      revoked_at: null,
    };
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO sessions (id, token_hash, user_id, csrf_token, ip, user_agent, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        session.id,
        sha256(token),
        user.id,
        session.csrf_token,
        ip,
        userAgent?.slice(0, 300) ?? null,
        now,
        now,
        session.expires_at,
      );
      this.db.run(
        'UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?',
        now,
        now,
        user.id,
      );
      writeAudit(
        this.db,
        { ...actor, id: user.id },
        { action: 'auth.login', entityType: 'user', entityId: user.id },
      );
    });
    this.loginByAccount.reset(`${ip}|${normalized}`);
    return {
      token,
      session: { user: toAuthUser(user), sessionId: session.id, csrfToken: session.csrf_token },
    };
  }

  authenticate(token: string | undefined): AuthenticatedSession | null {
    if (!token || token.length > 200) return null;
    const row = this.db.get<SessionRow & UserRow & { session_id: string }>(
      `SELECT s.id AS session_id, s.csrf_token, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at,
              u.id, u.email, u.display_name, u.status, u.is_super_admin
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
      sha256(token),
    );
    if (!row || row.revoked_at || row.status !== 'active') return null;
    const now = Date.now();
    const absoluteEnd = Date.parse(row.created_at) + this.config.sessionAbsoluteHours * 3_600_000;
    if (Date.parse(row.expires_at) <= now || absoluteEnd <= now) return null;
    if (now - Date.parse(row.last_seen_at) > 60_000) {
      const iso = new Date(now).toISOString();
      this.db.run(
        'UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?',
        iso,
        addMinutes(iso, this.config.sessionIdleMinutes),
        row.session_id,
      );
    }
    return { user: toAuthUser(row), sessionId: row.session_id, csrfToken: row.csrf_token };
  }

  logout(sessionId: string, actor: Actor): void {
    this.db.run(
      'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      nowIso(),
      sessionId,
    );
    writeAudit(this.db, actor, { action: 'auth.logout', entityType: 'session', entityId: sessionId });
  }

  revokeAllSessions(userId: string): void {
    this.db.run(
      'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      nowIso(),
      userId,
    );
  }

  changePassword(userId: string, current: string, next: string, keepSessionId: string, actor: Actor): void {
    const user = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    if (!user || !verifyPassword(current, user.password_hash))
      throw unauthorized('Current password is incorrect');
    validatePasswordStrength(next);
    const now = nowIso();
    this.db.tx(() => {
      this.db.run(
        'UPDATE users SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?',
        hashPassword(next),
        now,
        now,
        userId,
      );
      this.db.run(
        'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL',
        now,
        userId,
        keepSessionId,
      );
      writeAudit(this.db, actor, { action: 'auth.password_changed', entityType: 'user', entityId: userId });
    });
  }

  /** Deletes long-expired sessions. Run by the worker. */
  purgeSessions(): number {
    const cutoff = addMinutes(nowIso(), -7 * 24 * 60);
    return this.db.run('DELETE FROM sessions WHERE expires_at < ? OR revoked_at < ?', cutoff, cutoff).changes;
  }
}

function toAuthUser(row: Pick<UserRow, 'id' | 'email' | 'display_name' | 'is_super_admin'>): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    isSuperAdmin: row.is_super_admin === 1,
  };
}
