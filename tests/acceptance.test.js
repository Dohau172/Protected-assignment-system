import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG } from '../backend/src/config.js';
import { resetDbForTests, seedDatabase, toPostgresSql, normalizePgRow } from '../backend/src/db.js';
import { createApp } from '../backend/src/app.js';
import { generateSimplePdf } from '../backend/src/utils/pdf.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pas-v16-test-'));
const dbPath = path.join(tmpDir, 'test.sqlite');
CONFIG.STORAGE_DIR = path.join(tmpDir, 'storage');

let server;
let db;
let baseUrl;

async function req(method, endpoint, { token, body, rawBody, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
  } else if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${endpoint}`, { method, headers: h, body: payload });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, headers: res.headers, data };
}

async function login(email, password = 'Demo@123') {
  const res = await req('POST', '/api/v1/auth/login', { body: { email, password } });
  assert.equal(res.status, 200, `Login failed for ${email}`);
  return res.data.accessToken;
}

describe('SRS v1.6 — Đầy đủ 12 ca kiểm thử nghiệm thu (AT)', () => {
  let tokSv1, tokGv1, tokGv2, tokAdmin1, tokSuper1, tokSuper2;

  before(async () => {
    db = await resetDbForTests(dbPath);
    await seedDatabase(db);
    const app = await createApp({ db, seed: false, enableBackgroundSweep: false });
    server = app.server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    tokSv1 = await login('sv1@edu.vn');
    tokGv1 = await login('gv1@edu.vn');
    tokGv2 = await login('gv2@edu.vn');
    tokAdmin1 = await login('admin1@edu.vn');
    tokSuper1 = await login('superadmin1@edu.vn');
    tokSuper2 = await login('superadmin2@edu.vn');
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db?.close(); } catch { /* ignore */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('AT-CAP-01: Mở viewer trên Win 10 v2004+/11 với WDA_EXCLUDEFROMCAPTURE bật & watermark động', async () => {
    const sess = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'windows_desktop', appVersion: '1.6.0', osBuild: '10.0.22631', takeover: true },
    });
    assert.equal(sess.status, 201);

    const env = await req('POST', `/api/v1/viewer-sessions/${sess.data.sessionId}/environment-check`, {
      token: tokSv1,
      body: { status: 'OK', osBuild: '10.0.22631', appVersion: '1.6.0' },
    });
    assert.equal(env.status, 200);

    const prot = await req('POST', `/api/v1/viewer-sessions/${sess.data.sessionId}/protection-status`, {
      token: tokSv1,
      body: {
        status: 'ACTIVE',
        osBuild: '10.0.22631',
        appVersion: '1.6.0',
        clientHardening: {
          copyDisabled: true,
          contextMenuDisabled: true,
          saveShortcutBlocked: true,
          printBlocked: true,
          externalLinksBlocked: true,
          devToolsDisabled: true,
        },
      },
    });
    assert.equal(prot.status, 200);

    const content = await req('GET', `/api/v1/viewer-sessions/${sess.data.sessionId}/content`, {
      token: tokSv1,
    });
    assert.equal(content.status, 200);
    assert.match(content.headers.get('cache-control') || '', /no-store/);
    assert.ok(content.data.watermark.text.includes('SE101-BT01'));
    assert.ok(content.data.pdfBase64.length > 50);

    await req('POST', `/api/v1/viewer-sessions/${sess.data.sessionId}/close`, { token: tokSv1 });
  });

  it('AT-CAP-02: Protection API hoặc VM/RDP trả FAILED / BLOCKED / UNKNOWN → Fail-closed + Audit Log', async () => {
    const sess = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'windows_desktop', appVersion: '1.6.0', takeover: true },
    });
    assert.equal(sess.status, 201);

    const envBlocked = await req('POST', `/api/v1/viewer-sessions/${sess.data.sessionId}/environment-check`, {
      token: tokSv1,
      body: { status: 'BLOCKED', findings: ['RDP_SESSION_DETECTED'] },
    });
    assert.equal(envBlocked.status, 422);
    assert.equal(envBlocked.data.code, 'ENV_NOT_ALLOWED');

    const protFailed = await req('POST', `/api/v1/viewer-sessions/${sess.data.sessionId}/protection-status`, {
      token: tokSv1,
      body: { status: 'FAILED', errorCode: 'WDA_ERR_01' },
    });
    assert.equal(protFailed.status, 422);
    assert.equal(protFailed.data.code, 'PROTECTION_REQUIRED');

    const contentDenied = await req('GET', `/api/v1/viewer-sessions/${sess.data.sessionId}/content`, {
      token: tokSv1,
    });
    assert.equal(contentDenied.status, 422);

    await req('POST', `/api/v1/viewer-sessions/${sess.data.sessionId}/close`, { token: tokSv1 });

    const audit = await req('GET', '/api/v1/admin/audit-logs?event=ENV_CHECK_RECORDED', { token: tokAdmin1 });
    assert.ok(audit.data.items.some((a) => a.outcome === 'BLOCKED'));
  });

  it('AT-VIEW-01: Ghi nhận đầy đủ clientHardening flags & chặn DevTools/copy/in/lưu ở desktop client', async () => {
    const viewerHtml = fs.readFileSync(new URL('../desktop-client/viewer.html', import.meta.url), 'utf8');
    const mainJs = fs.readFileSync(new URL('../desktop-client/main.js', import.meta.url), 'utf8');

    assert.ok(mainJs.includes('setContentProtection(true)'));
    assert.ok(mainJs.includes('devTools: !IS_PRODUCTION'));
    assert.ok(mainJs.includes('setWindowOpenHandler'));
    assert.ok(viewerHtml.includes("'contextmenu'"));
    assert.ok(viewerHtml.includes("'copy'"));
    assert.ok(viewerHtml.includes("'dragstart'"));
  });

  it('AT-PLAT-01: Mở đề bảo vệ bằng macOS/Linux/iPad/iPhone/Android → 403 PLATFORM_NOT_SUPPORTED', async () => {
    for (const platform of ['macos', 'linux', 'ipad', 'iphone', 'android']) {
      const res = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
        token: tokSv1,
        body: { platform },
      });
      assert.equal(res.status, 403, `Expected 403 for ${platform}`);
      assert.equal(res.data.code, 'PLATFORM_NOT_SUPPORTED');
    }

    // Bài tập có protectionRequired = false vẫn mở được trên web/macOS
    const openRes = await req('POST', '/api/v1/assignments/asg_se101_02/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'macos' },
    });
    assert.equal(openRes.status, 201);
    await req('POST', `/api/v1/viewer-sessions/${openRes.data.sessionId}/close`, { token: tokSv1 });
  });

  it('AT-SES-01: Session Takeover thu hồi ngay máy cũ (410 SESSION_REVOKED_BY_TAKEOVER), mặc định 2 lần/bài', async () => {
    const s1 = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'windows_desktop', takeover: false },
    });
    assert.equal(s1.status, 201);
    const remStart = s1.data.takeoversRemaining;

    // Takeover lần 1
    const s2 = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'windows_desktop', takeover: true },
    });
    assert.equal(s2.status, 201);
    assert.equal(s2.data.previousSessionRevoked, true);
    assert.equal(s2.data.takeoversRemaining, remStart - 1);

    // Máy cũ gọi Heartbeat & Content phải nhận 410 SESSION_REVOKED_BY_TAKEOVER
    const hbOld = await req('POST', `/api/v1/viewer-sessions/${s1.data.sessionId}/heartbeat`, { token: tokSv1 });
    assert.equal(hbOld.status, 410);
    assert.equal(hbOld.data.code, 'SESSION_REVOKED_BY_TAKEOVER');

    const ctOld = await req('GET', `/api/v1/viewer-sessions/${s1.data.sessionId}/content`, { token: tokSv1 });
    assert.equal(ctOld.status, 410);

    // Takeover lần 2 (đạt ngưỡng mặc định 2 lần)
    const s3 = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'windows_desktop', takeover: true },
    });
    assert.equal(s3.status, 201);
    assert.equal(s3.data.takeoversRemaining, 0);

    // Takeover lần 3 → 409 TAKEOVER_LIMIT_EXCEEDED
    const s4 = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'windows_desktop', takeover: true },
    });
    assert.equal(s4.status, 409);
    assert.equal(s4.data.code, 'TAKEOVER_LIMIT_EXCEEDED');

    // GV bấm force-terminate phiên treo
    const ft = await req('POST', `/api/v1/viewer-sessions/${s3.data.sessionId}/force-terminate`, { token: tokGv1 });
    assert.equal(ft.status, 200);
    assert.equal(ft.data.state, 'FORCE_TERMINATED');
  });

  it('AT-SES-02: Mất kết nối mạng 15s (ACTIVE), 60s (RECONNECTING), 150s (NEEDS_REVIEW)', async () => {
    const sess = await req('POST', '/api/v1/assignments/asg_se101_01/viewer-sessions', {
      token: tokSv1,
      body: { platform: 'windows_desktop' },
    });
    const sid = sess.data.sessionId;

    // 15s
    await db.run('UPDATE viewer_sessions SET lastHeartbeatAt = ? WHERE id = ?', [
      new Date(Date.now() - 15_000).toISOString(), sid,
    ]);
    const h1 = await req('POST', `/api/v1/viewer-sessions/${sid}/heartbeat`, { token: tokSv1 });
    assert.equal(h1.data.previousState, 'ACTIVE');

    // 60s
    await db.run('UPDATE viewer_sessions SET lastHeartbeatAt = ? WHERE id = ?', [
      new Date(Date.now() - 60_000).toISOString(), sid,
    ]);
    const h2 = await req('POST', `/api/v1/viewer-sessions/${sid}/heartbeat`, { token: tokSv1 });
    assert.equal(h2.data.previousState, 'RECONNECTING');

    // 150s
    await db.run('UPDATE viewer_sessions SET lastHeartbeatAt = ? WHERE id = ?', [
      new Date(Date.now() - 150_000).toISOString(), sid,
    ]);
    const h3 = await req('POST', `/api/v1/viewer-sessions/${sid}/heartbeat`, { token: tokSv1 });
    assert.equal(h3.data.previousState, 'NEEDS_REVIEW');

    await req('POST', `/api/v1/viewer-sessions/${sid}/close`, { token: tokSv1 });
  });

  it('AT-EXC-01: Ngoại lệ 6 bước — 10 phút Admin thường duyệt; 45 phút yêu cầu canApproveEscalation', async () => {
    // 10 phút (<=15)
    const e10 = await req('POST', '/api/v1/exceptions', {
      token: tokGv1,
      body: {
        studentId: 'usr_sv1',
        assignmentId: 'asg_se101_01',
        scope: 'EXTEND_DEADLINE',
        reason: 'Rớt mạng ngắn hạn',
        requestedExtraMinutes: 10,
      },
    });
    assert.equal(e10.status, 201);
    assert.equal(e10.data.status, 'PENDING_ADMIN');

    const ap10 = await req('POST', `/api/v1/exceptions/${e10.data.id}/approve`, {
      token: tokAdmin1,
      body: { reason: 'OK trong ngưỡng' },
    });
    assert.equal(ap10.status, 200);

    const applied = await req('POST', `/api/v1/exceptions/${e10.data.id}/apply`, {
      token: tokGv1,
      body: { validHours: 24 },
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.data.status, 'APPLIED');

    // 45 phút (>15)
    const e45 = await req('POST', '/api/v1/exceptions', {
      token: tokGv1,
      body: {
        studentId: 'usr_sv1',
        assignmentId: 'asg_se101_01',
        scope: 'EXTEND_DEADLINE',
        reason: 'Sự cố mất điện',
        requestedExtraMinutes: 45,
      },
    });
    assert.equal(e45.status, 201);
    assert.equal(e45.data.status, 'PENDING_ESCALATION');

    const denied = await req('POST', `/api/v1/exceptions/${e45.data.id}/approve`, {
      token: tokAdmin1,
      body: { reason: 'Thử duyệt vượt ngưỡng' },
    });
    assert.equal(denied.status, 422);
    assert.equal(denied.data.code, 'APPROVAL_LEVEL_REQUIRED');

    const escalatedOk = await req('POST', `/api/v1/exceptions/${e45.data.id}/approve`, {
      token: tokSuper1,
      body: { reason: 'Admin cấp cao duyệt 45 phút' },
    });
    assert.equal(escalatedOk.status, 200);
  });

  it('AT-DOC-01: Chặn ZIP, >20MB, >5 file, tổng >50MB; DOCX lỗi convert chặn publish (409 CONVERSION_FAILED)', async () => {
    // ZIP → 415
    const zipRes = await req('POST', '/api/v1/assignments/asg_se101_01/submissions/presign', {
      token: tokSv1,
      body: { files: [{ fileName: 'baitap.zip', sizeBytes: 1024 }] },
    });
    assert.equal(zipRes.status, 415);
    assert.equal(zipRes.data.code, 'UNSUPPORTED_FILE_TYPE');

    // >20MB → 413
    const bigRes = await req('POST', '/api/v1/assignments/asg_se101_01/submissions/presign', {
      token: tokSv1,
      body: { files: [{ fileName: 'big.pdf', sizeBytes: 21 * 1024 * 1024 }] },
    });
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.data.code, 'FILE_LIMIT_EXCEEDED');

    // >5 file → 413
    const manyRes = await req('POST', '/api/v1/assignments/asg_se101_01/submissions/presign', {
      token: tokSv1,
      body: { files: Array.from({ length: 6 }, (_, i) => ({ fileName: `f${i}.pdf`, sizeBytes: 1024 })) },
    });
    assert.equal(manyRes.status, 413);

    // Tổng >50MB → 413
    const totalRes = await req('POST', '/api/v1/assignments/asg_se101_01/submissions/presign', {
      token: tokSv1,
      body: {
        files: [
          { fileName: 'a.pdf', sizeBytes: 18 * 1024 * 1024 },
          { fileName: 'b.pdf', sizeBytes: 18 * 1024 * 1024 },
          { fileName: 'c.pdf', sizeBytes: 18 * 1024 * 1024 },
        ],
      },
    });
    assert.equal(totalRes.status, 413);

    // DOCX lỗi chuyển đổi chặn phát hành
    const asg = await req('POST', '/api/v1/assignments', {
      token: tokGv1,
      body: { classId: 'cls_se101', title: 'Test DOCX Fail', maxTakeovers: 2 },
    });
    const srcFail = await req('POST', `/api/v1/assignments/${asg.data.id}/source`, {
      token: tokGv1,
      body: {
        fileName: 'de_loi.docx',
        contentBase64: Buffer.from('__CORRUPT_DOCX__not_a_zip').toString('base64'),
      },
    });
    assert.equal(srcFail.data.conversionStatus, 'FAILED');

    const pubFail = await req('POST', `/api/v1/assignments/${asg.data.id}/publish`, { token: tokGv1 });
    assert.equal(pubFail.status, 409);
    assert.equal(pubFail.data.code, 'CONVERSION_FAILED');
  });

  it('AT-GRADE-01: Điểm Draft sinh viên không thấy; chỉ thấy khi GV Publish', async () => {
    const pdfBuf = generateSimplePdf({ title: 'BAI LAM SV1', lines: ['Noi dung bai lam.'] });
    const pre = await req('POST', '/api/v1/assignments/asg_se101_01/submissions/presign', {
      token: tokSv1,
      body: { files: [{ fileName: 'bailam.pdf', sizeBytes: pdfBuf.length }] },
    });
    assert.equal(pre.status, 201);

    const put = await req('PUT', pre.data.files[0].uploadUrl, { rawBody: pdfBuf });
    assert.equal(put.status, 200);

    const comp = await req('POST', '/api/v1/assignments/asg_se101_01/submissions/complete', {
      token: tokSv1,
      body: { presignId: pre.data.presignId },
    });
    assert.equal(comp.status, 201);
    const subId = comp.data.id;

    // GV lưu điểm Draft
    const draft = await req('PUT', `/api/v1/submissions/${subId}/grade`, {
      token: tokGv1,
      body: { score: 8.5, feedback: 'Tốt nhưng cần bổ sung sơ đồ.' },
    });
    assert.equal(draft.status, 200);
    assert.equal(draft.data.gradeStatus, 'DRAFT');

    // SV chưa thấy điểm
    const svBefore = await req('GET', '/api/v1/assignments/asg_se101_01/submissions', { token: tokSv1 });
    const rowBefore = svBefore.data.items.find((s) => s.id === subId);
    assert.equal(rowBefore.gradeScore, null);
    assert.equal(rowBefore.gradeStatus, 'NONE');

    // GV Publish
    const pub = await req('POST', `/api/v1/submissions/${subId}/publish-grade`, { token: tokGv1 });
    assert.equal(pub.status, 200);
    assert.equal(pub.data.gradeStatus, 'PUBLISHED');

    // SV đã thấy điểm
    const svAfter = await req('GET', '/api/v1/assignments/asg_se101_01/submissions', { token: tokSv1 });
    const rowAfter = svAfter.data.items.find((s) => s.id === subId);
    assert.equal(rowAfter.gradeScore, 8.5);
    assert.equal(rowAfter.gradeStatus, 'PUBLISHED');
  });

  it('AT-RBAC-01: Chặn GV lớp khác xem chéo bài nộp / Audit Log (403 FORBIDDEN + Audit Log)', async () => {
    const crossSubs = await req('GET', '/api/v1/assignments/asg_se101_01/submissions', { token: tokGv2 });
    assert.equal(crossSubs.status, 403);
    assert.equal(crossSubs.data.code, 'FORBIDDEN');

    const crossAudit = await req('GET', '/api/v1/classes/cls_se101/audit-logs', { token: tokGv2 });
    assert.equal(crossAudit.status, 403);
    assert.equal(crossAudit.data.code, 'FORBIDDEN');

    const logs = await req('GET', '/api/v1/admin/audit-logs?event=UNAUTHORIZED_ACCESS_ATTEMPT', { token: tokAdmin1 });
    assert.ok(logs.data.items.some((a) => a.actorId === 'usr_gv2' && a.outcome === 'DENIED'));
  });

  it('AT-ADMIN-01: Admin chưa có Break-glass bị 403 BREAK_GLASS_REQUIRED; tự duyệt bị 403 SELF_APPROVAL_NOT_ALLOWED', async () => {
    const blocked = await req('GET', '/api/v1/assignments/asg_se101_01/submissions', { token: tokSuper1 });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.code, 'BREAK_GLASS_REQUIRED');

    const bgReq = await req('POST', '/api/v1/admin/academic-access-requests', {
      token: tokSuper1,
      body: { reason: 'Xác minh khiếu nại điểm SE101', requestedHours: 24, targetAssignmentId: 'asg_se101_01' },
    });
    assert.equal(bgReq.status, 201);

    // Tự duyệt → 403 SELF_APPROVAL_NOT_ALLOWED
    const selfAp = await req('POST', `/api/v1/admin/academic-access-requests/${bgReq.data.id}/approve`, {
      token: tokSuper1,
      body: {},
    });
    assert.equal(selfAp.status, 403);
    assert.equal(selfAp.data.code, 'SELF_APPROVAL_NOT_ALLOWED');

    // Admin cấp cao thứ 2 phê duyệt → 200
    const peerAp = await req('POST', `/api/v1/admin/academic-access-requests/${bgReq.data.id}/approve`, {
      token: tokSuper2,
      body: { reason: 'Đã xác nhận biên bản khiếu nại' },
    });
    assert.equal(peerAp.status, 200);

    // Giờ Super1 xem được bài nộp
    const allowed = await req('GET', '/api/v1/assignments/asg_se101_01/submissions', { token: tokSuper1 });
    assert.equal(allowed.status, 200);
  });

  it('AT-PERF-01: Grace window 120s chỉ cho phiên đã presign trước dueAt + kiểm tra độ trễ đọc API', async () => {
    const asg = await req('POST', '/api/v1/assignments', {
      token: tokGv1,
      body: {
        classId: 'cls_se101',
        title: 'Test Grace Window 120s',
        latePolicy: 'LOCK',
        dueAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const pdfBuf = generateSimplePdf({ title: 'GRACE TEST', lines: ['OK'] });
    await req('POST', `/api/v1/assignments/${asg.data.id}/source`, {
      token: tokGv1,
      body: { fileName: 'de.pdf', contentBase64: pdfBuf.toString('base64') },
    });
    await req('GET', `/api/v1/assignments/${asg.data.id}/preview?confirm=true`, { token: tokGv1 });
    await req('POST', `/api/v1/assignments/${asg.data.id}/publish`, { token: tokGv1 });

    // Presign TRƯỚC dueAt
    const pre = await req('POST', `/api/v1/assignments/${asg.data.id}/submissions/presign`, {
      token: tokSv1,
      body: { files: [{ fileName: 'sat_gio.pdf', sizeBytes: pdfBuf.length }] },
    });
    assert.equal(pre.status, 201);
    await req('PUT', pre.data.files[0].uploadUrl, { rawBody: pdfBuf });

    // Giả lập đồng hồ đã qua dueAt 60 giây (vẫn nằm trong grace window 120 giây)
    const fakeDueAt = new Date(Date.now() - 60_000).toISOString();
    const fakeCreatedBeforeDue = new Date(Date.now() - 90_000).toISOString();
    await db.run('UPDATE assignments SET dueAt = ? WHERE id = ?', [fakeDueAt, asg.data.id]);
    await db.run('UPDATE presign_sessions SET createdAt = ?, dueAtSnapshot = ? WHERE id = ?', [
      fakeCreatedBeforeDue, fakeDueAt, pre.data.presignId,
    ]);

    // Complete trong grace window 120s → THÀNH CÔNG & không gắn LATE
    const comp = await req('POST', `/api/v1/assignments/${asg.data.id}/submissions/complete`, {
      token: tokSv1,
      body: { presignId: pre.data.presignId },
    });
    assert.equal(comp.status, 201);
    assert.equal(comp.data.withinGraceWindow, true);
    assert.equal(comp.data.isLate, false);

    // Presign MỚI sau dueAt → BỊ CHẶN vì latePolicy = LOCK
    const latePre = await req('POST', `/api/v1/assignments/${asg.data.id}/submissions/presign`, {
      token: tokSv1,
      body: { files: [{ fileName: 'tre.pdf', sizeBytes: pdfBuf.length }] },
    });
    assert.equal(latePre.status, 403);
    assert.equal(latePre.data.code, 'DEADLINE_PASSED');

    // Kiểm tra độ trễ đọc đồng thời (smoke benchmark: 50 request đồng thời < 2s)
    const t0 = Date.now();
    await Promise.all(
      Array.from({ length: 50 }, () => req('GET', '/api/v1/assignments', { token: tokSv1 }))
    );
    assert.ok(Date.now() - t0 < 2000, 'API đọc đồng thời phải < 2s');
  });

  it('PG-ADAPTER: Chuyển đổi placeholder ? -> $1/$2 và chuẩn hóa tên cột lowercase -> camelCase', () => {
    const pgSql = toPostgresSql("SELECT * FROM users WHERE email = ? AND role = 'Admin?' AND isActive = ?");
    assert.equal(pgSql, "SELECT * FROM users WHERE email = $1 AND role = 'Admin?' AND isActive = $2");

    const normalized = normalizePgRow({
      id: 'usr_1',
      fullname: 'Nguyễn A',
      subpermissions: '[]',
      protectionrequired: 1,
      cnt: '5',
      maxver: '2',
    });
    assert.equal(normalized.fullName, 'Nguyễn A');
    assert.equal(normalized.subPermissions, '[]');
    assert.equal(normalized.protectionRequired, 1);
    assert.equal(normalized.cnt, 5);
    assert.equal(normalized.maxVer, 2);
  });
});
