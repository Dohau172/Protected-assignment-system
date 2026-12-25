/**
 * Bộ tạo PDF tối giản thuần JS để phục vụ:
 * 1) Tạo dữ liệu đề bài demo hợp lệ ngay khi chạy POC.
 * 2) Dự phòng chuyển đổi DOCX→PDF khi máy chủ chưa cài LibreOffice (soffice).
 *
 * Lưu ý: PDF chuẩn v1.4 với font Helvetica (ASCII/bỏ dấu tiếng Việt khi ở chế độ dự phòng).
 * Khi ở production, cần cài LibreOffice headless hoặc dịch vụ chuyển đổi để giữ nguyên Unicode/font/công thức.
 */
function toAsciiSafe(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, ' ');
}

function escapePdfText(str) {
  return toAsciiSafe(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapLines(text, maxChars = 84) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      out.push('');
      continue;
    }
    const words = line.split(/\s+/);
    let current = '';
    for (const w of words) {
      if ((current + ' ' + w).trim().length > maxChars) {
        if (current) out.push(current);
        current = w;
      } else {
        current = current ? `${current} ${w}` : w;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

export function generateSimplePdf({ title, subtitle = '', lines = [] }) {
  const contentLines = [
    'BT',
    '/F1 16 Tf',
    '50 780 Td',
    `(${escapePdfText(title)}) Tj`,
    '/F1 10 Tf',
    '0 -22 Td',
    `(${escapePdfText(subtitle)}) Tj`,
    '/F1 11 Tf',
    '0 -24 Td',
  ];

  const wrapped = wrapLines(lines.join('\n'), 82).slice(0, 42);
  for (const line of wrapped) {
    contentLines.push(`(${escapePdfText(line)}) Tj`);
    contentLines.push('0 -15 Td');
  }
  contentLines.push('ET');

  const stream = contentLines.join('\n');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}
