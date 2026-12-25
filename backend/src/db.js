import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG } from './config.js';
import { hashPassword } from './utils/jwt.js';
import { generateSimplePdf } from './utils/pdf.js';

let _db = null;

/**
 * Bản đồ chuyển đổi tên cột lowercase của PostgreSQL về camelCase chuẩn API v1.6.
 * Nhờ vậy mọi truy vấn SQL dùng chung 100% giữa SQLite (local) và PostgreSQL (Render).
 */
export const COLUMN_NAME_MAP = {
  passwordhash: 'passwordHash',
  fullname: 'fullName',
  subpermissions: 'subPermissions',
  studentcode: 'studentCode',
  isactive: 'isActive',
  createdat: 'createdAt',
  updatedat: 'updatedAt',
  userid: 'userId',
  expiresat: 'expiresAt',
  lecturerid: 'lecturerId',
  lecturername: 'lecturerName',
  studentcount: 'studentCount',
  assignmentcount: 'assignmentCount',
  classid: 'classId',
  classcode: 'classCode',
  classname: 'className',
  memberrole: 'memberRole',
  joinedat: 'joinedAt',
  createdby: 'createdBy',
  opensat: 'opensAt',
  dueat: 'dueAt',
  protectionrequired: 'protectionRequired',
  maxtakeovers: 'maxTakeovers',
  allowresubmit: 'allowResubmit',
  maxattempts: 'maxAttempts',
  latepolicy: 'latePolicy',
  originalfilename: 'originalFileName',
  originalstoragekey: 'originalStorageKey',
  originalmimetype: 'originalMimeType',
  previewstoragekey: 'previewStorageKey',
  conversionstatus: 'conversionStatus',
  conversionmessage: 'conversionMessage',
  conversionwarnings: 'conversionWarnings',
  previewconfirmedat: 'previewConfirmedAt',
  publishedat: 'publishedAt',
  assignmentid: 'assignmentId',
  assignmenttitle: 'assignmentTitle',
  sessiontoken: 'sessionToken',
  appversion: 'appVersion',
  osbuild: 'osBuild',
  envstatus: 'envStatus',
  protectionstatus: 'protectionStatus',
  clienthardening: 'clientHardening',
  revokedbysessionid: 'revokedBySessionId',
  lastheartbeatat: 'lastHeartbeatAt',
  closedat: 'closedAt',
  durationseconds: 'durationSeconds',
  filesmeta: 'filesMeta',
  totalsizebytes: 'totalSizeBytes',
  dueatsnapshot: 'dueAtSnapshot',
  graceexpiresat: 'graceExpiresAt',
  presignid: 'presignId',
  islate: 'isLate',
  lateminutes: 'lateMinutes',
  withingracewindow: 'withinGraceWindow',
  malwarescanstatus: 'malwareScanStatus',
  gradescore: 'gradeScore',
  gradefeedback: 'gradeFeedback',
  gradestatus: 'gradeStatus',
  gradedby: 'gradedBy',
  gradedat: 'gradedAt',
  submittedat: 'submittedAt',
  studentname: 'studentName',
  maxver: 'maxVer',
  studentid: 'studentId',
  requestedby: 'requestedBy',
  errorsummary: 'errorSummary',
  requestedextraminutes: 'requestedExtraMinutes',
  requiresescalation: 'requiresEscalation',
  approverid: 'approverId',
  approvername: 'approverName',
  decisionreason: 'decisionReason',
  decidedat: 'decidedAt',
  appliedby: 'appliedBy',
  appliedat: 'appliedAt',
  requesterid: 'requesterId',
  requestername: 'requesterName',
  targetclassid: 'targetClassId',
  targetassignmentid: 'targetAssignmentId',
  targetsubmissionid: 'targetSubmissionId',
  requestedhours: 'requestedHours',
  actorid: 'actorId',
  requestid: 'requestId',
};

const NUMERIC_COLUMNS = new Set(['cnt', 'maxVer']);

/**
 * Chuyển đổi placeholder `?` (SQLite) sang `$1, $2, ...` (PostgreSQL),
 * bỏ qua dấu `?` nằm trong chuỗi literal `'...'`.
 */
