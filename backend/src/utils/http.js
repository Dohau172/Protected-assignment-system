import crypto from 'node:crypto';

/**
 * Lỗi nghiệp vụ có HTTP status và mã lỗi chuẩn theo API Specification v1.6.
 */
export class ApiError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function createRequestId() {
  return `req_${crypto.randomBytes(6).toString('hex')}`;
}

export function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendError(res, err, requestId) {
  const status = err instanceof ApiError ? err.status : 500;
  const code = err instanceof ApiError ? err.code : 'INTERNAL_SERVER_ERROR';
  const message =
    err instanceof ApiError ? err.message : 'Đã xảy ra lỗi nội bộ máy chủ.';
  const body = { code, message, requestId };
  if (err instanceof ApiError && err.details !== undefined) {
    body.details = err.details;
  }
  sendJson(res, status, body, { 'X-Request-Id': requestId });
}

export async function readRawBody(req, maxBytes = 60 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new ApiError(413, 'FILE_LIMIT_EXCEEDED', 'Kích thước dữ liệu gửi lên vượt giới hạn cho phép.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req, maxBytes = 35 * 1024 * 1024) {
  const raw = await readRawBody(req, maxBytes);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Nội dung JSON không hợp lệ.');
  }
}

/**
 * Router tối giản thay cho framework ngoài, giữ cú pháp familiar dễ đọc:
 *   router.add('POST', '/api/v1/assignments/:id/publish', handler)
 */
export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const paramNames = [];
    const regexStr = pattern
      .replace(/\/+$/, '')
      .replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
        paramNames.push(name);
        return '([^/]+)';
      });
    const regex = new RegExp(`^${regexStr || '/'}$`);
    this.routes.push({ method: method.toUpperCase(), regex, paramNames, handler });
  }

  get(pattern, handler) {
    this.add('GET', pattern, handler);
  }

  post(pattern, handler) {
    this.add('POST', pattern, handler);
  }

  put(pattern, handler) {
    this.add('PUT', pattern, handler);
  }

  patch(pattern, handler) {
    this.add('PATCH', pattern, handler);
  }

  match(method, pathname) {
    const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
    const upper = method.toUpperCase();
    for (const route of this.routes) {
      if (route.method !== upper) continue;
      const m = cleanPath.match(route.regex);
      if (!m) continue;
      const params = {};
      route.paramNames.forEach((name, idx) => {
        params[name] = decodeURIComponent(m[idx + 1]);
      });
      return { handler: route.handler, params };
    }
    return null;
  }
}

/**
 * Kiểm tra chuỗi hợp lệ UUID/ID để tạo ID ngắn gọn dễ đọc khi review log.
 */
export function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}
