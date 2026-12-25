import path from 'node:path';
import { CONFIG } from '../config.js';
import { ApiError, makeId, readJsonBody, sendJson } from '../utils/http.js';
import {
  getEffectiveDueAt,
  isLecturerOfClass,
  isStudentInClass,
  requireAuth,
  requireRole,
} from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';
import { convertSourceToPdf } from '../services/converter.js';
import {
  mimeFromExt,
  readBuffer,
  resolveStoragePath,
  saveBuffer,
  validateExtension,
} from '../services/storage.js';

function formatAssignment(row, extra = {}) {
  let conversionWarnings = [];
  try {
    conversionWarnings = JSON.parse(row.conversionWarnings || '[]');
  } catch {
    conversionWarnings = [];
  }
  return {
    id: row.id,
    classId: row.classId,
    classCode: row.classCode || undefined,
    className: row.className || undefined,
    code: row.code,
    title: row.title,
    description: row.description,
    createdBy: row.createdBy,
    opensAt: row.opensAt,
    dueAt: row.dueAt,
    protectionRequired: Boolean(row.protectionRequired),
    maxTakeovers: Number(row.maxTakeovers),
    allowResubmit: Boolean(row.allowResubmit),
    maxAttempts: Number(row.maxAttempts),
    latePolicy: row.latePolicy,
    status: row.status,
    originalFileName: row.originalFileName,
    hasOriginalDocx: row.originalFileName?.toLowerCase().endsWith('.docx') || false,
    previewPdfAvailable: Boolean(row.previewStorageKey),
    conversionStatus: row.conversionStatus,
    conversionMessage: row.conversionMessage,
    conversionWarnings,
    previewConfirmedAt: row.previewConfirmedAt,
    publishedAt: row.publishedAt,
    createdAt: row.createdAt,
    ...extra,
  };
}