export function toPostgresSql(sql) {
  let index = 0;
  let inSingleQuote = false;
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      out += ch;
    } else if (ch === '?' && !inSingleQuote) {
      index++;
      out += `$${index}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function normalizePgRow(row) {
  if (!row) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const mappedKey = COLUMN_NAME_MAP[k] || k;
    out[mappedKey] = NUMERIC_COLUMNS.has(mappedKey) && v !== null ? Number(v) : v;
  }
  return out;
}

function shouldUseSsl(connectionString) {
  if (/sslmode=disable/i.test(connectionString)) return false;
  if (/(localhost|127\.0\.0\.1)/i.test(connectionString)) return false;
  return { rejectUnauthorized: false };
}

function createSqliteAdapter(sqliteDb) {
  return {
    dialect: 'sqlite',
    raw: sqliteDb,
    async exec(sql) {
      sqliteDb.exec(sql);
    },
    async get(sql, params = []) {
      return sqliteDb.prepare(sql).get(...params);
    },
    async all(sql, params = []) {
      return sqliteDb.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      return sqliteDb.prepare(sql).run(...params);
    },
    async close() {
      sqliteDb.close();
    },
  };
}

export function createPostgresAdapterFromPool(pool) {
  return {
    dialect: 'postgres',
    raw: pool,
    async exec(sql) {
      await pool.query(sql);
    },
    async get(sql, params = []) {
      const res = await pool.query(toPostgresSql(sql), params);
      return normalizePgRow(res.rows[0]);
    },
    async all(sql, params = []) {
      const res = await pool.query(toPostgresSql(sql), params);
      return res.rows.map(normalizePgRow);
    },
    async run(sql, params = []) {
      return pool.query(toPostgresSql(sql), params);
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * Khởi tạo CSDL:
 * - Nếu có biến môi trường `DATABASE_URL` (Render PostgreSQL): dùng package `pg`.
 * - Nếu không có (chạy local / test): dùng `node:sqlite` có sẵn trong Node.js >=22.5.
 */
export async function getDb({ customSqlitePath = null, databaseUrl = null } = {}) {
  if (_db && !customSqlitePath && !databaseUrl) return _db;

  const pgUrl = databaseUrl ?? CONFIG.DATABASE_URL;
  let adapter;

  if (pgUrl && !customSqlitePath) {
    const { Pool } = await import('pg');
    const pool = new Pool({
      connectionString: pgUrl,
      ssl: shouldUseSsl(pgUrl),
    });
    adapter = createPostgresAdapterFromPool(pool);
  } else {
    const dbPath = customSqlitePath || CONFIG.DB_PATH;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const sqliteDb = new DatabaseSync(dbPath);
    sqliteDb.exec('PRAGMA journal_mode = WAL;');
    sqliteDb.exec('PRAGMA foreign_keys = ON;');
    adapter = createSqliteAdapter(sqliteDb);
  }

  await initSchema(adapter);
  if (!customSqlitePath && !databaseUrl) _db = adapter;
  return adapter;
}

export async function resetDbForTests(dbPath) {
  if (_db) {
    try { await _db.close(); } catch { /* ignore */ }
    _db = null;
  }
  if (fs.existsSync(dbPath)) {
    fs.unlinkSync(dbPath);
  }
  CONFIG.DB_PATH = dbPath;
  CONFIG.DATABASE_URL = '';
  return getDb({ customSqlitePath: dbPath });
}

async function initSchema(db) {
  const floatType = db.dialect === 'postgres' ? 'DOUBLE PRECISION' : 'REAL';
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      passwordHash TEXT NOT NULL,
      fullName TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('Student', 'Lecturer', 'Admin')),
      subPermissions TEXT NOT NULL DEFAULT '[]',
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
      filesMeta TEXT NOT NULL,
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
      files TEXT NOT NULL,
      totalSizeBytes INTEGER NOT NULL,
      isLate INTEGER NOT NULL DEFAULT 0,
      lateMinutes INTEGER NOT NULL DEFAULT 0,
      withinGraceWindow INTEGER NOT NULL DEFAULT 0,
      malwareScanStatus TEXT NOT NULL DEFAULT 'PENDING' CHECK (malwareScanStatus IN ('PENDING', 'CLEAN', 'INFECTED')),
      gradeScore ${floatType},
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
      scope TEXT NOT NULL,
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

function ensureDemoAssignmentPdfs() {
  fs.mkdirSync(path.join(CONFIG.STORAGE_DIR, 'assignments'), { recursive: true });
  const key1 = 'assignments/asg_se101_01_preview.pdf';
  const key2 = 'assignments/asg_se101_02_preview.pdf';
  const p1 = path.join(CONFIG.STORAGE_DIR, key1);
  const p2 = path.join(CONFIG.STORAGE_DIR, key2);

  if (!fs.existsSync(p1)) {
    fs.writeFileSync(
      p1,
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
  }
  if (!fs.existsSync(p2)) {
    fs.writeFileSync(
      p2,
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
  }
  return { key1, key2 };
}

/**
 * Tạo dữ liệu mẫu để test ngay toàn bộ vai trò & kịch bản URD/SRS v1.6.
 * Đảm bảo file PDF demo luôn tồn tại kể cả khi container Render restart với PostgreSQL bền vững.
 */
export async function seedDatabase(db) {
  const { key1, key2 } = ensureDemoAssignmentPdfs();
  const existing = await db.get('SELECT COUNT(*) AS cnt FROM users');
  if (Number(existing?.cnt || 0) > 0) return false;

  const now = new Date();
  const iso = now.toISOString();
  const passHash = hashPassword('Demo@123');

  const insertUserSql = `
    INSERT INTO users (id, email, passwordHash, fullName, role, subPermissions, department, studentCode, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  await db.run(insertUserSql, ['usr_sv1', 'sv1@edu.vn', passHash, 'Nguyễn Minh An', 'Student', '[]', 'CNTT', 'SV2026001', iso, iso]);
  await db.run(insertUserSql, ['usr_sv2', 'sv2@edu.vn', passHash, 'Trần Thu Hà', 'Student', '[]', 'CNTT', 'SV2026002', iso, iso]);
  await db.run(insertUserSql, ['usr_gv1', 'gv1@edu.vn', passHash, 'TS. Lê Hoàng Nam', 'Lecturer', '[]', 'Khoa CNTT', '', iso, iso]);
  await db.run(insertUserSql, ['usr_gv2', 'gv2@edu.vn', passHash, 'ThS. Phạm Quốc Bảo', 'Lecturer', '[]', 'Khoa Toán', '', iso, iso]);
  await db.run(insertUserSql, ['usr_admin1', 'admin1@edu.vn', passHash, 'Quản trị viên 1', 'Admin', '[]', 'Phòng ĐT', '', iso, iso]);
  await db.run(insertUserSql, ['usr_admin_s1', 'superadmin1@edu.vn', passHash, 'Admin Cấp cao 1', 'Admin', JSON.stringify(['canApproveEscalation', 'canApproveBreakGlass']), 'Ban Giám hiệu', '', iso, iso]);
  await db.run(insertUserSql, ['usr_admin_s2', 'superadmin2@edu.vn', passHash, 'Admin Cấp cao 2', 'Admin', JSON.stringify(['canApproveEscalation', 'canApproveBreakGlass']), 'Ban Giám hiệu', '', iso, iso]);

  const insertClassSql = `INSERT INTO classes (id, code, name, term, lecturerId, createdAt) VALUES (?, ?, ?, ?, ?, ?)`;
  await db.run(insertClassSql, ['cls_se101', 'SE101', 'Nhập môn Công nghệ Phần mềm', '2026-HK1', 'usr_gv1', iso]);
  await db.run(insertClassSql, ['cls_ma201', 'MA201', 'Toán rời rạc nâng cao', '2026-HK1', 'usr_gv2', iso]);

  const insertMemberSql = `INSERT INTO class_members (classId, userId, memberRole, joinedAt) VALUES (?, ?, ?, ?)`;
  await db.run(insertMemberSql, ['cls_se101', 'usr_gv1', 'Lecturer', iso]);
  await db.run(insertMemberSql, ['cls_se101', 'usr_sv1', 'Student', iso]);
  await db.run(insertMemberSql, ['cls_se101', 'usr_sv2', 'Student', iso]);
  await db.run(insertMemberSql, ['cls_ma201', 'usr_gv2', 'Lecturer', iso]);
  await db.run(insertMemberSql, ['cls_ma201', 'usr_sv2', 'Student', iso]);

  const opensAt = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const dueAt7d = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();

  const insertAsgSql = `
    INSERT INTO assignments (
      id, classId, code, title, description, createdBy, opensAt, dueAt,
      protectionRequired, maxTakeovers, allowResubmit, maxAttempts, latePolicy,
      status, originalFileName, originalStorageKey, originalMimeType, previewStorageKey,
      conversionStatus, conversionMessage, conversionWarnings, previewConfirmedAt,
      publishedAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  await db.run(insertAsgSql, [
    'asg_se101_01', 'cls_se101', 'SE101-BT01',
    'Bài tập 1: Phân tích hệ thống Protected Viewer',
    'Đề bài bảo vệ — bắt buộc mở trên Windows Desktop App (v1.6). Cho phép nộp lại trước hạn, chính sách nộp trễ: ALLOW_WITH_LATE_FLAG.',
    'usr_gv1', opensAt, dueAt7d,
    1, 2, 1, 5, 'ALLOW_WITH_LATE_FLAG',
    'PUBLISHED', 'SE101_BT01.pdf', key1, 'application/pdf', key1,
    'READY', 'Sẵn sàng (PDF gốc).', '[]', iso,
    iso, iso, iso,
  ]);

  await db.run(insertAsgSql, [
    'asg_se101_02', 'cls_se101', 'SE101-BT02',
    'Bài tập 2: Tư vấn OV Code Signing (mở tự do)',
    'Bài tập không yêu cầu bảo vệ (protectionRequired = false) — xem được trên mọi thiết bị.',
    'usr_gv1', opensAt, dueAt7d,
    0, 2, 1, 3, 'LOCK',
    'PUBLISHED', 'SE101_BT02.pdf', key2, 'application/pdf', key2,
    'READY', 'Sẵn sàng (PDF gốc).', '[]', iso,
    iso, iso, iso,
  ]);

  return true;
}
