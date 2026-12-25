import { CONFIG } from '../config.js';
import { writeAuditLog } from './audit.js';

/**
 * Máy trạng thái Heartbeat của Viewer Session (FR-VIEW-06 / AT-SES-02):
 *  - < 30s      : ACTIVE
 *  - 30s - 120s : RECONNECTING
 *  - > 120s     : INTERRUPTED (đánh dấu NEEDS_REVIEW cho giảng viên)
 */
export function computeStateFromGap(gapSeconds) {
  if (gapSeconds < CONFIG.HEARTBEAT_ACTIVE_SECONDS) return 'ACTIVE';
  if (gapSeconds <= CONFIG.HEARTBEAT_RECONNECTING_SECONDS) return 'RECONNECTING';
  return 'INTERRUPTED';
}

export function evaluateSessionTimeout(db, session, nowMs = Date.now(), requestId = '') {
  if (
    !session ||
    session.state === 'CLOSED' ||
    session.state === 'REVOKED_BY_TAKEOVER' ||
    session.state === 'FORCE_TERMINATED'
  ) {
    return session;
  }

  const lastMs = new Date(session.lastHeartbeatAt).getTime();
  const gapSeconds = Math.max(0, (nowMs - lastMs) / 1000);
  const nextState = computeStateFromGap(gapSeconds);

  if (nextState !== session.state && !(session.state === 'NEEDS_REVIEW' && nextState === 'INTERRUPTED')) {
    const storedState = nextState === 'INTERRUPTED' ? 'NEEDS_REVIEW' : nextState;
    const prevState = session.state;
    db.prepare('UPDATE viewer_sessions SET state = ? WHERE id = ?').run(storedState, session.id);

    const assignment = db.prepare('SELECT classId FROM assignments WHERE id = ?').get(session.assignmentId);
    writeAuditLog(db, {
      event: 'SESSION_STATE_CHANGED',
      actorId: session.userId,
      role: 'Student',
      classId: assignment?.classId || null,
      assignmentId: session.assignmentId,
      resource: `viewer_session:${session.id}`,
      outcome: storedState,
      metadata: {
        sessionId: session.id,
        fromState: prevState,
        toState: storedState === 'NEEDS_REVIEW' ? 'INTERRUPTED/NEEDS_REVIEW' : storedState,
        gapSeconds: Math.round(gapSeconds),
      },
      appVersion: session.appVersion,
      osBuild: session.osBuild,
      requestId,
    });

    return { ...session, state: storedState };
  }

  return session;
}

/**
 * Quét định kỳ tất cả các phiên đang mở để cập nhật RECONNECTING / NEEDS_REVIEW.
 */
export function sweepExpiredViewerSessions(db, nowMs = Date.now()) {
  const activeRows = db
    .prepare(
      `SELECT * FROM viewer_sessions
       WHERE state IN ('ACTIVE', 'RECONNECTING')`
    )
    .all();

  for (const row of activeRows) {
    evaluateSessionTimeout(db, row, nowMs);
  }
}

/**
 * Tự động hết hạn các ngoại lệ đã APPLIED nhưng quá expiresAt (FR-EXC-05).
 */
export function sweepExpiredExceptions(db, nowIso = new Date().toISOString()) {
  const rows = db
    .prepare(
      `SELECT * FROM exceptions
       WHERE status = 'APPLIED' AND expiresAt IS NOT NULL AND expiresAt <= ?`
    )
    .all(nowIso);

  for (const exc of rows) {
    db.prepare("UPDATE exceptions SET status = 'EXPIRED', updatedAt = ? WHERE id = ?").run(nowIso, exc.id);
    writeAuditLog(db, {
      event: 'EXCEPTION_EXPIRED',
      actorId: 'system',
      role: 'System',
      classId: exc.classId,
      assignmentId: exc.assignmentId,
      resource: `exception:${exc.id}`,
      scope: exc.scope,
      outcome: 'EXPIRED',
      metadata: { exceptionId: exc.id, studentId: exc.studentId, expiresAt: exc.expiresAt },
    });
  }
}
