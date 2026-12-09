import { hashPassword } from '../../platform/crypto.ts';
import { badRequest, conflict, forbidden } from '../../platform/errors.ts';
import { parseCookies, serializeCookie, type AuthUser, type Router } from '../../platform/http.ts';
import { newId, nowIso } from '../../platform/util.ts';
import { parse, v } from '../../platform/validate.ts';
import { writeAudit } from '../audit/audit.ts';
import { actorOf, mustGet, userOf, type Services } from '../shared.ts';
import { validatePasswordStrength } from './auth.ts';
import type { Target } from './authz.ts';
import { isRole, PERMISSIONS, ROLES, type ScopeType } from './permissions.ts';

export const SESSION_COOKIE = 'ueop_session';

const SCOPE_TABLE: Record<ScopeType, string> = {
  organization: 'organizations',
  business: 'businesses',
  warehouse: 'warehouses',
};

function targetFor(scopeType: ScopeType, scopeId: string): Target {
  if (scopeType === 'organization') return { organizationId: scopeId };
  if (scopeType === 'business') return { businessId: scopeId };
  return { warehouseId: scopeId };
}

function scopeName(s: Services, scopeType: ScopeType, scopeId: string): string {
  return (
    s.db.get<{ name: string }>(`SELECT name FROM ${SCOPE_TABLE[scopeType]} WHERE id = ?`, scopeId)?.name ??
    scopeId
  );
}

/** Stops privilege escalation: you can only grant a role whose every permission you already hold there. */
function assertCanGrant(
  s: Services,
  granter: AuthUser,
  role: string,
  scopeType: ScopeType,
  scopeId: string,
): void {
  if (!isRole(role)) throw badRequest(`Unknown role ${role}`);
  const definition = ROLES[role];
  if (!(definition.scopes as readonly string[]).includes(scopeType)) {
    throw badRequest(`${definition.label} can only be granted at ${definition.scopes.join(' or ')} scope`);
  }
  mustGet(s.db, 'Scope', `SELECT id FROM ${SCOPE_TABLE[scopeType]} WHERE id = ?`, scopeId);
  if (granter.isSuperAdmin) return;
  const target = targetFor(scopeType, scopeId);
  if (!s.authz.can(granter, 'users.manage', target)) throw forbidden('You cannot manage users in that scope');
  for (const permission of definition.permissions) {
    if (!s.authz.can(granter, permission, target)) {
      throw forbidden(
        `You cannot grant ${definition.label}: it includes ${permission}, which you do not hold there`,
      );
    }
  }
}

