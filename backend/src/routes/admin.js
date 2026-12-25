import { CONFIG } from '../config.js';
import { ApiError, makeId, readJsonBody, sendJson } from '../utils/http.js';
import { hashPassword } from '../utils/jwt.js';
import {
  formatUserPublic,
  hasSubPermission,
  requireAuth,
  requireRole,
} from '../middleware/auth.js';
import { listAuditLogs, writeAuditLog } from '../services/audit.js';

export function registerAdminRoutes(router, db) {
  // GET /api/v1/admin/users
  router.get('/api/v1/admin/users', async ({ req, res, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: 'admin/users', requestId });
    const rows = await db.all('SELECT * FROM users ORDER BY role ASC, fullName ASC');
    sendJson(res, 200, { items: rows.map(formatUserPublic) });
  });

  // POST /api/v1/admin/users
  router.post('/api/v1/admin/users', async ({ req, res, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: 'admin/users', requestId });

    const body = await readJsonBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const fullName = String(body.fullName || '').trim();
    const role = String(body.role || 'Student');
    const password = String(body.password || 'Demo@123');
    const subPermissions = Array.isArray(body.subPermissions)
      ? body.subPermissions.filter((p) => CONFIG.SUB_PERMISSIONS.includes(p))
      : [];

    if (!email || !fullName || !CONFIG.ROLES.includes(role)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Dữ liệu email, fullName hoặc role không hợp lệ.');
    }

    const id = makeId('usr');
    const now = new Date().toISOString();
    try {
      await db.run(
        `INSERT INTO users (id, email, passwordHash, fullName, role, subPermissions, department, studentCode, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, email, hashPassword(password), fullName, role,
          JSON.stringify(role === 'Admin' ? subPermissions : []),
          String(body.department || ''), String(body.studentCode || ''), now, now,
        ]
      );
    } catch {
      throw new ApiError(409, 'EMAIL_EXISTS', `Email ${email} đã tồn tại.`);
    }

    await writeAuditLog(db, {
      event: 'USER_CREATED',
      actorId: user.id,
      role: user.role,
      resource: `user:${id}`,
      outcome: 'SUCCESS',
      metadata: { email, role, subPermissions },
      requestId,
    });

    sendJson(res, 201, formatUserPublic(await db.get('SELECT * FROM users WHERE id = ?', [id])));
  });

  // GET /api/v1/admin/academic-access-requests
  router.get('/api/v1/admin/academic-access-requests', async ({ req, res, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: 'admin/academic-access-requests', requestId });

    const rows = await db.all(`
      SELECT r.*, u.fullName AS requesterName, a.fullName AS approverName
      FROM academic_access_requests r
      LEFT JOIN users u ON u.id = r.requesterId
      LEFT JOIN users a ON a.id = r.approverId
      ORDER BY r.createdAt DESC
    `);
    sendJson(res, 200, { items: rows });
  });

  // POST /api/v1/admin/academic-access-requests
  router.post('/api/v1/admin/academic-access-requests', async ({ req, res, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: 'admin/academic-access-requests', requestId });

    const body = await readJsonBody(req);
    const reason = String(body.reason || '').trim();
    const requestedHours = Math.min(Math.max(Number(body.requestedHours || CONFIG.BREAK_GLASS_DEFAULT_HOURS), 1), 72);

    if (!reason) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Bắt buộc nhập lý do yêu cầu Break-glass.');
    }

    const id = makeId('bg');
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO academic_access_requests (
        id, requesterId, targetClassId, targetAssignmentId, targetSubmissionId,
        reason, requestedHours, status, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
      [
        id, user.id,
        body.targetClassId || null,
        body.targetAssignmentId || null,
        body.targetSubmissionId || null,
        reason, requestedHours, now,
      ]
    );

    await writeAuditLog(db, {
      event: 'ADMIN_BREAK_GLASS_REQUESTED',
      actorId: user.id,
      role: user.role,
      classId: body.targetClassId || null,
      assignmentId: body.targetAssignmentId || null,
      resource: `break_glass:${id}`,
      reason,
      outcome: 'PENDING',
      metadata: { requestedHours },
      requestId,
    });

    sendJson(res, 201, {
      id,
      requesterId: user.id,
      reason,
      requestedHours,
      status: 'PENDING',
      createdAt: now,
    });
  });

  // POST /api/v1/admin/academic-access-requests/:id/approve
  router.post('/api/v1/admin/academic-access-requests/:id/approve', async ({ req, res, params, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: `break_glass:${params.id}/approve`, requestId });

    if (!hasSubPermission(user, 'canApproveBreakGlass')) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        'Cần quyền phụ canApproveBreakGlass để phê duyệt yêu cầu Break-glass.'
      );
    }

    const reqRow = await db.get('SELECT * FROM academic_access_requests WHERE id = ?', [params.id]);
    if (!reqRow) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Không tìm thấy yêu cầu Break-glass.');
    if (reqRow.status !== 'PENDING') {
      throw new ApiError(409, 'INVALID_STATE', `Yêu cầu đang ở trạng thái ${reqRow.status}.`);
    }

    if (reqRow.requesterId === user.id) {
      await writeAuditLog(db, {
        event: 'ADMIN_BREAK_GLASS_SELF_APPROVAL_BLOCKED',
        actorId: user.id,
        role: user.role,
        resource: `break_glass:${reqRow.id}`,
        reason: 'Admin cố tự duyệt yêu cầu Break-glass của chính mình',
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(
        403,
        'SELF_APPROVAL_NOT_ALLOWED',
        'Không được phép tự duyệt yêu cầu Break-glass của chính mình. Cần một Admin khác có quyền canApproveBreakGlass phê duyệt.'
      );
    }

    const body = await readJsonBody(req);
    const decisionReason = String(body.reason || 'Phê duyệt quyền truy cập Break-glass tạm thời').trim();
    const nowMs = Date.now();
    const decidedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + Number(reqRow.requestedHours) * 3600 * 1000).toISOString();

    await db.run(
      `UPDATE academic_access_requests
       SET status = 'APPROVED', approverId = ?, decisionReason = ?, decidedAt = ?, expiresAt = ?
       WHERE id = ?`,
      [user.id, decisionReason, decidedAt, expiresAt, reqRow.id]
    );

    await writeAuditLog(db, {
      event: 'ADMIN_BREAK_GLASS_APPROVED',
      actorId: user.id,
      role: user.role,
      classId: reqRow.targetClassId || null,
      assignmentId: reqRow.targetAssignmentId || null,
      resource: `break_glass:${reqRow.id}`,
      reason: decisionReason,
      outcome: 'APPROVED',
      metadata: {
        accessGrantId: reqRow.id,
        requesterId: reqRow.requesterId,
        approverId: user.id,
        expiresAt,
      },
      requestId,
    });

    sendJson(res, 200, {
      id: reqRow.id,
      status: 'APPROVED',
      requesterId: reqRow.requesterId,
      approverId: user.id,
      decisionReason,
      decidedAt,
      expiresAt,
    });
  });

  // POST /api/v1/admin/academic-access-requests/:id/reject
  router.post('/api/v1/admin/academic-access-requests/:id/reject', async ({ req, res, params, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: `break_glass:${params.id}/reject`, requestId });
    if (!hasSubPermission(user, 'canApproveBreakGlass')) {
      throw new ApiError(403, 'FORBIDDEN', 'Cần quyền phụ canApproveBreakGlass để từ chối Break-glass.');
    }

    const reqRow = await db.get('SELECT * FROM academic_access_requests WHERE id = ?', [params.id]);
    if (!reqRow) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Không tìm thấy yêu cầu Break-glass.');
    if (reqRow.status !== 'PENDING') {
      throw new ApiError(409, 'INVALID_STATE', `Yêu cầu đang ở trạng thái ${reqRow.status}.`);
    }

    const body = await readJsonBody(req);
    const reason = String(body.reason || '').trim();
    if (!reason) throw new ApiError(400, 'VALIDATION_ERROR', 'Cần nhập lý do từ chối.');

    const decidedAt = new Date().toISOString();
    await db.run(
      `UPDATE academic_access_requests
       SET status = 'REJECTED', approverId = ?, decisionReason = ?, decidedAt = ?
       WHERE id = ?`,
      [user.id, reason, decidedAt, reqRow.id]
    );

    await writeAuditLog(db, {
      event: 'ADMIN_BREAK_GLASS_REJECTED',
      actorId: user.id,
      role: user.role,
      resource: `break_glass:${reqRow.id}`,
      reason,
      outcome: 'REJECTED',
      requestId,
    });

    sendJson(res, 200, { id: reqRow.id, status: 'REJECTED', approverId: user.id, decisionReason: reason });
  });

  // GET /api/v1/admin/audit-logs
  router.get('/api/v1/admin/audit-logs', async ({ req, res, query, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: 'admin/audit-logs', requestId });

    const items = await listAuditLogs(db, {
      classId: query.get('classId') || undefined,
      assignmentId: query.get('assignmentId') || undefined,
      actorId: query.get('actorId') || undefined,
      event: query.get('event') || undefined,
      outcome: query.get('outcome') || undefined,
      limit: query.get('limit') || 150,
    });

    sendJson(res, 200, {
      retentionPolicy: {
        onlineMonths: CONFIG.AUDIT_RETENTION_ONLINE_MONTHS,
        archiveYears: CONFIG.AUDIT_RETENTION_ARCHIVE_YEARS,
      },
      items,
    });
  });

  // GET /api/v1/health (Render health check kèm trạng thái dialect DB)
  router.get('/api/v1/health', ({ res }) => {
    sendJson(res, 200, { status: 'ok', version: CONFIG.APP_VERSION, db: db.dialect });
  });

  // GET /api/v1/config/public
  router.get('/api/v1/config/public', ({ res }) => {
    sendJson(res, 200, {
      appVersion: CONFIG.APP_VERSION,
      dbDialect: db.dialect,
      maxTakeoversDefault: CONFIG.MAX_TAKEOVERS_DEFAULT,
      maxTakeoversRange: [CONFIG.MAX_TAKEOVERS_MIN, CONFIG.MAX_TAKEOVERS_MAX],
      uploadGraceWindowSeconds: CONFIG.UPLOAD_GRACE_WINDOW_SECONDS,
      exceptionThresholdMinutes: CONFIG.EXCEPTION_ESCALATION_THRESHOLD_MINUTES,
      breakGlassDefaultHours: CONFIG.BREAK_GLASS_DEFAULT_HOURS,
      maxFileSizeMb: CONFIG.MAX_FILE_SIZE_BYTES / (1024 * 1024),
      maxFilesPerSubmission: CONFIG.MAX_FILES_PER_SUBMISSION,
      maxTotalSubmissionMb: CONFIG.MAX_TOTAL_SUBMISSION_BYTES / (1024 * 1024),
      allowedSubmissionExtensions: CONFIG.ALLOWED_SUBMISSION_EXTENSIONS,
      heartbeatActiveSeconds: CONFIG.HEARTBEAT_ACTIVE_SECONDS,
      heartbeatReconnectingSeconds: CONFIG.HEARTBEAT_RECONNECTING_SECONDS,
    });
  });
}
