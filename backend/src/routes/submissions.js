import crypto from 'node:crypto';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { ApiError, makeId, readJsonBody, readRawBody, sendJson } from '../utils/http.js';
import {
  findActiveBreakGlassGrant,
  getEffectiveDueAt,
  isLecturerOfClass,
  isStudentInClass,
  requireAuth,
} from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';
import {
  enqueueMalwareScan,
  mimeFromExt,
  readBuffer,
  saveBuffer,
  validateExtension,
  validateMagicBytes,
} from '../services/storage.js';
import { generateSimplePdf } from '../utils/pdf.js';

export function registerSubmissionRoutes(router, db) {
  // POST /api/v1/assignments/:id/submissions/presign
  router.post('/api/v1/assignments/:id/submissions/presign', async ({ req, res, params }) => {
    const user = await requireAuth(req, db);
    if (user.role !== 'Student') {
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ sinh viên mới được phép nộp bài.');
    }

    const asg = await db.get('SELECT * FROM assignments WHERE id = ?', [params.id]);
    if (!asg || asg.status !== 'PUBLISHED') {
      throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập đã phát hành.');
    }
    if (!(await isStudentInClass(db, user.id, asg.classId))) {
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không thuộc lớp học này.');
    }

    const cntRow = await db.get(
      'SELECT COUNT(*) AS cnt FROM submissions WHERE assignmentId = ? AND userId = ?',
      [asg.id, user.id]
    );
    const existingCount = Number(cntRow?.cnt || 0);
    if (existingCount > 0 && !asg.allowResubmit) {
      throw new ApiError(409, 'RESUBMIT_NOT_ALLOWED', 'Bài tập này không cho phép nộp lại.');
    }
    if (existingCount >= Number(asg.maxAttempts)) {
      throw new ApiError(409, 'MAX_ATTEMPTS_REACHED', `Bạn đã đạt số lần nộp tối đa (${asg.maxAttempts}).`);
    }

    const nowMs = Date.now();
    const effective = await getEffectiveDueAt(db, asg, user.id);
    if (nowMs > effective.dueAtMs && asg.latePolicy === 'LOCK') {
      throw new ApiError(
        403,
        'DEADLINE_PASSED',
        'Đã quá hạn nộp bài. Grace window 120 giây chỉ áp dụng cho phiên đã gọi presign trước dueAt.'
      );
    }

    const body = await readJsonBody(req);
    const files = Array.isArray(body.files) ? body.files : [];
    if (files.length === 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Vui lòng chọn ít nhất 1 file để nộp.');
    }
    if (files.length > CONFIG.MAX_FILES_PER_SUBMISSION) {
      throw new ApiError(
        413,
        'FILE_LIMIT_EXCEEDED',
        `Tối đa ${CONFIG.MAX_FILES_PER_SUBMISSION} file mỗi lần nộp.`
      );
    }

    let totalSizeBytes = 0;
    const filesMeta = [];
    for (const f of files) {
      const fileName = String(f.fileName || '').trim();
      const sizeBytes = Number(f.sizeBytes || 0);
      const ext = validateExtension(fileName, CONFIG.ALLOWED_SUBMISSION_EXTENSIONS);

      if (sizeBytes <= 0 || sizeBytes > CONFIG.MAX_FILE_SIZE_BYTES) {
        throw new ApiError(
          413,
          'FILE_LIMIT_EXCEEDED',
          `File "${fileName}" vượt quá giới hạn 20 MB/file.`
        );
      }
      totalSizeBytes += sizeBytes;
      if (totalSizeBytes > CONFIG.MAX_TOTAL_SUBMISSION_BYTES) {
        throw new ApiError(
          413,
          'FILE_LIMIT_EXCEEDED',
          'Tổng dung lượng lần nộp vượt quá giới hạn 50 MB.'
        );
      }

      const fileId = makeId('file');
      const uploadToken = `upt_${crypto.randomBytes(16).toString('hex')}`;
      const storageKey = `submissions/${asg.id}/${user.id}/${fileId}${ext}`;
      filesMeta.push({
        fileId,
        fileName,
        sizeBytes,
        ext,
        mimeType: mimeFromExt(ext),
        uploadToken,
        storageKey,
        uploadUrl: `/api/v1/storage/upload/${uploadToken}`,
        uploaded: false,
        checksum: null,
      });
    }

    const presignId = makeId('pre');
    const createdAtIso = new Date(nowMs).toISOString();
    const graceExpiresAtMs = Math.max(
      effective.dueAtMs + CONFIG.UPLOAD_GRACE_WINDOW_SECONDS * 1000,
      nowMs + CONFIG.PRESIGN_URL_TTL_SECONDS * 1000
    );
    const graceExpiresAt = new Date(effective.dueAtMs + CONFIG.UPLOAD_GRACE_WINDOW_SECONDS * 1000).toISOString();

    await db.run(
      `INSERT INTO presign_sessions (
        id, assignmentId, userId, filesMeta, totalSizeBytes, createdAt, dueAtSnapshot, graceExpiresAt, completed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        presignId, asg.id, user.id, JSON.stringify(filesMeta), totalSizeBytes,
        createdAtIso, effective.dueAtIso, graceExpiresAt,
      ]
    );

    sendJson(res, 201, {
      presignId,
      uploadGraceWindowSeconds: CONFIG.UPLOAD_GRACE_WINDOW_SECONDS,
      dueAt: effective.dueAtIso,
      graceExpiresAt,
      expiresAt: new Date(graceExpiresAtMs).toISOString(),
      files: filesMeta.map((f) => ({
        fileId: f.fileId,
        fileName: f.fileName,
        uploadUrl: f.uploadUrl,
        method: 'PUT',
        mimeType: f.mimeType,
      })),
    });
  });

  // PUT /api/v1/storage/upload/:token
  router.put('/api/v1/storage/upload/:token', async ({ req, res, params }) => {
    const token = params.token;
    const rows = await db.all('SELECT * FROM presign_sessions WHERE completed = 0');
    let matched = null;
    let filesMeta = [];
    let fileIndex = -1;

    for (const row of rows) {
      const parsed = JSON.parse(row.filesMeta || '[]');
      const idx = parsed.findIndex((f) => f.uploadToken === token);
      if (idx !== -1) {
        matched = row;
        filesMeta = parsed;
        fileIndex = idx;
        break;
      }
    }

    if (!matched || fileIndex === -1) {
      throw new ApiError(404, 'UPLOAD_TOKEN_INVALID', 'Presigned upload URL không hợp lệ hoặc đã sử dụng.');
    }

    const fileMeta = filesMeta[fileIndex];
    const buffer = await readRawBody(req, CONFIG.MAX_FILE_SIZE_BYTES + 1);
    if (buffer.length > CONFIG.MAX_FILE_SIZE_BYTES) {
      throw new ApiError(413, 'FILE_LIMIT_EXCEEDED', 'Kích thước file vượt quá 20 MB.');
    }

    validateMagicBytes(buffer, fileMeta.ext);

    const saved = saveBuffer(fileMeta.storageKey, buffer);
    filesMeta[fileIndex] = {
      ...fileMeta,
      sizeBytes: saved.sizeBytes,
      checksum: saved.sha256,
      uploaded: true,
    };

    const newTotal = filesMeta.reduce((s, f) => s + Number(f.sizeBytes || 0), 0);
    if (newTotal > CONFIG.MAX_TOTAL_SUBMISSION_BYTES) {
      throw new ApiError(413, 'FILE_LIMIT_EXCEEDED', 'Tổng dung lượng bài nộp vượt quá 50 MB.');
    }

    await db.run('UPDATE presign_sessions SET filesMeta = ?, totalSizeBytes = ? WHERE id = ?', [
      JSON.stringify(filesMeta),
      newTotal,
      matched.id,
    ]);

    sendJson(res, 200, {
      fileId: fileMeta.fileId,
      uploaded: true,
      sizeBytes: saved.sizeBytes,
      checksum: saved.sha256,
    });
  });

  // POST /api/v1/assignments/:id/submissions/complete
  router.post('/api/v1/assignments/:id/submissions/complete', async ({ req, res, params, requestId }) => {
    const user = await requireAuth(req, db);
    if (user.role !== 'Student') {
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ sinh viên mới được hoàn tất nộp bài.');
    }

    const asg = await db.get('SELECT * FROM assignments WHERE id = ?', [params.id]);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');

    const body = await readJsonBody(req);
    const presignId = String(body.presignId || '').trim();
    const pre = await db.get('SELECT * FROM presign_sessions WHERE id = ?', [presignId]);
    if (!pre || pre.userId !== user.id || pre.assignmentId !== asg.id) {
      throw new ApiError(404, 'PRESIGN_NOT_FOUND', 'Không tìm thấy phiên presign hợp lệ.');
    }
    if (pre.completed) {
      throw new ApiError(409, 'ALREADY_COMPLETED', 'Phiên presign này đã được hoàn tất trước đó.');
    }

    const filesMeta = JSON.parse(pre.filesMeta || '[]');
    if (filesMeta.some((f) => !f.uploaded)) {
      throw new ApiError(400, 'UPLOAD_INCOMPLETE', 'Vẫn còn file chưa upload hoàn tất lên Object Storage.');
    }

    const nowMs = Date.now();
    const dueMs = new Date(pre.dueAtSnapshot).getTime();
    const createdMs = new Date(pre.createdAt).getTime();
    const graceMs = dueMs + CONFIG.UPLOAD_GRACE_WINDOW_SECONDS * 1000;

    let isLate = false;
    let lateMinutes = 0;
    let withinGraceWindow = false;

    if (nowMs > dueMs) {
      if (createdMs <= dueMs && nowMs <= graceMs) {
        withinGraceWindow = true;
        isLate = false;
      } else if (asg.latePolicy === 'LOCK') {
        throw new ApiError(403, 'GRACE_WINDOW_EXPIRED', 'Đã quá hạn nộp bài và hết thời gian grace window 120 giây.');
      } else {
        isLate = true;
        lateMinutes = Math.max(1, Math.ceil((nowMs - dueMs) / 60_000));
      }
    }

    const prevVerRow = await db.get(
      'SELECT MAX(version) AS maxVer FROM submissions WHERE assignmentId = ? AND userId = ?',
      [asg.id, user.id]
    );
    const version = Number(prevVerRow?.maxVer || 0) + 1;
    const submissionId = makeId('sub');
    const submittedAt = new Date(nowMs).toISOString();

    const storedFiles = filesMeta.map((f) => ({
      fileId: f.fileId,
      fileName: f.fileName,
      ext: f.ext,
      mimeType: f.mimeType,
      sizeBytes: f.sizeBytes,
      storageKey: f.storageKey,
      checksum: f.checksum,
    }));

    await db.run(
      `INSERT INTO submissions (
        id, assignmentId, userId, presignId, version, files, totalSizeBytes,
        isLate, lateMinutes, withinGraceWindow, malwareScanStatus, gradeStatus, submittedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'NONE', ?)`,
      [
        submissionId, asg.id, user.id, pre.id, version, JSON.stringify(storedFiles),
        pre.totalSizeBytes, isLate ? 1 : 0, lateMinutes, withinGraceWindow ? 1 : 0, submittedAt,
      ]
    );

    await db.run('UPDATE presign_sessions SET completed = 1 WHERE id = ?', [pre.id]);

    enqueueMalwareScan(db, submissionId, storedFiles);

    await writeAuditLog(db, {
      event: 'SUBMISSION_UPLOADED',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId: asg.id,
      resource: `submission:${submissionId}`,
      outcome: 'SUCCESS',
      metadata: {
        submissionId,
        version,
        fileCount: storedFiles.length,
        totalSize: pre.totalSizeBytes,
        isLate,
        lateMinutes,
        withinGraceWindow,
      },
      requestId,
    });

    sendJson(res, 201, {
      id: submissionId,
      assignmentId: asg.id,
      version,
      fileCount: storedFiles.length,
      totalSizeBytes: pre.totalSizeBytes,
      isLate,
      lateMinutes,
      withinGraceWindow,
      malwareScanStatus: 'PENDING',
      submittedAt,
    });
  });

  // GET /api/v1/assignments/:id/submissions
  router.get('/api/v1/assignments/:id/submissions', async ({ req, res, params, requestId }) => {
    const user = await requireAuth(req, db);
    const asg = await db.get('SELECT * FROM assignments WHERE id = ?', [params.id]);
    if (!asg) throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Không tìm thấy bài tập.');

    let rows = [];
    if (user.role === 'Student') {
      rows = await db.all(
        `SELECT s.*, u.fullName AS studentName, u.studentCode
         FROM submissions s
         INNER JOIN users u ON u.id = s.userId
         WHERE s.assignmentId = ? AND s.userId = ?
         ORDER BY s.version DESC`,
        [asg.id, user.id]
      );
    } else if (user.role === 'Lecturer') {
      if (!(await isLecturerOfClass(db, user.id, asg.classId))) {
        await writeAuditLog(db, {
          event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
          actorId: user.id,
          role: user.role,
          classId: asg.classId,
          assignmentId: asg.id,
          resource: `assignment:${asg.id}/submissions`,
          outcome: 'DENIED',
          requestId,
        });
        throw new ApiError(403, 'FORBIDDEN', 'Bạn không được phép xem bài nộp của lớp khác.');
      }
      rows = await db.all(
        `SELECT s.*, u.fullName AS studentName, u.studentCode
         FROM submissions s
         INNER JOIN users u ON u.id = s.userId
         WHERE s.assignmentId = ?
         ORDER BY u.studentCode ASC, s.version DESC`,
        [asg.id]
      );
    } else if (user.role === 'Admin') {
      const grant = await findActiveBreakGlassGrant(db, user.id, { classId: asg.classId, assignmentId: asg.id });
      if (!grant) {
        await writeAuditLog(db, {
          event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
          actorId: user.id,
          role: user.role,
          classId: asg.classId,
          assignmentId: asg.id,
          resource: `assignment:${asg.id}/submissions`,
          reason: 'Admin chưa có Break-glass approval',
          outcome: 'DENIED',
          requestId,
        });
        throw new ApiError(403, 'BREAK_GLASS_REQUIRED', 'Admin cần Break-glass được Admin khác phê duyệt mới được xem bài nộp.');
      }
      await writeAuditLog(db, {
        event: 'ADMIN_BREAK_GLASS_ACCESSED',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `assignment:${asg.id}/submissions`,
        reason: grant.reason,
        outcome: 'SUCCESS',
        metadata: { accessGrantId: grant.id },
        requestId,
      });
      rows = await db.all(
        `SELECT s.*, u.fullName AS studentName, u.studentCode
         FROM submissions s
         INNER JOIN users u ON u.id = s.userId
         WHERE s.assignmentId = ?
         ORDER BY u.studentCode ASC, s.version DESC`,
        [asg.id]
      );
    }

    const items = rows.map((r) => {
      const hideGrade = user.role === 'Student' && r.gradeStatus !== 'PUBLISHED';
      return {
        id: r.id,
        assignmentId: r.assignmentId,
        userId: r.userId,
        studentName: r.studentName,
        studentCode: r.studentCode,
        version: r.version,
        files: JSON.parse(r.files || '[]').map((f) => ({
          fileId: f.fileId,
          fileName: f.fileName,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          checksum: f.checksum,
        })),
        totalSizeBytes: r.totalSizeBytes,
        isLate: Boolean(r.isLate),
        lateMinutes: r.lateMinutes,
        withinGraceWindow: Boolean(r.withinGraceWindow),
        malwareScanStatus: r.malwareScanStatus,
        gradeStatus: hideGrade ? 'NONE' : r.gradeStatus,
        gradeScore: hideGrade ? null : r.gradeScore,
        gradeFeedback: hideGrade ? '' : r.gradeFeedback,
        publishedAt: hideGrade ? null : r.publishedAt,
        submittedAt: r.submittedAt,
      };
    });

    sendJson(res, 200, { items });
  });

  // GET /api/v1/submissions/:id/preview
  router.get('/api/v1/submissions/:id/preview', async ({ req, res, params, query, requestId }) => {
    const user = await requireAuth(req, db);
    const sub = await db.get('SELECT * FROM submissions WHERE id = ?', [params.id]);
    if (!sub) throw new ApiError(404, 'SUBMISSION_NOT_FOUND', 'Không tìm thấy bài nộp.');
    const asg = await db.get('SELECT * FROM assignments WHERE id = ?', [sub.assignmentId]);

    if (user.role === 'Student' && sub.userId !== user.id) {
      throw new ApiError(403, 'FORBIDDEN', 'Bạn không có quyền xem bài nộp của sinh viên khác.');
    }
    if (user.role === 'Lecturer' && !(await isLecturerOfClass(db, user.id, asg.classId))) {
      await writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `submission:${sub.id}/preview`,
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Không có quyền xem bài nộp lớp khác.');
    }
    if (user.role === 'Admin') {
      const grant = await findActiveBreakGlassGrant(db, user.id, {
        classId: asg.classId,
        assignmentId: asg.id,
        submissionId: sub.id,
      });
      if (!grant) {
        throw new ApiError(403, 'BREAK_GLASS_REQUIRED', 'Admin cần quyền Break-glass để xem bài nộp.');
      }
      await writeAuditLog(db, {
        event: 'ADMIN_BREAK_GLASS_ACCESSED',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `submission:${sub.id}/preview`,
        reason: grant.reason,
        outcome: 'SUCCESS',
        metadata: { accessGrantId: grant.id },
        requestId,
      });
    }

    const files = JSON.parse(sub.files || '[]');
    const fileIndex = Math.min(Math.max(Number(query.get('fileIndex') || 0), 0), files.length - 1);
    const targetFile = files[fileIndex];
    if (!targetFile) throw new ApiError(404, 'FILE_NOT_FOUND', 'Không có file trong bài nộp.');

    let buffer;
    let contentType = targetFile.mimeType;
    if (targetFile.ext === '.docx') {
      buffer = generateSimplePdf({
        title: `PREVIEW BAI NOP DOCX: ${targetFile.fileName}`,
        subtitle: `Submission ID: ${sub.id} | Version ${sub.version}`,
        lines: [
          `File goc DOCX: ${targetFile.fileName}`,
          `Dung luong: ${targetFile.sizeBytes} bytes`,
          `Checksum SHA-256: ${targetFile.checksum}`,
          'Ban xem truoc chuyen doi o che do POC.',
        ],
      });
      contentType = 'application/pdf';
    } else {
      buffer = readBuffer(targetFile.storageKey);
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': buffer.length,
      'Content-Disposition': `inline; filename="${path.basename(targetFile.fileName)}"`,
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
  });

  // GET /api/v1/submissions/:id/download-original
  router.get('/api/v1/submissions/:id/download-original', async ({ req, res, params, query, requestId }) => {
    const user = await requireAuth(req, db);
    const sub = await db.get('SELECT * FROM submissions WHERE id = ?', [params.id]);
    if (!sub) throw new ApiError(404, 'SUBMISSION_NOT_FOUND', 'Không tìm thấy bài nộp.');
    const asg = await db.get('SELECT * FROM assignments WHERE id = ?', [sub.assignmentId]);

    if (user.role === 'Student') {
      throw new ApiError(403, 'FORBIDDEN', 'Sinh viên không có quyền tải file gốc qua endpoint này.');
    }
    if (user.role === 'Lecturer' && !(await isLecturerOfClass(db, user.id, asg.classId))) {
      throw new ApiError(403, 'FORBIDDEN', 'Không có quyền tải file gốc bài nộp lớp khác.');
    }
    let grant = null;
    if (user.role === 'Admin') {
      grant = await findActiveBreakGlassGrant(db, user.id, {
        classId: asg.classId,
        assignmentId: asg.id,
        submissionId: sub.id,
      });
      if (!grant) {
        throw new ApiError(403, 'BREAK_GLASS_REQUIRED', 'Admin cần quyền Break-glass để tải file gốc bài nộp.');
      }
    }

    const files = JSON.parse(sub.files || '[]');
    const targetFile = files[Number(query.get('fileIndex') || 0)];
    if (!targetFile) throw new ApiError(404, 'FILE_NOT_FOUND', 'Không tìm thấy file gốc.');
    const buf = readBuffer(targetFile.storageKey);

    await writeAuditLog(db, {
      event: 'ORIGINAL_DOWNLOADED',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId: asg.id,
      resource: `submission:${sub.id}/file:${targetFile.fileId}`,
      reason: grant?.reason || 'Giảng viên tải file gốc để chấm bài',
      outcome: 'SUCCESS',
      metadata: { submissionId: sub.id, fileName: targetFile.fileName, accessGrantId: grant?.id || null },
      requestId,
    });

    res.writeHead(200, {
      'Content-Type': targetFile.mimeType,
      'Content-Length': buf.length,
      'Content-Disposition': `attachment; filename="${path.basename(targetFile.fileName)}"`,
    });
    res.end(buf);
  });

  // PUT /api/v1/submissions/:id/grade
  router.put('/api/v1/submissions/:id/grade', async ({ req, res, params, requestId }) => {
    const user = await requireAuth(req, db);
    const sub = await db.get('SELECT * FROM submissions WHERE id = ?', [params.id]);
    if (!sub) throw new ApiError(404, 'SUBMISSION_NOT_FOUND', 'Không tìm thấy bài nộp.');
    const asg = await db.get('SELECT * FROM assignments WHERE id = ?', [sub.assignmentId]);

    if (user.role !== 'Lecturer' || !(await isLecturerOfClass(db, user.id, asg.classId))) {
      await writeAuditLog(db, {
        event: 'UNAUTHORIZED_ACCESS_ATTEMPT',
        actorId: user.id,
        role: user.role,
        classId: asg.classId,
        assignmentId: asg.id,
        resource: `submission:${sub.id}/grade`,
        outcome: 'DENIED',
        requestId,
      });
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ giảng viên phụ trách mới được chấm điểm.');
    }

    const body = await readJsonBody(req);
    const score = Number(body.score);
    const feedback = String(body.feedback || '').trim();
    if (!Number.isFinite(score) || score < 0 || score > 10) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Điểm phải nằm trong khoảng 0 đến 10.');
    }

    const now = new Date().toISOString();
    await db.run(
      `UPDATE submissions
       SET gradeScore = ?, gradeFeedback = ?, gradeStatus = 'DRAFT', gradedBy = ?, gradedAt = ?
       WHERE id = ?`,
      [score, feedback, user.id, now, sub.id]
    );

    await writeAuditLog(db, {
      event: 'GRADE_SAVED_DRAFT',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId: asg.id,
      resource: `submission:${sub.id}`,
      outcome: 'SUCCESS',
      metadata: { targetId: sub.id, studentId: sub.userId, score },
      requestId,
    });

    sendJson(res, 200, {
      id: sub.id,
      gradeScore: score,
      gradeFeedback: feedback,
      gradeStatus: 'DRAFT',
      gradedAt: now,
    });
  });

  // POST /api/v1/submissions/:id/publish-grade
  router.post('/api/v1/submissions/:id/publish-grade', async ({ req, res, params, requestId }) => {
    const user = await requireAuth(req, db);
    const sub = await db.get('SELECT * FROM submissions WHERE id = ?', [params.id]);
    if (!sub) throw new ApiError(404, 'SUBMISSION_NOT_FOUND', 'Không tìm thấy bài nộp.');
    const asg = await db.get('SELECT * FROM assignments WHERE id = ?', [sub.assignmentId]);

    if (user.role !== 'Lecturer' || !(await isLecturerOfClass(db, user.id, asg.classId))) {
      throw new ApiError(403, 'FORBIDDEN', 'Chỉ giảng viên phụ trách mới được công bố điểm.');
    }
    if (sub.gradeScore === null || sub.gradeScore === undefined) {
      throw new ApiError(409, 'GRADE_REQUIRED', 'Vui lòng lưu điểm Draft trước khi công bố.');
    }

    const now = new Date().toISOString();
    await db.run("UPDATE submissions SET gradeStatus = 'PUBLISHED', publishedAt = ? WHERE id = ?", [
      now, sub.id,
    ]);

    await writeAuditLog(db, {
      event: 'GRADE_PUBLISHED',
      actorId: user.id,
      role: user.role,
      classId: asg.classId,
      assignmentId: asg.id,
      resource: `submission:${sub.id}`,
      outcome: 'SUCCESS',
      metadata: { targetId: sub.id, studentId: sub.userId, score: sub.gradeScore },
      requestId,
    });

    sendJson(res, 200, {
      id: sub.id,
      gradeScore: sub.gradeScore,
      gradeFeedback: sub.gradeFeedback,
      gradeStatus: 'PUBLISHED',
      publishedAt: now,
    });
  });
}