export function registerIdentityRoutes(r: Router, s: Services): void {
  const { db, auth, authz, config } = s;
  const secureCookie = config.env === 'production' || config.env === 'staging';

  r.post(
    '/api/v1/auth/login',
    (ctx) => {
      const input = parse(
        v.object({ email: v.string({ max: 254 }), password: v.string({ max: 200, trim: false }) }),
        ctx.body,
      );
      const { token, session } = auth.login(
        input.email,
        input.password,
        actorOf(ctx),
        ctx.req.headers['user-agent'],
      );
      ctx.headers['Set-Cookie'] = serializeCookie(SESSION_COOKIE, token, {
        secure: secureCookie,
        maxAgeSeconds: config.sessionAbsoluteHours * 3600,
      });
      return { user: session.user, csrfToken: session.csrfToken };
    },
    { auth: 'public', csrf: false },
  );

  r.post('/api/v1/auth/logout', (ctx) => {
    if (ctx.sessionId) auth.logout(ctx.sessionId, actorOf(ctx));
    ctx.headers['Set-Cookie'] = serializeCookie(SESSION_COOKIE, '', {
      secure: secureCookie,
      maxAgeSeconds: 0,
    });
    return { ok: true };
  });

  function describe(user: AuthUser, csrfToken: string | null) {
    const assignments = authz.assignments(user.id).map((a) => ({
      id: a.id,
      role: a.role,
      roleLabel: isRole(a.role) ? ROLES[a.role].label : a.role,
      scopeType: a.scope_type,
      scopeId: a.scope_id,
      scopeName: scopeName(s, a.scope_type, a.scope_id),
    }));
    const permissions = user.isSuperAdmin
      ? [...PERMISSIONS]
      : PERMISSIONS.filter((p) =>
          assignments.some(
            (a) => isRole(a.role) && (ROLES[a.role].permissions as readonly string[]).includes(p),
          ),
        );
    return { user, csrfToken, assignments, permissions };
  }

  r.get('/api/v1/auth/me', (ctx) => describe(userOf(ctx), ctx.csrfToken));

  // Lets the web admin check for a session without a 401 when nobody is signed in.
  r.get(
    '/api/v1/auth/session',
    (ctx) => {
      const session = auth.authenticate(parseCookies(ctx.req.headers.cookie)[SESSION_COOKIE]);
      return session
        ? { authenticated: true, ...describe(session.user, session.csrfToken) }
        : { authenticated: false };
    },
    { auth: 'public' },
  );

  r.post('/api/v1/auth/password', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        currentPassword: v.string({ max: 200, trim: false }),
        newPassword: v.string({ max: 200, trim: false }),
      }),
      ctx.body,
    );
    auth.changePassword(user.id, input.currentPassword, input.newPassword, ctx.sessionId!, actorOf(ctx));
    return { ok: true };
  });

  r.get('/api/v1/roles', () => ({
    items: Object.entries(ROLES).map(([name, role]) => ({ name, ...role })),
    permissions: PERMISSIONS,
  }));

  r.get('/api/v1/users', (ctx) => {
    const user = userOf(ctx);
    let rows: Array<Record<string, unknown> & { id: string }>;
    const columns =
      'u.id, u.email, u.display_name, u.status, u.is_super_admin, u.last_login_at, u.created_at';
    if (user.isSuperAdmin) {
      rows = db.all(`SELECT ${columns} FROM users u ORDER BY u.display_name`);
    } else {
      const scope = authz.scope(user, 'users.read');
      const ids = [...scope.organizationIds, ...scope.businessIds, ...scope.warehouseIds];
      if (!ids.length) return { items: [] };
      rows = db.all(
        `SELECT DISTINCT ${columns} FROM users u JOIN role_assignments ra ON ra.user_id = u.id
          WHERE ra.scope_id IN (${ids.map(() => '?').join(',')}) ORDER BY u.display_name`,
        ...ids,
      );
    }
    for (const row of rows) {
      row.roles = authz.assignments(row.id).map((a) => ({
        id: a.id,
        role: a.role,
        scopeType: a.scope_type,
        scopeId: a.scope_id,
        scopeName: scopeName(s, a.scope_type, a.scope_id),
      }));
    }
    return { items: rows };
  });

  r.post('/api/v1/users', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        email: v.email(),
        displayName: v.string({ max: 120 }),
        password: v.string({ max: 200, trim: false }),
        role: v.string({ max: 60 }),
        scopeType: v.oneOf(['organization', 'business', 'warehouse'] as const),
        scopeId: v.string(),
      }),
      ctx.body,
    );
    validatePasswordStrength(input.password);
    assertCanGrant(s, user, input.role, input.scopeType, input.scopeId);
    if (db.get('SELECT 1 FROM users WHERE email = ?', input.email)) {
      throw conflict('duplicate_email', 'A user with this email already exists');
    }
    const id = newId();
    const now = nowIso();
    db.tx(() => {
      db.run(
        `INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.email,
        input.displayName,
        hashPassword(input.password),
        now,
        now,
        now,
      );
      db.run(
        `INSERT INTO role_assignments (id, user_id, role, scope_type, scope_id, granted_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        newId(),
        id,
        input.role,
        input.scopeType,
        input.scopeId,
        user.id,
        now,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'user.created',
        entityType: 'user',
        entityId: id,
        ...targetFor(input.scopeType, input.scopeId),
        details: { email: input.email, role: input.role, scopeType: input.scopeType, scopeId: input.scopeId },
      });
    });
    ctx.status = 201;
    return db.get('SELECT id, email, display_name, status, created_at FROM users WHERE id = ?', id);
  });

  r.post('/api/v1/users/:id/roles', (ctx) => {
    const user = userOf(ctx);
    const target = mustGet<{ id: string }>(db, 'User', 'SELECT id FROM users WHERE id = ?', ctx.params.id!);
    const input = parse(
      v.object({
        role: v.string({ max: 60 }),
        scopeType: v.oneOf(['organization', 'business', 'warehouse'] as const),
        scopeId: v.string(),
      }),
      ctx.body,
    );
    assertCanGrant(s, user, input.role, input.scopeType, input.scopeId);
    if (
      db.get(
        'SELECT 1 FROM role_assignments WHERE user_id = ? AND role = ? AND scope_type = ? AND scope_id = ?',
        target.id,
        input.role,
        input.scopeType,
        input.scopeId,
      )
    ) {
      throw conflict('duplicate_assignment', 'The user already has this role in this scope');
    }
    const id = newId();
    db.tx(() => {
      db.run(
        `INSERT INTO role_assignments (id, user_id, role, scope_type, scope_id, granted_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        target.id,
        input.role,
        input.scopeType,
        input.scopeId,
        user.id,
        nowIso(),
      );
      writeAudit(db, actorOf(ctx), {
        action: 'user.role_granted',
        entityType: 'user',
        entityId: target.id,
        ...targetFor(input.scopeType, input.scopeId),
        details: input,
      });
    });
    ctx.status = 201;
    return { id };
  });

  r.delete('/api/v1/users/:id/roles/:assignmentId', (ctx) => {
    const user = userOf(ctx);
    const assignment = mustGet<{
      id: string;
      user_id: string;
      role: string;
      scope_type: ScopeType;
      scope_id: string;
    }>(
      db,
      'Role assignment',
      'SELECT * FROM role_assignments WHERE id = ? AND user_id = ?',
      ctx.params.assignmentId!,
      ctx.params.id!,
    );
    authz.require(user, actorOf(ctx), 'users.manage', targetFor(assignment.scope_type, assignment.scope_id));
    db.tx(() => {
      db.run('DELETE FROM role_assignments WHERE id = ?', assignment.id);
      writeAudit(db, actorOf(ctx), {
        action: 'user.role_revoked',
        entityType: 'user',
        entityId: assignment.user_id,
        ...targetFor(assignment.scope_type, assignment.scope_id),
        details: { role: assignment.role },
      });
    });
    return { ok: true };
  });

  r.patch('/api/v1/users/:id', (ctx) => {
    const user = userOf(ctx);
    const target = mustGet<{ id: string; is_super_admin: number }>(
      db,
      'User',
      'SELECT id, is_super_admin FROM users WHERE id = ?',
      ctx.params.id!,
    );
    const input = parse(
      v.object({
        status: v.optional(v.oneOf(['active', 'suspended'] as const)),
        displayName: v.optional(v.string({ max: 120 })),
      }),
      ctx.body,
    );
    if (target.id === user.id && input.status === 'suspended')
      throw badRequest('You cannot suspend yourself');
    if (!user.isSuperAdmin) {
      if (target.is_super_admin) throw forbidden();
      const scopes = authz.assignments(target.id);
      if (!scopes.length) throw forbidden();
      for (const a of scopes)
        authz.require(user, actorOf(ctx), 'users.manage', targetFor(a.scope_type, a.scope_id));
    }
    db.tx(() => {
      db.run(
        'UPDATE users SET status = COALESCE(?, status), display_name = COALESCE(?, display_name), updated_at = ? WHERE id = ?',
        input.status,
        input.displayName,
        nowIso(),
        target.id,
      );
      if (input.status === 'suspended') auth.revokeAllSessions(target.id);
      writeAudit(db, actorOf(ctx), {
        action: 'user.updated',
        entityType: 'user',
        entityId: target.id,
        details: input,
      });
    });
    return { ok: true };
  });
}
