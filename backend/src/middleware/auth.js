import { ApiError } from '../utils/http.js';
import { verifyJwt } from '../utils/jwt.js';
import { writeAuditLog } from '../services/audit.js';

export function formatUserPublic(row) {
  if (!row) return null;
  let subPermissions = [];
  try {
    subPermissions = JSON.parse(row.subPermissions || '[]');
  } catch {
    subPermissions = [];
  }
  return {
    id: row.id,
    email: row.email,
    fullName: row.fullName,
    role: row.role,
    subPermissions,
    phone: row.phone || '',
    department: row.department || '',
    studentCode: row.studentCode || '',
    isActive: Boolean(row.isActive),
  };
}

export function hasSubPermission(user, perm) {
  return Array.isArray(user?.subPermissions) && user.subPermissions.includes(perm);
}

/**
 * Xác thực Bearer JWT token trên header Authorization.
 */
export async function requireAuth(req, db) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Thiếu hoặc sai định dạng Bearer token.');
  }
  const token = authHeader.slice(7).trim();
  const payload = verifyJwt(token);
  if (!payload || !payload.sub) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Token không hợp lệ hoặc đã hết hạn.');
  }
  const row = await db.get('SELECT * FROM users WHERE id = ?', [payload.sub]);
  if (!row || !row.isActive) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Tài khoản không tồn tại hoặc đã bị khóa.');
  }
  return formatUserPublic(row);
}

export async function requireRole(user, allowedRoles, db, context = {}) {
  if (!allowedRoles.includes(user.role)) {
    if (db) {
      await writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: context.classId || null,
        assignmentId: context.assignmentId || null,
        resource: context.resource || null,
        reason: `Role ${user.role} không có quyền (yêu cầu: ${allowedRoles.join('/')})`,
        outcome: 'DENIED',
        requestId: context.requestId || '',
      });
    }
    throw new ApiError(403, 'FORBIDDEN', 'Bạn không có quyền thực hiện thao tác này.');
  }
}

export async function isLecturerOfClass(db, userId, classId) {
  const cls = await db.get('SELECT lecturerId FROM classes WHERE id = ?', [classId]);
  if (!cls) return false;
  if (cls.lecturerId === userId) return true;
  const mem = await db.get(
    "SELECT 1 AS ok FROM class_members WHERE classId = ? AND userId = ? AND memberRole = 'Lecturer'",
    [classId, userId]
  );
  return Boolean(mem);
}

export async function isStudentInClass(db, userId, classId) {
  const mem = await db.get(
    "SELECT 1 AS ok FROM class_members WHERE classId = ? AND userId = ? AND memberRole = 'Student'",
    [classId, userId]
  );
  return Boolean(mem);
}

/**
 * Kiểm tra quyền Break-glass (Just-in-Time) còn hiệu lực cho Admin (FR-ADMIN-01).
 */
export async function findActiveBreakGlassGrant(db, adminUserId, { classId = null, assignmentId = null, submissionId = null } = {}) {
  const nowIso = new Date().toISOString();
  const grants = await db.all(
    `SELECT * FROM academic_access_requests
     WHERE requesterId = ? AND status = 'APPROVED' AND expiresAt > ?
     ORDER BY expiresAt DESC`,
    [adminUserId, nowIso]
  );

  for (const g of grants) {
    if (!g.targetClassId && !g.targetAssignmentId && !g.targetSubmissionId) return g;
    if (submissionId && g.targetSubmissionId === submissionId) return g;
    if (assignmentId && g.targetAssignmentId === assignmentId) return g;
    if (classId && g.targetClassId === classId) return g;
  }
  return null;
}

/**
 * Tính thời hạn nộp hiệu lực cho sinh viên (cộng thêm extraMinutes từ ngoại lệ đã APPLIED còn hạn).
 */
export async function getEffectiveDueAt(db, assignment, studentId) {
  const nowIso = new Date().toISOString();
  const rows = await db.all(
    `SELECT requestedExtraMinutes, scope FROM exceptions
     WHERE assignmentId = ? AND studentId = ? AND status = 'APPLIED'
       AND (expiresAt IS NULL OR expiresAt > ?)
       AND scope IN ('EXTEND_DEADLINE', 'REOPEN_ASSIGNMENT')`,
    [assignment.id, studentId, nowIso]
  );

  const extraMinutes = rows.reduce((sum, r) => sum + Number(r.requestedExtraMinutes || 0), 0);
  const baseMs = new Date(assignment.dueAt).getTime();
  return {
    dueAtMs: baseMs + extraMinutes * 60_000,
    dueAtIso: new Date(baseMs + extraMinutes * 60_000).toISOString(),
    extraMinutes,
  };
}

export async function hasWaiveEnvException(db, assignmentId, studentId) {
  const nowIso = new Date().toISOString();
  const row = await db.get(
    `SELECT id FROM exceptions
     WHERE assignmentId = ? AND studentId = ? AND status = 'APPLIED'
       AND scope = 'WAIVE_ENV_BLOCK'
       AND (expiresAt IS NULL OR expiresAt > ?)`,
    [assignmentId, studentId, nowIso]
  );
  return Boolean(row);
}
