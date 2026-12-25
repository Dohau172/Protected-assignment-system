import { makeId } from '../utils/http.js';

/**
 * Ghi Audit Log bất biến (append-only) theo NFR-AUD-01 & API Spec mục 6.
 * Không cung cấp bất kỳ API sửa/xóa bản ghi audit nào.
 */
export async function writeAuditLog(db, entry) {
  const id = makeId('aud');
  const timestamp = entry.timestamp || new Date().toISOString();
  await db.run(
    `INSERT INTO audit_logs (
      id, event, actorId, role, classId, assignmentId, resource,
      scope, reason, outcome, metadata, appVersion, osBuild, requestId, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      entry.event,
      entry.actorId || null,
      entry.role || null,
      entry.classId || null,
      entry.assignmentId || null,
      entry.resource || null,
      entry.scope || null,
      entry.reason || null,
      entry.outcome || 'SUCCESS',
      JSON.stringify(entry.metadata || {}),
      entry.appVersion || '',
      entry.osBuild || '',
      entry.requestId || '',
      timestamp,
    ]
  );
  return id;
}

export async function listAuditLogs(db, filters = {}) {
  const clauses = [];
  const params = [];

  if (filters.classId) {
    clauses.push('classId = ?');
    params.push(filters.classId);
  }
  if (filters.assignmentId) {
    clauses.push('assignmentId = ?');
    params.push(filters.assignmentId);
  }
  if (filters.actorId) {
    clauses.push('actorId = ?');
    params.push(filters.actorId);
  }
  if (filters.event) {
    clauses.push('event = ?');
    params.push(filters.event);
  }
  if (filters.outcome) {
    clauses.push('outcome = ?');
    params.push(filters.outcome);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);

  const rows = await db.all(
    `SELECT * FROM audit_logs ${where} ORDER BY timestamp DESC LIMIT ?`,
    [...params, limit]
  );

  return rows.map((r) => ({
    ...r,
    metadata: safeParseJson(r.metadata, {}),
  }));
}

function safeParseJson(str, fallback) {
  try {
    return JSON.parse(str || '');
  } catch {
    return fallback;
  }
}
