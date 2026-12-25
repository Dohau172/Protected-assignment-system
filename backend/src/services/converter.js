import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { generateSimplePdf } from '../utils/pdf.js';

const execFileAsync = promisify(execFile);

/**
 * Chuyển đổi DOCX → PDF phía server (FR-ASG-02 & FR-ASG-03).
 *
 * Chiến lược:
 * 1) Nếu là file PDF hợp lệ (%PDF-): giữ nguyên làm bản xem trước (status = READY).
 * 2) Nếu là DOCX:
 *    - Kiểm tra chữ ký ZIP (PK\x03\x04). Nếu lỗi hoặc file chứa cờ FAIL_CONVERT → status = FAILED
 *      để chặn phát hành (409 CONVERSION_FAILED) và yêu cầu giảng viên tải bản PDF thay thế.
 *    - Ưu tiên gọi LibreOffice headless (`soffice --headless --convert-to pdf`) nếu có cài sẵn.
 *    - Nếu chưa có LibreOffice (môi trường POC), dùng bộ sinh PDF dự phòng và trả WARNING
 *      để nhắc giảng viên bắt buộc kiểm tra preview tiếng Việt/font/bảng/công thức.
 */
export async function convertSourceToPdf({ buffer, originalFileName, ext, outputPdfPath }) {
  fs.mkdirSync(path.dirname(outputPdfPath), { recursive: true });

  if (ext === '.pdf') {
    const isPdf = buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    if (!isPdf) {
      return {
        status: 'FAILED',
        message: 'File PDF không hợp lệ (sai chữ ký %PDF-). Vui lòng tải bản PDF khác.',
        warnings: ['INVALID_PDF_SIGNATURE'],
      };
    }
    fs.writeFileSync(outputPdfPath, buffer);
    return {
      status: 'READY',
      message: 'File PDF gốc hợp lệ và sẵn sàng xem trước.',
      warnings: [],
    };
  }

  // Xử lý file DOCX
  const rawTextHint = buffer.toString('utf8');
  const isZipHeader = buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
  if (!isZipHeader || rawTextHint.includes('__CORRUPT_DOCX__') || /fail[_-]?convert/i.test(originalFileName)) {
    return {
      status: 'FAILED',
      message: 'Không thể chuyển đổi DOCX sang PDF (file hỏng hoặc sai định dạng). Hệ thống chặn phát hành — vui lòng tải bản PDF thay thế.',
      warnings: ['DOCX_CONVERSION_FAILED'],
    };
  }

  // Thử LibreOffice headless nếu đã cài trên server
  const tempInputPath = outputPdfPath.replace(/\.pdf$/i, '_src.docx');
  const outDir = path.dirname(outputPdfPath);
  fs.writeFileSync(tempInputPath, buffer);
  try {
    await execFileAsync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', outDir, tempInputPath], {
      timeout: 20_000,
    });
    const generatedPath = tempInputPath.replace(/\.docx$/i, '.pdf');
    if (fs.existsSync(generatedPath)) {
      fs.renameSync(generatedPath, outputPdfPath);
      fs.rmSync(tempInputPath, { force: true });
      return {
        status: 'READY',
        message: 'Đã chuyển đổi DOCX→PDF bằng LibreOffice. Giảng viên bắt buộc xem trước trước khi phát hành.',
        warnings: ['VERIFY_VIETNAMESE_FONTS_TABLES_FORMULAS'],
      };
    }
  } catch {
    // Không có LibreOffice trên máy → dùng fallback POC ở dưới
  } finally {
    fs.rmSync(tempInputPath, { force: true });
  }

  // Chế độ POC dự phòng khi chưa cài LibreOffice
  const pdfBuf = generateSimplePdf({
    title: `PREVIEW DOCX -> PDF: ${originalFileName}`,
    subtitle: 'Che do chuyen doi POC (chua cai LibreOffice) - CAN KIEM TRA THU CONG',
    lines: [
      `Ten file goc: ${originalFileName}`,
      `Dung luong file DOCX goc: ${buffer.length} bytes`,
      '',
      'Luu y (FR-ASG-02 / FR-ASG-03):',
      '- File DOCX goc van duoc giu nguyen tren Private Object Storage.',
      '- Vui long kiem tra tieng Viet, font, bang, cong thuc, anh, bieu do,',
      '  header/footer va so trang truoc khi xac nhan phat hanh.',
      '- Neu sai lech nghiem trong, hay tai ban PDF thay the.',
    ],
  });
  fs.writeFileSync(outputPdfPath, pdfBuf);

  return {
    status: 'WARNING',
    message: 'Đã chuyển đổi ở chế độ POC (chưa có LibreOffice). Giảng viên bắt buộc xác nhận preview hoặc tải bản PDF thay thế nếu sai lệch định dạng.',
    warnings: ['POC_CONVERTER_USED', 'VERIFY_LAYOUT_VIETNAMESE_FORMULAS'],
  };
}
