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
  router.get('/api/v1/classes', async ({ req, res }) => {
    const user = await requireAuth(req, db);
    let rows = [];

    if (user.role === 'Admin') {
      rows = await db.all(`
        SELECT c.*, u.fullName AS lecturerName
        FROM classes c
        LEFT JOIN users u ON u.id = c.lecturerId
        ORDER BY c.code ASC
      `);
    } else if (user.role === 'Lecturer') {
      rows = await db.all(
        `SELECT DISTINCT c.*, u.fullName AS lecturerName
         FROM classes c
         LEFT JOIN users u ON u.id = c.lecturerId
         LEFT JOIN class_members cm ON cm.classId = c.id AND cm.userId = ? AND cm.memberRole = 'Lecturer'
         WHERE c.lecturerId = ? OR cm.userId IS NOT NULL
         ORDER BY c.code ASC`,
        [user.id, user.id]
      );
    } else {
      rows = await db.all(
        `SELECT c.*, u.fullName AS lecturerName
         FROM classes c
         INNER JOIN class_members cm ON cm.classId = c.id AND cm.userId = ? AND cm.memberRole = 'Student'
         LEFT JOIN users u ON u.id = c.lecturerId
         ORDER BY c.code ASC`,
        [user.id]
      );
    }

    const withCounts = [];
    for (const cls of rows) {
      const sc = await db.get(
        "SELECT COUNT(*) AS cnt FROM class_members WHERE classId = ? AND memberRole = 'Student'",
        [cls.id]
      );
      const ac = await db.get('SELECT COUNT(*) AS cnt FROM assignments WHERE classId = ?', [cls.id]);
      withCounts.push({ ...cls, studentCount: Number(sc?.cnt || 0), assignmentCount: Number(ac?.cnt || 0) });
    }

    sendJson(res, 200, { items: withCounts });
  });

  // GET /api/v1/classes/:id
  router.get('/api/v1/classes/:id', async ({ req, res, params, requestId }) => {
    const user = await requireAuth(req, db);
    const cls = await db.get(
      `SELECT c.*, u.fullName AS lecturerName
       FROM classes c
       LEFT JOIN users u ON u.id = c.lecturerId
       WHERE c.id = ?`,
      [params.id]
    );

    if (!cls) throw new ApiError(404, 'CLASS_NOT_FOUND', 'Không tìm thấy lớp học.');

    const allowed =
      user.role === 'Admin' ||
      (user.role === 'Lecturer' && (await isLecturerOfClass(db, user.id, cls.id))) ||
      (user.role === 'Student' && (await isStudentInClass(db, user.id, cls.id)));

    if (!allowed) {
      await writeAuditLog(db, {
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

    const members = await db.all(
      `SELECT u.id, u.email, u.fullName, u.studentCode, cm.memberRole, cm.joinedAt
       FROM class_members cm
       INNER JOIN users u ON u.id = cm.userId
       WHERE cm.classId = ?
       ORDER BY cm.memberRole DESC, u.fullName ASC`,
      [cls.id]
    );

    sendJson(res, 200, { ...cls, members });
  });

  // POST /api/v1/classes (Admin tạo lớp và phân công giảng viên)
  router.post('/api/v1/classes', async ({ req, res, requestId }) => {
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { resource: 'classes', requestId });

    const body = await readJsonBody(req);
    const code = String(body.code || '').trim().toUpperCase();
    const name = String(body.name || '').trim();
    const term = String(body.term || '2026-HK1').trim();
    const lecturerId = String(body.lecturerId || '').trim();

    if (!code || !name || !lecturerId) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Cần nhập code, name và lecturerId.');
    }

    const lecturer = await db.get("SELECT id FROM users WHERE id = ? AND role = 'Lecturer'", [lecturerId]);
    if (!lecturer) {
      throw new ApiError(400, 'INVALID_LECTURER', 'Giảng viên được phân công không hợp lệ.');
    }

    const id = makeId('cls');
    const now = new Date().toISOString();
    try {
      await db.run(
        'INSERT INTO classes (id, code, name, term, lecturerId, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
        [id, code, name, term, lecturerId, now]
      );
      await db.run(
        `INSERT INTO class_members (classId, userId, memberRole, joinedAt)
         VALUES (?, ?, 'Lecturer', ?)
         ON CONFLICT (classId, userId) DO NOTHING`,
        [id, lecturerId, now]
      );
    } catch {
      throw new ApiError(409, 'CLASS_CODE_EXISTS', `Mã lớp ${code} đã tồn tại.`);
    }

    await writeAuditLog(db, {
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
    const user = await requireAuth(req, db);
    await requireRole(user, ['Admin'], db, { classId: params.id, resource: `class:${params.id}/members`, requestId });

    const body = await readJsonBody(req);
    const targetUserId = String(body.userId || '').trim();
    const target = await db.get('SELECT id, role FROM users WHERE id = ?', [targetUserId]);
    if (!target || target.role === 'Admin') {
      throw new ApiError(400, 'INVALID_MEMBER', 'Chỉ có thể thêm tài khoản Student hoặc Lecturer vào lớp.');
    }

    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO class_members (classId, userId, memberRole, joinedAt)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (classId, userId) DO UPDATE SET memberRole = ?, joinedAt = ?`,
      [params.id, target.id, target.role, now, target.role, now]
    );

    await writeAuditLog(db, {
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
  router.get('/api/v1/classes/:id/audit-logs', async ({ req, res, params, query, requestId }) => {
    const user = await requireAuth(req, db);
    const cls = await db.get('SELECT id FROM classes WHERE id = ?', [params.id]);
    if (!cls) throw new ApiError(404, 'CLASS_NOT_FOUND', 'Không tìm thấy lớp học.');

    const allowed =
      user.role === 'Admin' ||
      (user.role === 'Lecturer' && (await isLecturerOfClass(db, user.id, cls.id)));

    if (!allowed) {
      await writeAuditLog(db, {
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

    const items = await listAuditLogs(db, {
      classId: cls.id,
      event: query.get('event') || undefined,
      limit: query.get('limit') || 100,
    });
    sendJson(res, 200, { items });
  });
}
