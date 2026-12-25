import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG } from './config.js';
import { hashPassword } from './utils/jwt.js';
import { generateSimplePdf } from './utils/pdf.js';

let _db = null;

/**
 * Khởi tạo CSDL SQLite (node:sqlite có sẵn trong Node.js >=22.5).
 * Không cần cài đặt Postgres/Docker hay native build tools trên Windows.
 */
export function getDb(customPath = null) {
  if (_db && !customPath) return _db;

  const dbPath = customPath || CONFIG.DB_PATH;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  if (!customPath) _db = db;
  return db;
}

export function resetDbForTests(dbPath) {
  if (_db) {
    try { _db.close(); } catch { /* ignore */ }
    _db = null;
  }
  if (fs.existsSync(dbPath)) {
    fs.unlinkSync(dbPath);
  }
  CONFIG.DB_PATH = dbPath;
  return getDb(dbPath);
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      passwordHash TEXT NOT NULL,
      fullName TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('Student', 'Lecturer', 'Admin')),
      subPermissions TEXT NOT NULL DEFAULT '[]', -- JSON array: canApproveEscalation, canApproveBreakGlass
      phone TEXT DEFAULT '',
      department TEXT DEFAULT '',
      studentCode TEXT DEFAULT '',
      isActive INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (userId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS classes (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      term TEXT NOT NULL,
      lecturerId TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (lecturerId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS class_members (
      classId TEXT NOT NULL,
      userId TEXT NOT NULL,
      memberRole TEXT NOT NULL CHECK (memberRole IN ('Student', 'Lecturer')),
      joinedAt TEXT NOT NULL,
      PRIMARY KEY (classId, userId),
      FOREIGN KEY (classId) REFERENCES classes(id),
      FOREIGN KEY (userId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY,
      classId TEXT NOT NULL,
      code TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      createdBy TEXT NOT NULL,
      opensAt TEXT NOT NULL,
      dueAt TEXT NOT NULL,
      protectionRequired INTEGER NOT NULL DEFAULT 1,
      maxTakeovers INTEGER NOT NULL DEFAULT 2 CHECK (maxTakeovers BETWEEN 0 AND 5),
      allowResubmit INTEGER NOT NULL DEFAULT 1,
      maxAttempts INTEGER NOT NULL DEFAULT 5,
      latePolicy TEXT NOT NULL DEFAULT 'LOCK' CHECK (latePolicy IN ('LOCK', 'ALLOW_WITH_LATE_FLAG')),
      status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED')),
      originalFileName TEXT,
      originalStorageKey TEXT,
      originalMimeType TEXT,
      previewStorageKey TEXT,
      conversionStatus TEXT NOT NULL DEFAULT 'PENDING' CHECK (conversionStatus IN ('PENDING', 'READY', 'FAILED', 'WARNING')),
      conversionMessage TEXT DEFAULT '',
      conversionWarnings TEXT DEFAULT '[]',
      previewConfirmedAt TEXT,
      publishedAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (classId) REFERENCES classes(id),
      FOREIGN KEY (createdBy) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS viewer_sessions (
      id TEXT PRIMARY KEY,
      assignmentId TEXT NOT NULL,
      userId TEXT NOT NULL,
      sessionToken TEXT UNIQUE NOT NULL,
      platform TEXT NOT NULL,
      appVersion TEXT DEFAULT '',
      osBuild TEXT DEFAULT '',
      state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (
        state IN ('ACTIVE', 'RECONNECTING', 'INTERRUPTED', 'NEEDS_REVIEW', 'CLOSED', 'REVOKED_BY_TAKEOVER', 'FORCE_TERMINATED')
      ),
      envStatus TEXT NOT NULL DEFAULT 'PENDING' CHECK (envStatus IN ('PENDING', 'OK', 'BLOCKED', 'UNKNOWN')),
      protectionStatus TEXT NOT NULL DEFAULT 'PENDING' CHECK (protectionStatus IN ('PENDING', 'ACTIVE', 'FAILED', 'UNKNOWN')),
      clientHardening TEXT DEFAULT '{}',
      revokedBySessionId TEXT,
      lastHeartbeatAt TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      closedAt TEXT,
      durationSeconds INTEGER DEFAULT 0,
      FOREIGN KEY (assignmentId) REFERENCES assignments(id),
      FOREIGN KEY (userId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS takeover_counters (
      assignmentId TEXT NOT NULL,
      userId TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (assignmentId, userId),
      FOREIGN KEY (assignmentId) REFERENCES assignments(id),
      FOREIGN KEY (userId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS presign_sessions (
      id TEXT PRIMARY KEY,
      assignmentId TEXT NOT NULL,
      userId TEXT NOT NULL,
      filesMeta TEXT NOT NULL, -- JSON array of { fileId, fileName, sizeBytes, ext, uploadToken, storageKey, uploaded, checksum }
      totalSizeBytes INTEGER NOT NULL,
      createdAt TEXT NOT NULL,
      dueAtSnapshot TEXT NOT NULL,
      graceExpiresAt TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (assignmentId) REFERENCES assignments(id),
      FOREIGN KEY (userId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      assignmentId TEXT NOT NULL,
      userId TEXT NOT NULL,
      presignId TEXT NOT NULL,
      version INTEGER NOT NULL,
      files TEXT NOT NULL, -- JSON array of stored file metadata
      totalSizeBytes INTEGER NOT NULL,
      isLate INTEGER NOT NULL DEFAULT 0,
      lateMinutes INTEGER NOT NULL DEFAULT 0,
      withinGraceWindow INTEGER NOT NULL DEFAULT 0,
      malwareScanStatus TEXT NOT NULL DEFAULT 'PENDING' CHECK (malwareScanStatus IN ('PENDING', 'CLEAN', 'INFECTED')),
      gradeScore REAL,
      gradeFeedback TEXT DEFAULT '',
      gradeStatus TEXT NOT NULL DEFAULT 'NONE' CHECK (gradeStatus IN ('NONE', 'DRAFT', 'PUBLISHED')),
      gradedBy TEXT,
      gradedAt TEXT,
      publishedAt TEXT,
      submittedAt TEXT NOT NULL,
      FOREIGN KEY (assignmentId) REFERENCES assignments(id),
      FOREIGN KEY (userId) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS exceptions (
      id TEXT PRIMARY KEY,
      studentId TEXT NOT NULL,
      assignmentId TEXT NOT NULL,
      classId TEXT NOT NULL,
      requestedBy TEXT NOT NULL,
      errorSummary TEXT DEFAULT '',
      reason TEXT NOT NULL,
      scope TEXT NOT NULL, -- EXTEND_DEADLINE | REOPEN_ASSIGNMENT | WAIVE_ENV_BLOCK | FORCE_TERMINATE
      requestedExtraMinutes INTEGER NOT NULL DEFAULT 0,
      requiresEscalation INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (
        status IN ('PENDING_ADMIN', 'PENDING_ESCALATION', 'APPROVED', 'REJECTED', 'APPLIED', 'EXPIRED')
      ),
      approverId TEXT,
      decisionReason TEXT DEFAULT '',
      decidedAt TEXT,
      appliedBy TEXT,
      appliedAt TEXT,
      expiresAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (studentId) REFERENCES users(id),
      FOREIGN KEY (assignmentId) REFERENCES assignments(id),
      FOREIGN KEY (classId) REFERENCES classes(id)
    );

    CREATE TABLE IF NOT EXISTS academic_access_requests (
      id TEXT PRIMARY KEY,
      requesterId TEXT NOT NULL,
      targetClassId TEXT,
      targetAssignmentId TEXT,
      targetSubmissionId TEXT,
      reason TEXT NOT NULL,
      requestedHours INTEGER NOT NULL DEFAULT 24,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED')),
      approverId TEXT,
      decisionReason TEXT DEFAULT '',
      decidedAt TEXT,
      expiresAt TEXT,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (requesterId) REFERENCES users(id)
    );

    -- Audit Log bất biến (append-only, không cung cấp endpoint UPDATE/DELETE)
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      event TEXT NOT NULL,
      actorId TEXT,
      role TEXT,
      classId TEXT,
      assignmentId TEXT,
      resource TEXT,
      scope TEXT,
      reason TEXT,
      outcome TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      appVersion TEXT DEFAULT '',
      osBuild TEXT DEFAULT '',
      requestId TEXT,
      timestamp TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_class ON audit_logs(classId);
    CREATE INDEX IF NOT EXISTS idx_viewer_user ON viewer_sessions(userId, state);
    CREATE INDEX IF NOT EXISTS idx_submissions_assignment ON submissions(assignmentId, userId);
  `);
}

/**
 * Tạo dữ liệu mẫu để test ngay toàn bộ vai trò & kịch bản URD/SRS v1.6.
 */
export function seedDatabase(db) {
  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
  if (existing.cnt > 0) return false;

  const now = new Date();
  const iso = now.toISOString();
  const passHash = hashPassword('Demo@123');

  const insertUser = db.prepare(`
    INSERT INTO users (id, email, passwordHash, fullName, role, subPermissions, department, studentCode, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertUser.run('usr_sv1', 'sv1@edu.vn', passHash, 'Nguyễn Minh An', 'Student', '[]', 'CNTT', 'SV2026001', iso, iso);
  insertUser.run('usr_sv2', 'sv2@edu.vn', passHash, 'Trần Thu Hà', 'Student', '[]', 'CNTT', 'SV2026002', iso, iso);
  insertUser.run('usr_gv1', 'gv1@edu.vn', passHash, 'TS. Lê Hoàng Nam', 'Lecturer', '[]', 'Khoa CNTT', '', iso, iso);
  insertUser.run('usr_gv2', 'gv2@edu.vn', passHash, 'ThS. Phạm Quốc Bảo', 'Lecturer', '[]', 'Khoa Toán', '', iso, iso);
  insertUser.run('usr_admin1', 'admin1@edu.vn', passHash, 'Quản trị viên 1', 'Admin', '[]', 'Phòng ĐT', '', iso, iso);
  insertUser.run(
    'usr_admin_s1',
    'superadmin1@edu.vn',
    passHash,
    'Admin Cấp cao 1',
    'Admin',
    JSON.stringify(['canApproveEscalation', 'canApproveBreakGlass']),
    'Ban Giám hiệu',
    '',
    iso,
    iso
  );
  insertUser.run(
    'usr_admin_s2',
    'superadmin2@edu.vn',
    passHash,
    'Admin Cấp cao 2',
    'Admin',
    JSON.stringify(['canApproveEscalation', 'canApproveBreakGlass']),
    'Ban Giám hiệu',
    '',
    iso,
    iso
  );

  // Lớp học
  const insertClass = db.prepare(`
    INSERT INTO classes (id, code, name, term, lecturerId, createdAt)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertClass.run('cls_se101', 'SE101', 'Nhập môn Công nghệ Phần mềm', '2026-HK1', 'usr_gv1', iso);
  insertClass.run('cls_ma201', 'MA201', 'Toán rời rạc nâng cao', '2026-HK1', 'usr_gv2', iso);

  const insertMember = db.prepare(`
    INSERT INTO class_members (classId, userId, memberRole, joinedAt)
    VALUES (?, ?, ?, ?)
  `);
  insertMember.run('cls_se101', 'usr_gv1', 'Lecturer', iso);
  insertMember.run('cls_se101', 'usr_sv1', 'Student', iso);
  insertMember.run('cls_se101', 'usr_sv2', 'Student', iso);
  insertMember.run('cls_ma201', 'usr_gv2', 'Lecturer', iso);
  insertMember.run('cls_ma201', 'usr_sv2', 'Student', iso);

  // Tạo file PDF đề bài demo trong storage
  fs.mkdirSync(CONFIG.STORAGE_DIR, { recursive: true });
  const key1 = 'assignments/asg_se101_01_preview.pdf';
  const key2 = 'assignments/asg_se101_02_preview.pdf';
  fs.mkdirSync(path.join(CONFIG.STORAGE_DIR, 'assignments'), { recursive: true });

  fs.writeFileSync(
    path.join(CONFIG.STORAGE_DIR, key1),
    generateSimplePdf({
      title: 'BAI TAP LON SO 1 - SE101 (BAO VE NOI DUNG)',
      subtitle: 'Lop: SE101 | Thoi gian nop: 7 ngay | protectionRequired = true',
      lines: [
        'YEU CAU:',
        '1. Phan tich cac yeu cau chuc nang (FR) va phi chuc nang (NFR) cho he thong',
        '   giao va nop bai tap truc tuyen co bao ve noi dung.',
        '2. Ve so do RBAC voi 3 role goc (Student, Lecturer, Admin) va 2 sub-permission',
        '   (canApproveEscalation, canApproveBreakGlass).',
        '3. Giai thich nguyen tac Fail-closed khi WDA_EXCLUDEFROMCAPTURE hoac VM/RDP check',
        '   tra ve FAILED / BLOCKED / UNKNOWN.',
        '4. Mo ta luong Session Takeover (mac dinh 2 lan/bai) va Grace Window 120s.',
        '',
        'LUU Y: Tai lieu nay chi duoc mo tren Windows Desktop App co kich hoat chong chup.',
        'Nop bai dang PDF, DOCX, JPG hoac PNG (toi da 20MB/file, 5 file, tong 50MB).',
      ],
    })
  );

  fs.writeFileSync(
    path.join(CONFIG.STORAGE_DIR, key2),
    generateSimplePdf({
      title: 'BAI TAP THUC HANH SO 2 - SE101 (KHONG KHOA PLATFORM)',
      subtitle: 'Lop: SE101 | protectionRequired = false | Cho phep xem tren Web Portal',
      lines: [
        'DE BAI THUC HANH:',
        'Hay lap bang so sanh giua OV Code Signing va EV Code Signing tu nam 2024,',
        'neu ro yeu cau luu tru khoa rieng (USB token FIPS / Cloud HSM) va du tru ngan sach.',
        '',
        'Bai tap nay dat protectionRequired = false nen co the mo tu macOS/Linux/Web.',
      ],
    })
  );

  const opensAt = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const dueAt7d = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();

  const insertAsg = db.prepare(`
    INSERT INTO assignments (
      id, classId, code, title, description, createdBy, opensAt, dueAt,
      protectionRequired, maxTakeovers, allowResubmit, maxAttempts, latePolicy,
      status, originalFileName, originalStorageKey, originalMimeType, previewStorageKey,
      conversionStatus, conversionMessage, conversionWarnings, previewConfirmedAt,
      publishedAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertAsg.run(
    'asg_se101_01', 'cls_se101', 'SE101-BT01',
    'Bài tập 1: Phân tích hệ thống Protected Viewer',
    'Đề bài bảo vệ — bắt buộc mở trên Windows Desktop App (v1.6). Cho phép nộp lại trước hạn, chính sách nộp trễ: ALLOW_WITH_LATE_FLAG.',
    'usr_gv1', opensAt, dueAt7d,
    1, 2, 1, 5, 'ALLOW_WITH_LATE_FLAG',
    'PUBLISHED', 'SE101_BT01.pdf', key1, 'application/pdf', key1,
    'READY', 'Sẵn sàng (PDF gốc).', '[]', iso,
    iso, iso, iso
  );

  insertAsg.run(
    'asg_se101_02', 'cls_se101', 'SE101-BT02',
    'Bài tập 2: Tư vấn OV Code Signing (mở tự do)',
    'Bài tập không yêu cầu bảo vệ (protectionRequired = false) — xem được trên mọi thiết bị.',
    'usr_gv1', opensAt, dueAt7d,
    0, 2, 1, 3, 'LOCK',
    'PUBLISHED', 'SE101_BT02.pdf', key2, 'application/pdf', key2,
    'READY', 'Sẵn sàng (PDF gốc).', '[]', iso,
    iso, iso, iso
  );

  return true;
}
