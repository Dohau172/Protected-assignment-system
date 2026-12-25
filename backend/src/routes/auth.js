import crypto from 'node:crypto';
import { CONFIG } from '../config.js';
import { ApiError, readJsonBody, sendJson } from '../utils/http.js';
import { signJwt, verifyPassword } from '../utils/jwt.js';
import { formatUserPublic, requireAuth } from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';

export function registerAuthRoutes(router, db) {
  // POST /api/v1/auth/login
  router.post('/api/v1/auth/login', async ({ req, res, requestId }) => {
    const body = await readJsonBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!email || !password) {
      throw new ApiError(400, 'INVALID_CREDENTIALS', 'Vui lòng nhập email và mật khẩu.');
    }

    const row = db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email);
    if (!row || !row.isActive || !verifyPassword(password, row.passwordHash)) {
      writeAuditLog(db, {
        event: 'AUTH_LOGIN',
        actorId: row?.id || null,
        role: row?.role || null,
        resource: `user:${email}`,
        outcome: 'FAILED',
        reason: 'Sai thông tin đăng nhập hoặc tài khoản bị khóa',
        requestId,
      });
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng.');
    }

    const user = formatUserPublic(row);
    const accessToken = signJwt(
      { sub: user.id, role: user.role, subPermissions: user.subPermissions },
      CONFIG.ACCESS_TOKEN_TTL_SECONDS
    );
    const refreshToken = `rt_${crypto.randomBytes(24).toString('hex')}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + CONFIG.REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString();

    db.prepare(
      'INSERT INTO refresh_tokens (token, userId, expiresAt, revoked, createdAt) VALUES (?, ?, ?, 0, ?)'
    ).run(refreshToken, user.id, expiresAt, now.toISOString());

    writeAuditLog(db, {
      event: 'AUTH_LOGIN',
      actorId: user.id,
      role: user.role,
      resource: `user:${user.id}`,
      outcome: 'SUCCESS',
      requestId,
    });

    sendJson(res, 200, {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: CONFIG.ACCESS_TOKEN_TTL_SECONDS,
      user,
    });
  });

  // POST /api/v1/auth/refresh
  router.post('/api/v1/auth/refresh', async ({ req, res }) => {
    const body = await readJsonBody(req);
    const refreshToken = String(body.refreshToken || '');
    if (!refreshToken) {
      throw new ApiError(401, 'INVALID_REFRESH_TOKEN', 'Thiếu refresh token.');
    }

    const rtRow = db.prepare('SELECT * FROM refresh_tokens WHERE token = ?').get(refreshToken);
    if (!rtRow || rtRow.revoked || new Date(rtRow.expiresAt).getTime() < Date.now()) {
      throw new ApiError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token không hợp lệ hoặc đã thu hồi.');
    }

    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(rtRow.userId);
    if (!userRow || !userRow.isActive) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Tài khoản không khả dụng.');
    }

    const user = formatUserPublic(userRow);
    const accessToken = signJwt(
      { sub: user.id, role: user.role, subPermissions: user.subPermissions },
      CONFIG.ACCESS_TOKEN_TTL_SECONDS
    );

    sendJson(res, 200, {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: CONFIG.ACCESS_TOKEN_TTL_SECONDS,
    });
  });

  // POST /api/v1/auth/logout
  router.post('/api/v1/auth/logout', async ({ req, res, requestId }) => {
    const body = await readJsonBody(req);
    let user = null;
    try {
      user = requireAuth(req, db);
    } catch {
      // Cho phép logout bằng refreshToken kể cả khi access token đã hết hạn
    }

    if (body.refreshToken) {
      db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE token = ?').run(String(body.refreshToken));
    } else if (user) {
      db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE userId = ?').run(user.id);
    }

    writeAuditLog(db, {
      event: 'AUTH_LOGOUT',
      actorId: user?.id || null,
      role: user?.role || null,
      outcome: 'SUCCESS',
      requestId,
    });

    sendJson(res, 200, { success: true });
  });

  // GET /api/v1/users/me
  router.get('/api/v1/users/me', ({ req, res }) => {
    const user = requireAuth(req, db);
    sendJson(res, 200, user);
  });

  // PATCH /api/v1/users/me (FR-PROFILE-01: chặn tự thay đổi role hoặc subPermissions)
  router.patch('/api/v1/users/me', async ({ req, res, requestId }) => {
    const user = requireAuth(req, db);
    const body = await readJsonBody(req);

    // Ghi nhận nếu user cố tình gửi role hoặc subPermissions
    const attemptedPrivilegeChange =
      'role' in body || 'subPermissions' in body || 'isActive' in body;

    const fullName = body.fullName !== undefined ? String(body.fullName).trim() : user.fullName;
    const phone = body.phone !== undefined ? String(body.phone).trim() : user.phone;
    const department = body.department !== undefined ? String(body.department).trim() : user.department;

    if (!fullName) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Họ tên không được để trống.');
    }

    const updatedAt = new Date().toISOString();
    db.prepare(
      'UPDATE users SET fullName = ?, phone = ?, department = ?, updatedAt = ? WHERE id = ?'
    ).run(fullName, phone, department, updatedAt, user.id);

    const updated = formatUserPublic(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id));

    writeAuditLog(db, {
      event: 'PROFILE_UPDATED',
      actorId: user.id,
      role: user.role,
      resource: `user:${user.id}`,
      outcome: 'SUCCESS',
      metadata: {
        updatedFields: ['fullName', 'phone', 'department'].filter((k) => k in body),
        ignoredPrivilegeFields: attemptedPrivilegeChange,
      },
      requestId,
    });

    sendJson(res, 200, updated);
  });
}
