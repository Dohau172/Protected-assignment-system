import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { ApiError } from '../utils/http.js';

/**
 * Mô phỏng Private Object Storage cục bộ (production thay bằng S3 / MinIO / GCS).
 * Mọi thao tác upload đi qua presigned URL riêng, tách biệt khỏi API xem đề (NFR-PERF-03).
 */
export function ensureStorageDir() {
  fs.mkdirSync(CONFIG.STORAGE_DIR, { recursive: true });
}

export function resolveStoragePath(storageKey) {
  ensureStorageDir();
  const safePath = path.resolve(CONFIG.STORAGE_DIR, storageKey);
  if (!safePath.startsWith(path.resolve(CONFIG.STORAGE_DIR))) {
    throw new ApiError(400, 'INVALID_STORAGE_KEY', 'Đường dẫn lưu trữ không hợp lệ.');
  }
  return safePath;
}

export function saveBuffer(storageKey, buffer) {
  const fullPath = resolveStoragePath(storageKey);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, buffer);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { storageKey, sizeBytes: buffer.length, sha256 };
}

export function readBuffer(storageKey) {
  const fullPath = resolveStoragePath(storageKey);
  if (!fs.existsSync(fullPath)) {
    throw new ApiError(404, 'FILE_NOT_FOUND', 'Không tìm thấy file trong Object Storage.');
  }
  return fs.readFileSync(fullPath);
}

/**
 * Kiểm tra định dạng file theo phần mở rộng + magic bytes (NFR-SEC-02).
 * Tuyệt đối chặn ZIP (bao gồm file ZIP đổi đuôi thành .pdf/.jpg/.png).
 */
export function validateExtension(fileName, allowedExtensions) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (ext === '.zip' || ext === '.rar' || ext === '.7z') {
    throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', `Không hỗ trợ file nén (${ext}).`);
  }
  if (!allowedExtensions.includes(ext)) {
    throw new ApiError(
      415,
      'UNSUPPORTED_FILE_TYPE',
      `Định dạng ${ext || '(không rõ)'} không được hỗ trợ. Chỉ chấp nhận: ${allowedExtensions.join(', ')}.`
    );
  }
  return ext;
}

export function validateMagicBytes(buffer, ext) {
  if (!buffer || buffer.length < 4) {
    throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'File rỗng hoặc không hợp lệ.');
  }
  const b0 = buffer[0], b1 = buffer[1], b2 = buffer[2], b3 = buffer[3];
  const isZip = b0 === 0x50 && b1 === 0x4b && b2 === 0x03 && b3 === 0x04;
  const isPdf = buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  const isJpg = b0 === 0xff && b1 === 0xd8 && b2 === 0xff;
  const isPng = b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47;

  if (ext === '.pdf' && !isPdf) {
    throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'Nội dung file không khớp định dạng PDF.');
  }
  if (ext === '.docx' && !isZip) {
    throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'Nội dung file không khớp định dạng DOCX.');
  }
  if ((ext === '.jpg' || ext === '.jpeg') && !isJpg) {
    throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'Nội dung file không khớp định dạng JPG/JPEG.');
  }
  if (ext === '.png' && !isPng) {
    throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'Nội dung file không khớp định dạng PNG.');
  }
}

export function mimeFromExt(ext) {
  switch (ext) {
    case '.pdf': return 'application/pdf';
    case '.docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.png': return 'image/png';
    default: return 'application/octet-stream';
  }
}

/**
 * Hàng đợi quét malware bất đồng bộ (mô phỏng ClamAV / cloud scanner cho POC).
 * Trả về CLEAN sau vài trăm ms (hoặc INFECTED nếu chứa chuỗi test EICAR).
 */
export function enqueueMalwareScan(db, submissionId, filesMeta) {
  const timer = setTimeout(async () => {
    try {
      let infected = false;
      for (const f of filesMeta) {
        if (!f.storageKey) continue;
        const fullPath = resolveStoragePath(f.storageKey);
        if (!fs.existsSync(fullPath)) continue;
        const content = fs.readFileSync(fullPath, 'utf8');
        if (content.includes('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE')) {
          infected = true;
          break;
        }
      }
      await db.run('UPDATE submissions SET malwareScanStatus = ? WHERE id = ?', [
        infected ? 'INFECTED' : 'CLEAN',
        submissionId,
      ]);
    } catch {
      // Giữ trạng thái PENDING nếu DB đã đóng trong quá trình test thoát nhanh
    }
  }, 80);
  if (typeof timer.unref === 'function') timer.unref();
}
