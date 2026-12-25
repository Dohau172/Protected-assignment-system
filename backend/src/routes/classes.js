import { ApiError, makeId, readJsonBody, sendJson } from '../utils/http.js';
import {
  isLecturerOfClass,
  isStudentInClass,
  requireAuth,
  requireRole,
} from '../middleware/auth.js';
import { listAuditLogs, writeAuditLog } from '../services/audit.js';

export function registerClassRoutes(router, db) {
  // GET /api/v1/classes
  router.get('/api/v1/classes', ({ req, res }) => {
    const user = requireAuth(req, db);
    let rows = [];

    if (user.role === 'Admin') {
      rows = db.prepare(`
        SELECT c.*, u.fullName AS lecturerName
        FROM classes c
        LEFT JOIN users u ON u.id = c.lecturerId
        ORDER BY c.code ASC
      `).all();
    } else if (user.role === 'Lecturer') {
      rows = db.prepare(`
        SELECT DISTINCT c.*, u.fullName AS lecturerName
        FROM classes c
        LEFT JOIN users u ON u.id = c.lecturerId
        LEFT JOIN class_members cm ON cm.classId = c.id AND cm.userId = ? AND cm.memberRole = 'Lecturer'
        WHERE c.lecturerId = ? OR cm.userId IS NOT NULL
        ORDER BY c.code ASC
      `).all(user.id, user.id);
    } else {
      rows = db.prepare(`
        SELECT c.*, u.fullName AS lecturerName
        FROM classes c
        INNER JOIN class_members cm ON cm.classId = c.id AND cm.userId = ? AND cm.memberRole = 'Student'
        LEFT JOIN users u ON u.id = c.lecturerId
        ORDER BY c.code ASC
      `).all(user.id);
    }

    const withCounts = rows.map((cls) => {
      const studentCount = db
        .prepare("SELECT COUNT(*) AS cnt FROM class_members WHERE classId = ? AND memberRole = 'Student'")
        .get(cls.id).cnt;
      const assignmentCount = db
        .prepare('SELECT COUNT(*) AS cnt FROM assignments WHERE classId = ?')
        .get(cls.id).cnt;
      return { ...cls, studentCount, assignmentCount };
    });

    sendJson(res, 200, { items: withCounts });
  });

  // GET /api/v1/classes/:id
  router.get('/api/v1/classes/:id', ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const cls = db.prepare(`
      SELECT c.*, u.fullName AS lecturerName
      FROM classes c
      LEFT JOIN users u ON u.id = c.lecturerId
      WHERE c.id = ?
    `).get(params.id);

    if (!cls) throw new ApiError(404, 'CLASS_NOT_FOUND', 'Không tìm thấy lớp học.');

    const allowed =
      user.role === 'Admin' ||
      (user.role === 'Lecturer' && isLecturerOfClass(db, user.id, cls.id)) ||
      (user.role === 'Student' && isStudentInClass(db, user.id, cls.id));

    if (!allowed) {
      writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: cls.id,
        resource: `class:${cls.id}`,
        reason: 'Truy cập trái phép lớp không được phân công/tham gia',
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không có quyền xem lớp học này.');
    }

    const members = db.prepare(`
      SELECT u.id, u.email, u.fullName, u.studentCode, cm.memberRole, cm.joinedAt
      FROM class_members cm
      INNER JOIN users u ON u.id = cm.userId
      WHERE cm.classId = ?
      ORDER BY cm.memberRole DESC, u.fullName ASC
    `).all(cls.id);

    sendJson(res, 200, { ...cls, members });
  });

  // POST /api/v1/classes (Admin tạo lớp và phân công giảng viên)
  router.post('/api/v1/classes', async ({ req, res, requestId }) => {
    const user = requireAuth(req, db);
    requireRole(user, ['Admin'], db, { resource: 'classes', requestId });

    const body = await readJsonBody(req);
    const code = String(body.code || '').trim().toUpperCase();
    const name = String(body.name || '').trim();
    const term = String(body.term || '2026-HK1').trim();
    const lecturerId = String(body.lecturerId || '').trim();

    if (!code || !name || !lecturerId) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Cần nhập code, name và lecturerId.');
    }

    const lecturer = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'Lecturer'").get(lecturerId);
    if (!lecturer) {
      throw new ApiError(400, 'INVALID_LECTURER', 'Giảng viên được phân công không hợp lệ.');
    }

    const id = makeId('cls');
    const now = new Date().toISOString();
    try {
      db.prepare(
        'INSERT INTO classes (id, code, name, term, lecturerId, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(id, code, name, term, lecturerId, now);
      db.prepare(
        "INSERT OR IGNORE INTO class_members (classId, userId, memberRole, joinedAt) VALUES (?, ?, 'Lecturer', ?)"
      ).run(id, lecturerId, now);
    } catch {
      throw new ApiError(409, 'CLASS_CODE_EXISTS', `Mã lớp ${code} đã tồn tại.`);
    }

    writeAuditLog(db, {
      event: 'CLASS_CREATED',
      actorId: user.id,
      role: user.role,
      classId: id,
      resource: `class:${id}`,
      outcome: 'SUCCESS',
      metadata: { code, name, lecturerId },
      requestId,
    });

    sendJson(res, 201, { id, code, name, term, lecturerId, createdAt: now });
  });

  // POST /api/v1/classes/:id/members (Admin thêm sinh viên hoặc giảng viên)
  router.post('/api/v1/classes/:id/members', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    requireRole(user, ['Admin'], db, { classId: params.id, resource: `class:${params.id}/members`, requestId });

    const body = await readJsonBody(req);
    const targetUserId = String(body.userId || '').trim();
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(targetUserId);
    if (!target || target.role === 'Admin') {
      throw new ApiError(400, 'INVALID_MEMBER', 'Chỉ có thể thêm tài khoản Student hoặc Lecturer vào lớp.');
    }

    const now = new Date().toISOString();
    db.prepare(
      'INSERT OR REPLACE INTO class_members (classId, userId, memberRole, joinedAt) VALUES (?, ?, ?, ?)'
    ).run(params.id, target.id, target.role, now);

    writeAuditLog(db, {
      event: 'CLASS_MEMBER_ADDED',
      actorId: user.id,
      role: user.role,
      classId: params.id,
      resource: `class:${params.id}/member:${target.id}`,
      outcome: 'SUCCESS',
      metadata: { memberId: target.id, memberRole: target.role },
      requestId,
    });

    sendJson(res, 201, { classId: params.id, userId: target.id, memberRole: target.role });
  });

  // GET /api/v1/classes/:id/audit-logs (AT-RBAC-01: chỉ GV phụ trách lớp hoặc Admin)
  router.get('/api/v1/classes/:id/audit-logs', ({ req, res, params, query, requestId }) => {
    const user = requireAuth(req, db);
    const cls = db.prepare('SELECT id FROM classes WHERE id = ?').get(params.id);
    if (!cls) throw new ApiError(404, 'CLASS_NOT_FOUND', 'Không tìm thấy lớp học.');

    const allowed =
      user.role === 'Admin' ||
      (user.role === 'Lecturer' && isLecturerOfClass(db, user.id, cls.id));

    if (!allowed) {
      writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: cls.id,
        resource: `class:${cls.id}/audit-logs`,
        reason: 'Cố gắng xem Audit Log của lớp không được phân công',
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không được phép xem Audit Log của lớp học này.');
    }

    const items = listAuditLogs(db, {
      classId: cls.id,
      event: query.get('event') || undefined,
      limit: query.get('limit') || 100,
    });
    sendJson(res, 200, { items });
  });
}
