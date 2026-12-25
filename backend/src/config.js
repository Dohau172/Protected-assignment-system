import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

/**
 * Cấu hình tập trung toàn bộ thông số kỹ thuật khóa trong URD/SRS/API v1.6.
 * Mọi con số nghiệp vụ nên được thay đổi tại đây thay vì hardcode rải rác.
 */
export const CONFIG = {
  APP_VERSION: '1.6.0',
  PORT: Number(process.env.PORT || 3000),
  // Render/Cloud cần bind 0.0.0.0 để proxy truy cập được; local mặc định 127.0.0.1
  HOST: process.env.HOST || (process.env.RENDER || process.env.PORT ? '0.0.0.0' : '127.0.0.1'),

  // Bảo mật JWT (truyền qua biến môi trường ở production)
  JWT_SECRET: process.env.JWT_SECRET || 'dev-poc-secret-change-in-production-v1.6',
  ACCESS_TOKEN_TTL_SECONDS: 60 * 60 * 2, // 2 giờ
  REFRESH_TOKEN_TTL_SECONDS: 60 * 60 * 24 * 7, // 7 ngày

  // Đường dẫn lưu trữ dữ liệu cục bộ / PostgreSQL trên Render
  DATABASE_URL: process.env.DATABASE_URL || '',
  DATA_DIR: process.env.DATA_DIR || path.join(PROJECT_ROOT, 'backend', 'data'),
  DB_PATH: process.env.DB_PATH || path.join(PROJECT_ROOT, 'backend', 'data', 'app.sqlite'),
  STORAGE_DIR: process.env.STORAGE_DIR || path.join(PROJECT_ROOT, 'backend', 'data', 'storage'),
  WEB_PORTAL_DIR: path.join(PROJECT_ROOT, 'web-portal'),

  // FR-VIEW-02: Session Takeover mặc định 2 lần/bài (cấu hình 0–5 theo từng bài)
  MAX_TAKEOVERS_DEFAULT: 2,
  MAX_TAKEOVERS_MIN: 0,
  MAX_TAKEOVERS_MAX: 5,

  // FR-VIEW-06: Ngưỡng trạng thái Heartbeat (giây)
  HEARTBEAT_ACTIVE_SECONDS: 30,
  HEARTBEAT_RECONNECTING_SECONDS: 120,

  // NFR-PERF-03: Grace window cho phiên đã presign thành công trước dueAt
  UPLOAD_GRACE_WINDOW_SECONDS: 120,
  PRESIGN_URL_TTL_SECONDS: 60 * 15, // 15 phút (hoặc tới dueAt + 120s)

  // FR-SUB-01 & NFR-SEC-02: Giới hạn file nộp bài và đề bài
  MAX_FILE_SIZE_BYTES: 20 * 1024 * 1024, // 20 MB/file
  MAX_FILES_PER_SUBMISSION: 5,
  MAX_TOTAL_SUBMISSION_BYTES: 50 * 1024 * 1024, // 50 MB tổng
  ALLOWED_SUBMISSION_EXTENSIONS: ['.pdf', '.docx', '.jpg', '.jpeg', '.png'],
  ALLOWED_SOURCE_EXTENSIONS: ['.pdf', '.docx'],

  // FR-EXC-01..06: Ngưỡng cộng giờ mặc định (chỉnh được 5–30 phút)
  EXCEPTION_ESCALATION_THRESHOLD_MINUTES: Number(process.env.EXCEPTION_THRESHOLD_MINUTES || 15),
  EXCEPTION_THRESHOLD_MIN: 5,
  EXCEPTION_THRESHOLD_MAX: 30,

  // FR-ADMIN-01: Thời hạn Break-glass Just-in-Time mặc định 24h
  BREAK_GLASS_DEFAULT_HOURS: 24,

  // NFR-AUD-02: Chính sách lưu trữ Audit Log
  AUDIT_RETENTION_ONLINE_MONTHS: 12,
  AUDIT_RETENTION_ARCHIVE_YEARS: '3-5',

  // FR-PLAT-01: Nền tảng được phép mở đề bảo vệ
  ALLOWED_PROTECTED_PLATFORMS: ['windows_desktop'],

  // Vai trò & quyền phụ gốc (3 role gốc + 2 sub-permission)
  ROLES: ['Student', 'Lecturer', 'Admin'],
  SUB_PERMISSIONS: ['canApproveEscalation', 'canApproveBreakGlass'],
};
