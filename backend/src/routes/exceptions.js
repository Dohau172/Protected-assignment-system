import { CONFIG } from '../config.js';
import { ApiError, makeId, readJsonBody, sendJson } from '../utils/http.js';
import {
  hasSubPermission,
  isLecturerOfClass,
  requireAuth,
  requireRole,
} from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';
import { sweepExpiredExceptions } from '../services/viewerState.js';

export function registerExceptionRoutes(router, db) {
  // GET /api/v1/exceptions
  router.get('/api/v1/exceptions', ({ req, res }) => {
    const user = requireAuth(req, db);
    sweepExpiredExceptions(db);

    let rows = [];
    if (user.role === 'Admin') {
      rows = db.prepare(`
        SELECT e.*, s.fullName AS studentName, a.title AS assignmentTitle, c.code AS classCode
        FROM exceptions e
        INNER JOIN users s ON s.id = e.studentId
        INNER JOIN assignments a ON a.id = e.assignmentId
        INNER JOIN classes c ON c.id = e.classId
        ORDER BY e.createdAt DESC
      `).all();
    } else if (user.role === 'Lecturer') {
      rows = db.prepare(`
        SELECT e.*, s.fullName AS studentName, a.title AS assignmentTitle, c.code AS classCode
        FROM exceptions e
        INNER JOIN users s ON s.id = e.studentId
        INNER JOIN assignments a ON a.id = e.assignmentId
        INNER JOIN classes c ON c.id = e.classId
        LEFT JOIN class_members cm ON cm.classId = c.id AND cm.userId = ? AND cm.memberRole = 'Lecturer'
        WHERE c.lecturerId = ? OR cm.userId IS NOT NULL
        ORDER BY e.createdAt DESC
      `).all(user.id, user.id);
    } else {
      throw new ApiError(403, 'FORBIDDEN', 'Sinh viên không có quyền xem danh sách yêu cầu ngoại lệ.');
    }

    sendJson(res, 200, {
      thresholdMinutes: CONFIG.EXCEPTION_ESCALATION_THRESHOLD_MINUTES,
      items: rows.map((r) => ({ ...r, requiresEscalation: Boolean(r.requiresEscalation) })),
    });
  });

  // POST /api/v1/exceptions (Bước 1–2: GV tạo yêu cầu; tự động kiểm tra ngưỡng 15 phút)
  router.post('/api/v1/exceptions', async ({ req, res, requestId }) => {
    const user = requireAuth(req, db);
    requireRole(user, ['Lecturer'], db, { resource: 'exceptions', requestId });

    const body = await readJsonBody(req);
    const studentId = String(body.studentId || '').trim();
    const assignmentId = String(body.assignmentId || '').trim();
    const scope = String(body.scope || 'EXTEND_DEADLINE').toUpperCase();
    const reason = String(body.reason || '').trim();
    const errorSummary = String(body.errorSummary || '').trim();
    const requestedExtraMinutes = Number(body.requestedExtraMinutes || 0);

    if (!studentId || !assignmentId || !reason) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Cần nhập studentId, assignmentId và reason.');
    }
    const asg = db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');
    if (!isLecturerOfClass(db, user.id, asg.classId)) {
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không phụ trách lớp học của bài tập này.');
    }

    // Bước 2: Kiểm tra ngưỡng mặc định 15 phút
    const requiresEscalation = requestedExtraMinutes > CONFIG.EXCEPTION_ESCALATION_THRESHOLD_MINUTES;
    const status = requiresEscalation ? 'PENDING_ESCALATION' : 'PENDING_ADMIN';
    const id = makeId('exc');
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO exceptions (
        id, studentId, assignmentId, classId, requestedBy, errorSummary, reason,
        scope, requestedExtraMinutes, requiresEscalation, status, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, studentId, assignmentId, asg.classId, user.id, errorSummary, reason,
      scope, requestedExtraMinutes, requiresEscalation ? 1 : 0, status, now, now
    );

    writeAuditLog(db, {
      event: 'EXCEPTION_REQUESTED',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId,
      resource: `exception:${id}`,
      scope,
      reason,
      outcome: status,
      metadata: {
        exceptionId: id,
        studentId,
        extraMinutes: requestedExtraMinutes,
        thresholdMinutes: CONFIG.EXCEPTION_ESCALATION_THRESHOLD_MINUTES,
        requiresEscalation,
      },
      requestId,
    });

    sendJson(res, 201, {
      id,
      studentId,
      assignmentId,
      classId: asg.classId,
      scope,
      reason,
      requestedExtraMinutes,
      requiresEscalation,
      status,
      thresholdMinutes: CONFIG.EXCEPTION_ESCALATION_THRESHOLD_MINUTES,
    });
  });

  // POST /api/v1/exceptions/:id/approve (Bước 3: vượt ngưỡng 15 phút yêu cầu canApproveEscalation)
  router.post('/api/v1/exceptions/:id/approve', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    requireRole(user, ['Admin'], db, { resource: `exception:${params.id}/approve`, requestId });

    const exc = db.prepare('SELECT * FROM exceptions WHERE id = ?').get(params.id);
    if (!exc) throw new ApiError(404, 'EXCEPTION_NOT_FOUND', 'Không tìm thấy yêu cầu ngoại lệ.');
    if (!['PENDING_ADMIN', 'PENDING_ESCALATION'].includes(exc.status)) {
      throw new ApiError(409, 'INVALID_STATE', `Yêu cầu đang ở trạng thái ${exc.status}.`);
    }
    if (exc.requestedBy === user.id) {
      throw new ApiError(403, 'SELF_APPROVAL_NOT_ALLOWED', 'Không được tự phê duyệt yêu cầu do chính mình tạo.');
    }
    if (Boolean(exc.requiresEscalation) && !hasSubPermission(user, 'canApproveEscalation')) {
      throw new ApiError(
        422,
        'APPROVAL_LEVEL_REQUIRED',
        `Yêu cầu cộng ${exc.requestedExtraMinutes} phút (> ngưỡng ${CONFIG.EXCEPTION_ESCALATION_THRESHOLD_MINUTES} phút) cần Admin có quyền phụ canApproveEscalation.`
      );
    }

    const body = await readJsonBody(req);
    const decisionReason = String(body.reason || 'Đồng ý phê duyệt ngoại lệ').trim();
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE exceptions
      SET status = 'APPROVED', approverId = ?, decisionReason = ?, decidedAt = ?, updatedAt = ?
      WHERE id = ?
    `).run(user.id, decisionReason, now, now, exc.id);

    writeAuditLog(db, {
      event: 'EXCEPTION_APPROVED',
      actorId: user.id,
      role: user.role,
      classId: exc.classId,
      assignmentId: exc.assignmentId,
      resource: `exception:${exc.id}`,
      scope: exc.scope,
      reason: decisionReason,
      outcome: 'APPROVED',
      metadata: {
        exceptionId: exc.id,
        studentId: exc.studentId,
        approverId: user.id,
        extraMinutes: exc.requestedExtraMinutes,
      },
      requestId,
    });

    sendJson(res, 200, {
      id: exc.id,
      status: 'APPROVED',
      approverId: user.id,
      decisionReason,
      decidedAt: now,
    });
  });

  // POST /api/v1/exceptions/:id/reject (Bước 3)
  router.post('/api/v1/exceptions/:id/reject', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    requireRole(user, ['Admin'], db, { resource: `exception:${params.id}/reject`, requestId });

    const exc = db.prepare('SELECT * FROM exceptions WHERE id = ?').get(params.id);
    if (!exc) throw new ApiError(404, 'EXCEPTION_NOT_FOUND', 'Không tìm thấy yêu cầu ngoại lệ.');
    if (!['PENDING_ADMIN', 'PENDING_ESCALATION'].includes(exc.status)) {
      throw new ApiError(409, 'INVALID_STATE', `Yêu cầu đang ở trạng thái ${exc.status}.`);
    }

    const body = await readJsonBody(req);
    const reason = String(body.reason || '').trim();
    if (!reason) throw new ApiError(400, 'VALIDATION_ERROR', 'Vui lòng nhập lý do từ chối.');

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE exceptions
      SET status = 'REJECTED', approverId = ?, decisionReason = ?, decidedAt = ?, updatedAt = ?
      WHERE id = ?
    `).run(user.id, reason, now, now, exc.id);

    writeAuditLog(db, {
      event: 'EXCEPTION_REJECTED',
      actorId: user.id,
      role: user.role,
      classId: exc.classId,
      assignmentId: exc.assignmentId,
      resource: `exception:${exc.id}`,
      reason,
      outcome: 'REJECTED',
      metadata: { exceptionId: exc.id, studentId: exc.studentId, approverId: user.id },
      requestId,
    });

    sendJson(res, 200, { id: exc.id, status: 'REJECTED', approverId: user.id, decisionReason: reason });
  });

  // POST /api/v1/exceptions/:id/apply (Bước 4–5: GV áp dụng ngoại lệ đã duyệt, đặt expiresAt)
  router.post('/api/v1/exceptions/:id/apply', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    requireRole(user, ['Lecturer'], db, { resource: `exception:${params.id}/apply`, requestId });

    const exc = db.prepare('SELECT * FROM exceptions WHERE id = ?').get(params.id);
    if (!exc) throw new ApiError(404, 'EXCEPTION_NOT_FOUND', 'Không tìm thấy yêu cầu ngoại lệ.');
    if (!isLecturerOfClass(db, user.id, exc.classId)) {
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không phụ trách lớp học này.');
    }
    if (exc.status !== 'APPROVED') {
      throw new ApiError(409, 'INVALID_STATE', 'Chỉ có thể áp dụng ngoại lệ ở trạng thái APPROVED.');
    }

    const body = await readJsonBody(req);
    const validHours = Math.max(1, Number(body.validHours || 24));
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = body.expiresAt
      ? new Date(body.expiresAt).toISOString()
      : new Date(nowMs + validHours * 3600 * 1000).toISOString();

    db.prepare(`
      UPDATE exceptions
      SET status = 'APPLIED', appliedBy = ?, appliedAt = ?, expiresAt = ?, updatedAt = ?
      WHERE id = ?
    `).run(user.id, nowIso, expiresAt, nowIso, exc.id);

    writeAuditLog(db, {
      event: 'EXCEPTION_APPLIED',
      actorId: user.id,
      role: user.role,
      classId: exc.classId,
      assignmentId: exc.assignmentId,
      resource: `exception:${exc.id}`,
      scope: exc.scope,
      outcome: 'APPLIED',
      metadata: {
        exceptionId: exc.id,
        studentId: exc.studentId,
        extraMinutes: exc.requestedExtraMinutes,
        expiresAt,
      },
      requestId,
    });

    sendJson(res, 200, {
      id: exc.id,
      status: 'APPLIED',
      appliedBy: user.id,
      appliedAt: nowIso,
      expiresAt,
      extraMinutes: exc.requestedExtraMinutes,
    });
  });
}
