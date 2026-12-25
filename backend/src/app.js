import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CONFIG } from './config.js';
import { getDb, seedDatabase } from './db.js';
import { Router, createRequestId, sendError } from './utils/http.js';
import { sweepExpiredExceptions, sweepExpiredViewerSessions } from './services/viewerState.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerClassRoutes } from './routes/classes.js';
import { registerAssignmentRoutes } from './routes/assignments.js';
import { registerViewerSessionRoutes } from './routes/viewerSessions.js';
import { registerSubmissionRoutes } from './routes/submissions.js';
import { registerExceptionRoutes } from './routes/exceptions.js';
import { registerAdminRoutes } from './routes/admin.js';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function serveStaticWebPortal(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fullPath = path.resolve(CONFIG.WEB_PORTAL_DIR, rel);
  if (!fullPath.startsWith(path.resolve(CONFIG.WEB_PORTAL_DIR))) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }
  const candidate = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()
    ? fullPath
    : path.join(CONFIG.WEB_PORTAL_DIR, 'index.html');

  if (!fs.existsSync(candidate)) return false;
  const ext = path.extname(candidate).toLowerCase();
  const data = fs.readFileSync(candidate);
  res.writeHead(200, {
    'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
  return true;
}

/**
 * Tạo HTTP server và gắn toàn bộ route /api/v1 + phục vụ Web Portal.
 * Tự động chọn PostgreSQL (nếu có DATABASE_URL) hoặc SQLite (local/test).
 */
export async function createApp({ db = null, seed = true, enableBackgroundSweep = true } = {}) {
  const database = db || (await getDb());
  if (seed) await seedDatabase(database);

  const router = new Router();
  registerAuthRoutes(router, database);
  registerClassRoutes(router, database);
  registerAssignmentRoutes(router, database);
  registerViewerSessionRoutes(router, database);
  registerSubmissionRoutes(router, database);
  registerExceptionRoutes(router, database);
  registerAdminRoutes(router, database);

  let sweepTimer = null;
  if (enableBackgroundSweep) {
    sweepTimer = setInterval(async () => {
      try {
        await sweepExpiredViewerSessions(database);
        await sweepExpiredExceptions(database);
      } catch {
        // Bỏ qua nếu server đang đóng
      }
    }, 15_000);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
  }

  const server = http.createServer(async (req, res) => {
    const requestId = req.headers['x-request-id'] || createRequestId();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname.startsWith('/api/v1/')) {
      const matched = router.match(req.method || 'GET', pathname);
      if (!matched) {
        sendError(
          res,
          { status: 404, code: 'NOT_FOUND', message: `Không tìm thấy API ${req.method} ${pathname}` },
          requestId
        );
        return;
      }
      try {
        await matched.handler({
          req,
          res,
          params: matched.params,
          query: parsedUrl.searchParams,
          requestId,
        });
      } catch (err) {
        sendError(res, err, requestId);
      }
      return;
    }

    if (!serveStaticWebPortal(res, pathname)) {
      res.writeHead(404);
      res.end('Web Portal not found');
    }
  });

  server.on('close', () => {
    if (sweepTimer) clearInterval(sweepTimer);
  });

  return { server, db: database };
}