export function registerAssignmentRoutes(router, db) {
  // GET /api/v1/assignments
  router.get('/api/v1/assignments', ({ req, res, query }) => {
    const user = requireAuth(req, db);
    const classIdFilter = query.get('classId');
    let rows = [];

    if (user.role === 'Admin') {
      rows = db.prepare(`
        SELECT a.*, c.code AS classCode, c.name AS className
        FROM assignments a
        INNER JOIN classes c ON c.id = a.classId
        ${classIdFilter ? 'WHERE a.classId = ?' : ''}
        ORDER BY a.createdAt DESC
      `).all(...(classIdFilter ? [classIdFilter] : []));
    } else if (user.role === 'Lecturer') {
      rows = db.prepare(`
        SELECT DISTINCT a.*, c.code AS classCode, c.name AS className
        FROM assignments a
        INNER JOIN classes c ON c.id = a.classId
        LEFT JOIN class_members cm ON cm.classId = c.id AND cm.userId = ? AND cm.memberRole = 'Lecturer'
        WHERE (c.lecturerId = ? OR cm.userId IS NOT NULL)
        ${classIdFilter ? 'AND a.classId = ?' : ''}
        ORDER BY a.createdAt DESC
      `).all(...(classIdFilter ? [user.id, user.id, classIdFilter] : [user.id, user.id]));
    } else {
      rows = db.prepare(`
        SELECT a.*, c.code AS classCode, c.name AS className
        FROM assignments a
        INNER JOIN classes c ON c.id = a.classId
        INNER JOIN class_members cm ON cm.classId = c.id AND cm.userId = ? AND cm.memberRole = 'Student'
        WHERE a.status = 'PUBLISHED'
        ${classIdFilter ? 'AND a.classId = ?' : ''}
        ORDER BY a.dueAt ASC
      `).all(...(classIdFilter ? [user.id, classIdFilter] : [user.id]));
    }

    const items = rows.map((row) => {
      if (user.role === 'Student') {
        const effective = getEffectiveDueAt(db, row, user.id);
        const subCount = db
          .prepare('SELECT COUNT(*) AS cnt FROM submissions WHERE assignmentId = ? AND userId = ?')
          .get(row.id, user.id).cnt;
        const latestPub = db
          .prepare(
            "SELECT gradeScore, gradeFeedback, publishedAt FROM submissions WHERE assignmentId = ? AND userId = ? AND gradeStatus = 'PUBLISHED' ORDER BY version DESC LIMIT 1"
          )
          .get(row.id, user.id);
        return formatAssignment(row, {
          effectiveDueAt: effective.dueAtIso,
          extraMinutes: effective.extraMinutes,
          submissionCount: subCount,
          publishedGrade: latestPub || null,
        });
      }
      return formatAssignment(row);
    });

    sendJson(res, 200, { items });
  });

  // GET /api/v1/assignments/:id
  router.get('/api/v1/assignments/:id', ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const row = db.prepare(`
      SELECT a.*, c.code AS classCode, c.name AS className
      FROM assignments a
      INNER JOIN classes c ON c.id = a.classId
      WHERE a.id = ?
    `).get(params.id);
    if (!row) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');

    const allowed =
      user.role === 'Admin' ||
      (user.role === 'Lecturer' && isLecturerOfClass(db, user.id, row.classId)) ||
      (user.role === 'Student' && row.status === 'PUBLISHED' && isStudentInClass(db, user.id, row.classId));

    if (!allowed) {
      writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: row.classId,
        assignmentId: row.id,
        resource: `assignment:${row.id}`,
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không có quyền truy cập bài tập này.');
    }

    const extra = user.role === 'Student' ? { effectiveDueAt: getEffectiveDueAt(db, row, user.id).dueAtIso } : {};
    sendJson(res, 200, formatAssignment(row, extra));
  });

  // POST /api/v1/assignments (FR-ASG-01)
  router.post('/api/v1/assignments', async ({ req, res, requestId }) => {
    const user = requireAuth(req, db);
    requireRole(user, ['Lecturer'], db, { resource: 'assignments', requestId });

    const body = await readJsonBody(req);
    const classId = String(body.classId || '').trim();
    const title = String(body.title || '').trim();
    const description = String(body.description || '').trim();

    if (!classId || !title) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Cần nhập classId và title.');
    }
    if (!isLecturerOfClass(db, user.id, classId)) {
      writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId,
        resource: `class:${classId}/assignments`,
        reason: 'GV tạo bài tập cho lớp không được phân công',
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không phụ trách lớp học này.');
    }

    // Khóa dải giá trị maxTakeovers: 0–5, mặc định 2
    const maxTakeoversRaw =
      body.maxTakeovers !== undefined ? Number(body.maxTakeovers) : CONFIG.MAX_TAKEOVERS_DEFAULT;
    if (!Number.isInteger(maxTakeoversRaw) || maxTakeoversRaw < CONFIG.MAX_TAKEOVERS_MIN || maxTakeoversRaw > CONFIG.MAX_TAKEOVERS_MAX) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `maxTakeovers phải là số nguyên từ ${CONFIG.MAX_TAKEOVERS_MIN} đến ${CONFIG.MAX_TAKEOVERS_MAX}.`
      );
    }

    const latePolicy = body.latePolicy || 'LOCK';
    if (!['LOCK', 'ALLOW_WITH_LATE_FLAG'].includes(latePolicy)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'latePolicy phải là LOCK hoặc ALLOW_WITH_LATE_FLAG.');
    }

    const protectionRequired = body.protectionRequired !== undefined ? Boolean(body.protectionRequired) : true;
    const allowResubmit = body.allowResubmit !== undefined ? Boolean(body.allowResubmit) : true;
    const maxAttempts = Number(body.maxAttempts || 5);
    const now = new Date();
    const opensAt = body.opensAt ? new Date(body.opensAt).toISOString() : now.toISOString();
    const dueAt = body.dueAt
      ? new Date(body.dueAt).toISOString()
      : new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();

    const id = makeId('asg');
    const code = String(body.code || `BT-${id.slice(-4).toUpperCase()}`).trim();
    const iso = now.toISOString();

    db.prepare(`
      INSERT INTO assignments (
        id, classId, code, title, description, createdBy, opensAt, dueAt,
        protectionRequired, maxTakeovers, allowResubmit, maxAttempts, latePolicy,
        status, conversionStatus, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', 'PENDING', ?, ?)
    `).run(
      id, classId, code, title, description, user.id, opensAt, dueAt,
      protectionRequired ? 1 : 0, maxTakeoversRaw, allowResubmit ? 1 : 0, maxAttempts, latePolicy,
      iso, iso
    );

    writeAuditLog(db, {
      event: 'ASSIGNMENT_CREATED',
      actorId: user.id,
      role: user.role,
      classId,
      assignmentId: id,
      resource: `assignment:${id}`,
      outcome: 'SUCCESS',
      metadata: { title, protectionRequired, maxTakeovers: maxTakeoversRaw, latePolicy },
      requestId,
    });

    const created = db.prepare('SELECT * FROM assignments WHERE id = ?').get(id);
    sendJson(res, 201, formatAssignment(created));
  });

  // POST /api/v1/assignments/:id/source (FR-ASG-02: upload PDF/DOCX <=20MB, chặn ZIP, giữ DOCX gốc & convert)
  router.post('/api/v1/assignments/:id/source', async ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const asg = db.prepare('SELECT * FROM assignments WHERE id = ?').get(params.id);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');
    if (user.role !== 'Lecturer' || !isLecturerOfClass(db, user.id, asg.classId)) {
      writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `assignment:${asg.id}/source`,
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ giảng viên phụ trách mới được tải đề bài.');
    }

    const body = await readJsonBody(req);
    const fileName = String(body.fileName || '').trim();
    const contentBase64 = String(body.contentBase64 || '');
    if (!fileName || !contentBase64) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Cần cung cấp fileName và contentBase64.');
    }

    const ext = validateExtension(fileName, CONFIG.ALLOWED_SOURCE_EXTENSIONS);
    const buffer = Buffer.from(contentBase64, 'base64');
    if (buffer.length > CONFIG.MAX_FILE_SIZE_BYTES) {
      throw new ApiError(413, 'FILE_LIMIT_EXCEEDED', 'Dung lượng file đề vượt quá giới hạn 20 MB.');
    }

    // Lưu file gốc nguyên vẹn (giữ nguyên DOCX gốc)
    const originalStorageKey = `assignments/${asg.id}_original${ext}`;
    saveBuffer(originalStorageKey, buffer);

    // Chuyển đổi sang PDF để xem trước
    const previewStorageKey = `assignments/${asg.id}_preview.pdf`;
    const previewFullPath = resolveStoragePath(previewStorageKey);
    const conversion = await convertSourceToPdf({
      buffer,
      originalFileName: fileName,
      ext,
      outputPdfPath: previewFullPath,
    });

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE assignments
      SET originalFileName = ?, originalStorageKey = ?, originalMimeType = ?,
          previewStorageKey = ?, conversionStatus = ?, conversionMessage = ?,
          conversionWarnings = ?, previewConfirmedAt = NULL, updatedAt = ?
      WHERE id = ?
    `).run(
      fileName,
      originalStorageKey,
      mimeFromExt(ext),
      conversion.status === 'FAILED' ? null : previewStorageKey,
      conversion.status,
      conversion.message,
      JSON.stringify(conversion.warnings || []),
      now,
      asg.id
    );

    writeAuditLog(db, {
      event: 'DOCX_CONVERSION',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId: asg.id,
      resource: `assignment:${asg.id}/source`,
      outcome: conversion.status,
      metadata: {
        fileName,
        sizeBytes: buffer.length,
        conversionStatus: conversion.status,
        warnings: conversion.warnings,
      },
      requestId,
    });

    sendJson(res, 200, {
      assignmentId: asg.id,
      originalFileName: fileName,
      conversionStatus: conversion.status,
      message: conversion.message,
      warnings: conversion.warnings,
      previewPdfAvailable: conversion.status !== 'FAILED',
      previewConfirmedAt: null,
    });
  });

  // GET /api/v1/assignments/:id/conversion-status
  router.get('/api/v1/assignments/:id/conversion-status', ({ req, res, params }) => {
    const user = requireAuth(req, db);
    const asg = db.prepare('SELECT * FROM assignments WHERE id = ?').get(params.id);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');
    if (user.role !== 'Lecturer' || !isLecturerOfClass(db, user.id, asg.classId)) {
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ giảng viên phụ trách mới được xem trạng thái chuyển đổi.');
    }

    sendJson(res, 200, {
      assignmentId: asg.id,
      status: asg.conversionStatus,
      message: asg.conversionMessage,
      warnings: JSON.parse(asg.conversionWarnings || '[]'),
      hasOriginalDocx: asg.originalFileName?.toLowerCase().endsWith('.docx') || false,
      previewPdfAvailable: Boolean(asg.previewStorageKey),
      previewConfirmedAt: asg.previewConfirmedAt,
    });
  });

  // GET /api/v1/assignments/:id/preview (FR-ASG-03: bắt buộc xem trước trước khi phát hành)
  router.get('/api/v1/assignments/:id/preview', ({ req, res, params, query }) => {
    const user = requireAuth(req, db);
    const asg = db.prepare('SELECT * FROM assignments WHERE id = ?').get(params.id);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');
    if (user.role !== 'Lecturer' || !isLecturerOfClass(db, user.id, asg.classId)) {
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ giảng viên phụ trách mới được xem trước đề bài.');
    }
    if (asg.conversionStatus === 'FAILED' || !asg.previewStorageKey) {
      throw new ApiError(409, 'CONVERSION_FAILED', 'Không có bản PDF xem trước do chuyển đổi thất bại. Vui lòng tải bản PDF thay thế.');
    }

    // Xác nhận preview khi GV mở preview hoặc truyền ?confirm=true
    if (query.get('confirm') !== 'false') {
      const now = new Date().toISOString();
      db.prepare('UPDATE assignments SET previewConfirmedAt = ?, updatedAt = ? WHERE id = ?').run(
        now,
        now,
        asg.id
      );
    }

    const pdfBuf = readBuffer(asg.previewStorageKey);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': pdfBuf.length,
      'Content-Disposition': `inline; filename="${path.basename(asg.originalFileName || 'preview')}.pdf"`,
      'Cache-Control': 'no-store',
    });
    res.end(pdfBuf);
  });

  // POST /api/v1/assignments/:id/publish (FR-ASG-03: chặn 409 CONVERSION_FAILED nếu lỗi hoặc chưa xác nhận preview)
  router.post('/api/v1/assignments/:id/publish', ({ req, res, params, requestId }) => {
    const user = requireAuth(req, db);
    const asg = db.prepare('SELECT * FROM assignments WHERE id = ?').get(params.id);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');
    if (user.role !== 'Lecturer' || !isLecturerOfClass(db, user.id, asg.classId)) {
      writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `assignment:${asg.id}/publish`,
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ giảng viên phụ trách mới được phát hành bài tập.');
    }

    if (asg.conversionStatus === 'FAILED') {
      throw new ApiError(
        409,
        'CONVERSION_FAILED',
        'Chuyển đổi DOCX→PDF thất bại. Không thể phát hành — vui lòng tải bản PDF thay thế.'
      );
    }
    if (!asg.previewStorageKey) {
      throw new ApiError(409, 'SOURCE_REQUIRED', 'Vui lòng tải file đề PDF hoặc DOCX trước khi phát hành.');
    }
    if (!asg.previewConfirmedAt) {
      throw new ApiError(
        409,
        'PREVIEW_REQUIRED',
        'Giảng viên bắt buộc xem trước và xác nhận bản PDF chuyển đổi trước khi phát hành.'
      );
    }

    const now = new Date().toISOString();
    db.prepare("UPDATE assignments SET status = 'PUBLISHED', publishedAt = ?, updatedAt = ? WHERE id = ?").run(
      now,
      now,
      asg.id
    );

    writeAuditLog(db, {
      event: 'ASSIGNMENT_PUBLISHED',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId: asg.id,
      resource: `assignment:${asg.id}`,
      outcome: 'SUCCESS',
      requestId,
    });

    const updated = db.prepare('SELECT * FROM assignments WHERE id = ?').get(asg.id);
    sendJson(res, 200, formatAssignment(updated));
  });
}
