import crypto from 'node:crypto';
import { CONFIG } from '../config.js';
import { ApiError, makeId, readJsonBody, sendJson } from '../utils/http.js';
import {
  findActiveBreakGlassGrant,
  hasWaiveEnvException,
  isLecturerOfClass,
  isStudentInClass,
  requireAuth,
} from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';
import { readBuffer } from '../services/storage.js';
import { evaluateSessionTimeout } from '../services/viewerState.js';

function getSessionOrThrow(db, sessionId) {
  const session = db.prepare('SELECT * FROM viewer_sessions WHERE id = ?').get(sessionId);
  if (!session) throw new ApiError(404, 'SESSION_NOT_FOUND', 'Không tìm thấy phiên xem.');
  return session;
}

function assertSessionOwner(session, user) {
  if (session.userId !== user.id) {
    throw new ApiError(403, 'FORBIDDEN', 'Phiên xem này không thuộc về bạn.');
  }
}

export function registerViewerSessionRoutes(router, db) {
  // POST /api/v1/assignments/:id/viewer-sessions (FR-PLAT-01, FR-VIEW-02, AT-PLAT-01, AT-SES-01)
  router.post('/api/v1/assignments/:id/viewer-sessions', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const asg = db.prepare('SELECT * FROM assignments WHERE id = ?').get(params.id);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');

    // Kiểm tra quyền truy cập đề bài theo RBAC & Break-glass
    let breakGlassGrant = null;
    if (user.role === 'Student') {
      if (asg.status !== 'PUBLISHED' || !isStudentInClass(db, user.id, asg.classId)) {
        throw new ApiError(403, 'FORBIDDEN', 'Bạn không được giao bài tập này.');
      }
    } else if (user.role === 'Lecturer') {
      if (!isLecturerOfClass(db, user.id, asg.classId)) {
        writeAuditLog(db, {
          event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
          actorId: user.id,
          role: user.role,
          classId: asg.classId,
          assignmentId: asg.id,
          resource: `assignment:${asg.id}/viewer-sessions`,
          outcome: 'DENIED',
          requestId,
        });
        throw new ApiError(403, 'FORBIDDEN', 'Bạn không phụ trách lớp học này.');
      }
    } else if (user.role === 'Admin') {
      breakGlassGrant = findActiveBreakGlassGrant(db, user.id, {
        classId: asg.classId,
        assignmentId: asg.id,
      });
      if (!breakGlassGrant) {
        writeAuditLog(db, {
          event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
          actorId: user.id,
          role: user.role,
          classId: asg.classId,
          assignmentId: asg.id,
          resource: `assignment:${asg.id}/viewer-sessions`,
          reason: 'Admin chưa có quyền Break-glass',
          outcome: 'DENIED',
          requestId,
        });
        throw new ApiError(403, 'BREAK_GLASS_REQUIRED', 'Admin cần được phê duyệt Break-glass bởi một Admin khác để xem đề bài.');
      }
    }

    const body = await readJsonBody(req);
    const platform = String(body.platform || 'web').toLowerCase();
    const appVersion = String(body.appVersion || '');
    const osBuild = String(body.osBuild || '');
    const takeover = Boolean(body.takeover);

    // Chặn hoàn toàn mở đề bảo vệ trên nền tảng không phải Windows Desktop (AT-PLAT-01)
    if (Boolean(asg.protectionRequired) && !CONFIG.ALLOWED_PROTECTED_PLATFORMS.includes(platform)) {
      writeAuditLog(db, {
        event: 'PLATFORM_BLOCKED',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `assignment:${asg.id}`,
        reason: `Nền tảng ${platform} không hỗ trợ Protected Viewer`,
        outcome: 'DENIED',
        appVersion,
        osBuild,
        requestId,
      });
      throw new ApiError(
        403,
        'PLATFORM_NOT_SUPPORTED',
        'Đề bài này yêu cầu bảo vệ nội dung (protectionRequired=true). Vui lòng mở bằng Windows Desktop App trên Windows 10 v2004+/11.'
      );
    }

    // Kiểm tra phiên cũ đang hoạt động (mỗi tài khoản chỉ có 01 Viewer Session hoạt động tại một thời điểm)
    const activeSessions = db
      .prepare(
        `SELECT * FROM viewer_sessions
         WHERE userId = ? AND state IN ('ACTIVE', 'RECONNECTING', 'INTERRUPTED', 'NEEDS_REVIEW')
         ORDER BY createdAt DESC`
      )
      .all(user.id);

    const counterRow = db
      .prepare('SELECT count FROM takeover_counters WHERE assignmentId = ? AND userId = ?')
      .get(asg.id, user.id);
    const currentTakeoverCount = counterRow ? Number(counterRow.count) : 0;

    let previousSessionRevoked = false;
    let revokedSessionId = null;
    let updatedTakeoverCount = currentTakeoverCount;
    const nowIso = new Date().toISOString();

    if (activeSessions.length > 0) {
      if (!takeover) {
        throw new ApiError(
          409,
          'ACTIVE_SESSION_EXISTS',
          'Bạn đang có một phiên xem hoạt động trên thiết bị khác. Gửi takeover=true để chuyển phiên.',
          { takeoversRemaining: Math.max(0, Number(asg.maxTakeovers) - currentTakeoverCount) }
        );
      }
      if (currentTakeoverCount >= Number(asg.maxTakeovers)) {
        writeAuditLog(db, {
          event: 'TAKEOVER_LIMIT_EXCEEDED',
          actorId: user.id,
          role: user.role,
          classId: asg.classId,
          assignmentId: asg.id,
          reason: `Đã hết lượt takeover (${currentTakeoverCount}/${asg.maxTakeovers})`,
          outcome: 'DENIED',
          requestId,
        });
        throw new ApiError(
          409,
          'TAKEOVER_LIMIT_EXCEEDED',
          `Bạn đã vượt quá giới hạn chuyển thiết bị (${asg.maxTakeovers} lần/bài). Vui lòng liên hệ giảng viên bấm force-terminate.`
        );
      }

      // Thu hồi NGAY tất cả phiên cũ
      const sessionId = makeId('vs');
      for (const old of activeSessions) {
        db.prepare(
          `UPDATE viewer_sessions
           SET state = 'REVOKED_BY_TAKEOVER', revokedBySessionId = ?, closedAt = ?
           WHERE id = ?`
        ).run(sessionId, nowIso, old.id);
        revokedSessionId = old.id;
      }

      previousSessionRevoked = true;
      updatedTakeoverCount = currentTakeoverCount + 1;

      db.prepare(`
        INSERT INTO takeover_counters (assignmentId, userId, count, updatedAt)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(assignmentId, userId) DO UPDATE SET count = ?, updatedAt = ?
      `).run(asg.id, user.id, updatedTakeoverCount, nowIso, updatedTakeoverCount, nowIso);

      // Tạo phiên mới với cùng sessionId đã ghi vào revokedBySessionId
      const sessionToken = `vst_${crypto.randomBytes(20).toString('hex')}`;
      const autoReady = !asg.protectionRequired;
      db.prepare(`
        INSERT INTO viewer_sessions (
          id, assignmentId, userId, sessionToken, platform, appVersion, osBuild,
          state, envStatus, protectionStatus, lastHeartbeatAt, createdAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)
      `).run(
        sessionId, asg.id, user.id, sessionToken, platform, appVersion, osBuild,
        autoReady ? 'OK' : 'PENDING', autoReady ? 'ACTIVE' : 'PENDING', nowIso, nowIso
      );

      writeAuditLog(db, {
        event: 'VIEWER_SESSION_TAKEN_OVER',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `viewer_session:${sessionId}`,
        outcome: 'SUCCESS',
        metadata: { sessionId, revokedSessionId, takeoverCount: updatedTakeoverCount, maxTakeovers: asg.maxTakeovers },
        appVersion,
        osBuild,
        requestId,
      });

      if (breakGlassGrant) {
        writeAuditLog(db, {
          event: 'ADMIN_BREAK_GLASS_ACCESSED',
          actorId: user.id,
          role: user.role,
          classId: asg.classId,
          assignmentId: asg.id,
          resource: `assignment:${asg.id}`,
          reason: breakGlassGrant.reason,
          outcome: 'SUCCESS',
          metadata: { accessGrantId: breakGlassGrant.id },
          requestId,
        });
      }

      sendJson(res, 201, {
        sessionId,
        sessionToken,
        previousSessionRevoked,
        takeoversRemaining: Math.max(0, Number(asg.maxTakeovers) - updatedTakeoverCount),
        protectionRequired: Boolean(asg.protectionRequired),
      });
      return;
    }

    // Tạo phiên mới bình thường
    const sessionId = makeId('vs');
    const sessionToken = `vst_${crypto.randomBytes(20).toString('hex')}`;
    const autoReady = !asg.protectionRequired;
    db.prepare(`
      INSERT INTO viewer_sessions (
        id, assignmentId, userId, sessionToken, platform, appVersion, osBuild,
        state, envStatus, protectionStatus, lastHeartbeatAt, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)
    `).run(
      sessionId, asg.id, user.id, sessionToken, platform, appVersion, osBuild,
      autoReady ? 'OK' : 'PENDING', autoReady ? 'ACTIVE' : 'PENDING', nowIso, nowIso
    );

    writeAuditLog(db, {
      event: 'VIEWER_SESSION_CREATED',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId: asg.id,
      resource: `viewer_session:${sessionId}`,
      outcome: 'SUCCESS',
      metadata: { sessionId, platform },
      appVersion,
      osBuild,
      requestId,
    });

    if (breakGlassGrant) {
      writeAuditLog(db, {
        event: 'ADMIN_BREAK_GLASS_ACCESSED',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `assignment:${asg.id}`,
        reason: breakGlassGrant.reason,
        outcome: 'SUCCESS',
        metadata: { accessGrantId: breakGlassGrant.id },
        requestId,
      });
    }

    sendJson(res, 201, {
      sessionId,
      sessionToken,
      previousSessionRevoked: false,
      takeoversRemaining: Math.max(0, Number(asg.maxTakeovers) - currentTakeoverCount),
      protectionRequired: Boolean(asg.protectionRequired),
    });
  });

  // POST /api/v1/viewer-sessions/:id/environment-check (FR-VIEW-01, AT-CAP-02)
  router.post('/api/v1/viewer-sessions/:id/environment-check', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const session = getSessionOrThrow(db, params.id);
    assertSessionOwner(session, user);

    if (session.state === 'REVOKED_BY_TAKEOVER') {
      throw new ApiError(410, 'SESSION_REVOKED_BY_TAKEOVER', 'Phiên xem đã được chuyển sang thiết bị khác.');
    }

    const body = await readJsonBody(req);
    const status = String(body.status || 'UNKNOWN').toUpperCase();
    if (!['OK', 'BLOCKED', 'UNKNOWN'].includes(status)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'status phải là OK, BLOCKED hoặc UNKNOWN.');
    }

    const osBuild = String(body.osBuild || session.osBuild || '');
    const appVersion = String(body.appVersion || session.appVersion || '');
    const asg = db.prepare('SELECT classId, protectionRequired FROM assignments WHERE id = ?').get(session.assignmentId);

    const waived = status !== 'OK' && hasWaiveEnvException(db, session.assignmentId, user.id);
    const finalStatus = waived ? 'OK' : status;

    db.prepare('UPDATE viewer_sessions SET envStatus = ?, osBuild = ?, appVersion = ? WHERE id = ?').run(
      finalStatus, osBuild, appVersion, session.id
    );

    writeAuditLog(db, {
      event: 'ENV_CHECK_RECORDED',
      actorId: user.id,
      role: user.role,
      classId: asg?.classId || null,
      assignmentId: session.assignmentId,
      resource: `viewer_session:${session.id}`,
      outcome: finalStatus,
      metadata: {
        sessionId: session.id,
        rawStatus: status,
        waivedByException: waived,
        findings: body.findings || [],
      },
      appVersion,
      osBuild,
      requestId,
    });

    // Fail-closed nếu BLOCKED hoặc UNKNOWN
    if (Boolean(asg?.protectionRequired) && finalStatus !== 'OK') {
      throw new ApiError(
        422,
        'ENV_NOT_ALLOWED',
        `Kiểm tra môi trường trả về ${status}. Từ chối hiển thị theo nguyên tắc Fail-closed (VM/RDP/AnyDesk/TeamViewer).`
      );
    }

    sendJson(res, 200, { sessionId: session.id, envStatus: finalStatus, waivedByException: waived });
  });

  // POST /api/v1/viewer-sessions/:id/protection-status (FR-VIEW-03, FR-VIEW-04, FR-VIEW-08)
  router.post('/api/v1/viewer-sessions/:id/protection-status', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const session = getSessionOrThrow(db, params.id);
    assertSessionOwner(session, user);

    if (session.state === 'REVOKED_BY_TAKEOVER') {
      throw new ApiError(410, 'SESSION_REVOKED_BY_TAKEOVER', 'Phiên xem đã được chuyển sang thiết bị khác.');
    }

    const body = await readJsonBody(req);
    const status = String(body.status || body.wdaExcludeFromCapture || 'UNKNOWN').toUpperCase();
    if (!['ACTIVE', 'FAILED', 'UNKNOWN'].includes(status)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'status phải là ACTIVE, FAILED hoặc UNKNOWN.');
    }

    const clientHardening = {
      copyDisabled: Boolean(body.clientHardening?.copyDisabled),
      contextMenuDisabled: Boolean(body.clientHardening?.contextMenuDisabled),
      saveShortcutBlocked: Boolean(body.clientHardening?.saveShortcutBlocked),
      printBlocked: Boolean(body.clientHardening?.printBlocked),
      externalLinksBlocked: Boolean(body.clientHardening?.externalLinksBlocked),
      devToolsDisabled: Boolean(body.clientHardening?.devToolsDisabled),
    };
    const osBuild = String(body.osBuild || session.osBuild || '');
    const appVersion = String(body.appVersion || session.appVersion || '');
    const errorCode = body.errorCode || null;

    db.prepare(
      'UPDATE viewer_sessions SET protectionStatus = ?, clientHardening = ?, osBuild = ?, appVersion = ? WHERE id = ?'
    ).run(status, JSON.stringify(clientHardening), osBuild, appVersion, session.id);

    const asg = db.prepare('SELECT classId, protectionRequired FROM assignments WHERE id = ?').get(session.assignmentId);
    writeAuditLog(db, {
      event: 'PROTECTION_STATUS_RECORDED',
      actorId: user.id,
      role: user.role,
      classId: asg?.classId || null,
      assignmentId: session.assignmentId,
      resource: `viewer_session:${session.id}`,
      outcome: status,
      metadata: { sessionId: session.id, status, errorCode, clientHardening },
      appVersion,
      osBuild,
      requestId,
    });

    if (Boolean(asg?.protectionRequired) && status !== 'ACTIVE') {
      throw new ApiError(
        422,
        'PROTECTION_REQUIRED',
        `Trạng thái bảo vệ WDA_EXCLUDEFROMCAPTURE là ${status}. Từ chối hiển thị nội dung theo Fail-closed.`
      );
    }

    sendJson(res, 200, { sessionId: session.id, protectionStatus: status, clientHardening });
  });

  // GET /api/v1/viewer-sessions/:id/content (Cache-Control: no-store, dynamic watermark)
  router.get('/api/v1/viewer-sessions/:id/content', ({ req, res, params, query }) => {
    const user = requireAuth(req, db);
    const session = getSessionOrThrow(db, params.id);
    assertSessionOwner(session, user);

    if (session.state === 'REVOKED_BY_TAKEOVER') {
      throw new ApiError(410, 'SESSION_REVOKED_BY_TAKEOVER', 'Phiên xem đã được chuyển sang thiết bị khác.');
    }
    if (session.state === 'CLOSED' || session.state === 'FORCE_TERMINATED') {
      throw new ApiError(410, 'SESSION_CLOSED', 'Phiên xem đã đóng.');
    }

    const asg = db.prepare('SELECT * FROM assignments WHERE id = ?').get(session.assignmentId);
    if (!asg || !asg.previewStorageKey) {
      throw new ApiError(404, 'CONTENT_NOT_AVAILABLE', 'Đề bài chưa có bản PDF để hiển thị.');
    }

    if (Boolean(asg.protectionRequired)) {
      if (session.envStatus !== 'OK') {
        throw new ApiError(422, 'ENV_NOT_ALLOWED', 'Cần vượt qua kiểm tra môi trường VM/RDP trước khi tải đề.');
      }
      if (session.protectionStatus !== 'ACTIVE') {
        throw new ApiError(422, 'PROTECTION_REQUIRED', 'Cần kích hoạt WDA_EXCLUDEFROMCAPTURE trước khi tải đề.');
      }
    }

    const pdfBuf = readBuffer(asg.previewStorageKey);
    const watermark = {
      text: `${user.fullName} | ${user.studentCode || user.email} | ${asg.code} | ${new Date().toISOString()}`,
      userId: user.id,
      assignmentCode: asg.code,
      sessionId: session.id,
      timestamp: new Date().toISOString(),
    };

    if (query.get('format') === 'pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdfBuf.length,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
      });
      res.end(pdfBuf);
      return;
    }

    sendJson(
      res,
      200,
      {
        sessionId: session.id,
        assignment: { id: asg.id, code: asg.code, title: asg.title, description: asg.description },
        watermark,
        pdfBase64: pdfBuf.toString('base64'),
        pdfUrl: `/api/v1/viewer-sessions/${session.id}/content?format=pdf`,
      },
      { 'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache' }
    );
  });

  // POST /api/v1/viewer-sessions/:id/heartbeat (FR-VIEW-06, AT-SES-01, AT-SES-02)
  router.post('/api/v1/viewer-sessions/:id/heartbeat', ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    let session = getSessionOrThrow(db, params.id);
    assertSessionOwner(session, user);

    if (session.state === 'REVOKED_BY_TAKEOVER') {
      throw new ApiError(410, 'SESSION_REVOKED_BY_TAKEOVER', 'Phiên xem đã được chuyển sang thiết bị khác.');
    }
    if (session.state === 'CLOSED' || session.state === 'FORCE_TERMINATED') {
      throw new ApiError(410, 'SESSION_CLOSED', 'Phiên xem đã kết thúc.');
    }

    // Đánh giá trạng thái trễ trước khi cập nhật nhịp mới (để ghi nhận RECONNECTING/NEEDS_REVIEW)
    const nowMs = Date.now();
    session = evaluateSessionTimeout(db, session, nowMs, requestId);

    const nowIso = new Date(nowMs).toISOString();
    // Nếu chưa bị NEEDS_REVIEW, heartbeat đưa phiên trở về ACTIVE
    const nextState = session.state === 'NEEDS_REVIEW' ? 'NEEDS_REVIEW' : 'ACTIVE';
    db.prepare('UPDATE viewer_sessions SET lastHeartbeatAt = ?, state = ? WHERE id = ?').run(
      nowIso, nextState, session.id
    );

    sendJson(res, 200, {
      sessionId: session.id,
      previousState: session.state,
      state: nextState,
      serverTime: nowIso,
      heartbeatIntervalSeconds: 10,
    });
  });

  // POST /api/v1/viewer-sessions/:id/force-terminate (GV phụ trách hoặc Admin buộc đóng phiên treo)
  router.post('/api/v1/viewer-sessions/:id/force-terminate', ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const session = getSessionOrThrow(db, params.id);
    const asg = db.prepare('SELECT classId FROM assignments WHERE id = ?').get(session.assignmentId);

    const allowed =
      user.role === 'Admin' ||
      (user.role === 'Lecturer' && asg && isLecturerOfClass(db, user.id, asg.classId));

    if (!allowed) {
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ giảng viên phụ trách hoặc Admin mới có quyền force-terminate.');
    }

    const nowIso = new Date().toISOString();
    const duration = Math.max(
      0,
      Math.round((new Date(nowIso).getTime() - new Date(session.createdAt).getTime()) / 1000)
    );
    db.prepare(
      "UPDATE viewer_sessions SET state = 'FORCE_TERMINATED', closedAt = ?, durationSeconds = ? WHERE id = ?"
    ).run(nowIso, duration, session.id);

    writeAuditLog(db, {
      event: 'VIEWER_SESSION_CLOSED',
      actorId: user.id,
      role: user.role,
      classId: asg?.classId || null,
      assignmentId: session.assignmentId,
      resource: `viewer_session:${session.id}`,
      reason: 'FORCE_TERMINATED',
      outcome: 'SUCCESS',
      metadata: { sessionId: session.id, targetUserId: session.userId, durationSeconds: duration },
      requestId,
    });

    sendJson(res, 200, { sessionId: session.id, state: 'FORCE_TERMINATED', closedAt: nowIso });
  });

  // POST /api/v1/viewer-sessions/:id/close
  router.post('/api/v1/viewer-sessions/:id/close', ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const session = getSessionOrThrow(db, params.id);
    assertSessionOwner(session, user);

    const nowIso = new Date().toISOString();
    const duration = Math.max(
      0,
      Math.round((new Date(nowIso).getTime() - new Date(session.createdAt).getTime()) / 1000)
    );
    db.prepare(
      "UPDATE viewer_sessions SET state = 'CLOSED', closedAt = ?, durationSeconds = ? WHERE id = ?"
    ).run(nowIso, duration, session.id);

    const asg = db.prepare('SELECT classId FROM assignments WHERE id = ?').get(session.assignmentId);
    writeAuditLog(db, {
      event: 'VIEWER_SESSION_CLOSED',
      actorId: user.id,
      role: user.role,
      classId: asg?.classId || null,
      assignmentId: session.assignmentId,
      resource: `viewer_session:${session.id}`,
      outcome: 'SUCCESS',
      metadata: { sessionId: session.id, durationSeconds: duration },
      requestId,
    });

    sendJson(res, 200, { sessionId: session.id, state: 'CLOSED', durationSeconds: duration });
  });

  // GET /api/v1/assignments/:id/viewer-sessions (hữu ích cho GV theo dõi phiên treo để force-terminate)
  router.get('/api/v1/assignments/:id/viewer-sessions', ({ req, res, params }) => {
    const user = requireAuth(req, db);
    const asg = db.prepare('SELECT classId FROM assignments WHERE id = ?').get(params.id);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');
    const allowed =
      user.role === 'Admin' ||
      (user.role === 'Lecturer' && isLecturerOfClass(db, user.id, asg.classId));
    if (!allowed) throw new ApiError(403, 'FORBIDDEN', 'Không có quyền xem danh sách phiên.');

    const rows = db.prepare(`
      SELECT vs.id, vs.assignmentId, vs.userId, u.fullName, u.studentCode, vs.platform,
             vs.state, vs.envStatus, vs.protectionStatus, vs.lastHeartbeatAt, vs.createdAt, vs.closedAt
      FROM viewer_sessions vs
      INNER JOIN users u ON u.id = vs.userId
      WHERE vs.assignmentId = ?
      ORDER BY vs.createdAt DESC
    `).all(params.id);

    sendJson(res, 200, { items: rows });
  });
}
