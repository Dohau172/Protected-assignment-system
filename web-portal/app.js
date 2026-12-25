/**
 * Web Portal SPA (Vanilla JS ES Module - không cần build step).
 * Bám sát toàn bộ quy ước API Specification v1.6.
 */
const API_BASE = '/api/v1';

const state = {
  token: localStorage.getItem('pas_access_token') || '',
  refreshToken: localStorage.getItem('pas_refresh_token') || '',
  user: null,
  config: null,
  currentTab: 'dashboard',
};

const el = (id) => document.getElementById(id);

function showToast(msg, type = 'info') {
  const toast = el('toast');
  toast.textContent = msg;
  toast.className = `toast ${type}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 4000);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('vi-VN');
}

function fmtBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body && typeof options.body === 'object' && !(options.body instanceof Blob)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    let errData = { code: `HTTP_${res.status}`, message: res.statusText };
    if (contentType.includes('application/json')) {
      errData = await res.json();
    }
    const err = new Error(`[${errData.code}] ${errData.message}`);
    err.status = res.status;
    err.code = errData.code;
    throw err;
  }
  if (contentType.includes('application/json')) return res.json();
  return res;
}

function openModal(title, htmlContent) {
  el('modal-title').textContent = title;
  el('modal-body').innerHTML = htmlContent;
  el('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  el('modal-backdrop').classList.add('hidden');
  el('modal-body').innerHTML = '';
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      resolve(str.split(',')[1] || '');
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function buildNavItems() {
  const role = state.user.role;
  const items = [
    { id: 'dashboard', label: 'Tổng quan' },
    { id: 'assignments', label: 'Bài tập & Nộp bài' },
  ];
  if (role === 'Lecturer' || role === 'Admin') {
    items.push({ id: 'exceptions', label: 'Ngoại lệ (6 bước)' });
  }
  if (role === 'Admin') {
    items.push({ id: 'break-glass', label: 'Break-glass (2 người)' });
    items.push({ id: 'admin-users', label: 'Quản lý User / Lớp' });
    items.push({ id: 'audit', label: 'System Audit Log' });
  }
  if (role === 'Lecturer') {
    items.push({ id: 'audit', label: 'Audit Log lớp' });
  }
  items.push({ id: 'profile', label: 'Hồ sơ cá nhân' });
  return items;
}

function renderSidebar() {
  const u = state.user;
  const perms = (u.subPermissions || []).join(', ');
  el('user-card').innerHTML = `
    <div class="user-name">${escapeHtml(u.fullName)}</div>
    <div class="user-meta">${escapeHtml(u.role)}${u.studentCode ? ` · ${escapeHtml(u.studentCode)}` : ''}</div>
    ${perms ? `<div class="user-meta" style="color:#93c5fd;margin-top:4px">${escapeHtml(perms)}</div>` : ''}
  `;

  const nav = buildNavItems();
  el('nav-links').innerHTML = nav
    .map(
      (n) =>
        `<button class="nav-btn ${state.currentTab === n.id ? 'active' : ''}" data-tab="${n.id}">${n.label}</button>`
    )
    .join('');

  el('nav-links').querySelectorAll('.nav-btn').forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  if (state.config) {
    el('config-badges').innerHTML = `
      <span class="badge badge-info">Takeover mặc định: ${state.config.maxTakeoversDefault}</span>
      <span class="badge badge-warning">Grace: ${state.config.uploadGraceWindowSeconds}s</span>
      <span class="badge badge-neutral">Ngưỡng ngoại lệ: ${state.config.exceptionThresholdMinutes} phút</span>
    `;
  }
}

async function switchTab(tab) {
  state.currentTab = tab;
  renderSidebar();
  const container = el('view-container');
  container.innerHTML = '<div class="card">Đang tải...</div>';
  try {
    if (tab === 'dashboard') await renderDashboard(container);
    else if (tab === 'assignments') await renderAssignments(container);
    else if (tab === 'exceptions') await renderExceptions(container);
    else if (tab === 'break-glass') await renderBreakGlass(container);
    else if (tab === 'admin-users') await renderAdminUsers(container);
    else if (tab === 'audit') await renderAuditLogs(container);
    else if (tab === 'profile') renderProfile(container);
  } catch (err) {
    container.innerHTML = `<div class="alert alert-danger">${escapeHtml(err.message)}</div>`;
    showToast(err.message, 'error');
  }
}

/* ==================== DASHBOARD ==================== */
async function renderDashboard(container) {
  el('page-title').textContent = 'Tổng quan hệ thống';
  el('page-subtitle').textContent = `Xin chào ${state.user.fullName} (${state.user.role})`;

  const [{ items: classes }, { items: assignments }] = await Promise.all([
    api('/classes'),
    api('/assignments'),
  ]);

  const protectedCount = assignments.filter((a) => a.protectionRequired).length;
  container.innerHTML = `
    <div class="alert alert-info">
      <strong>Lưu ý nền tảng (FR-PLAT-01):</strong> Trình duyệt web này chỉ dùng cho chức năng Portal.
      Các bài tập đánh dấu <code>protectionRequired = true</code> bắt buộc mở bằng <strong>Windows Desktop App</strong>
      có kích hoạt <code>WDA_EXCLUDEFROMCAPTURE</code>.
    </div>
    <div class="grid-3" style="margin-bottom:18px">
      <div class="stat-card"><div class="stat-label">Lớp học</div><div class="stat-value">${classes.length}</div></div>
      <div class="stat-card"><div class="stat-label">Bài tập</div><div class="stat-value">${assignments.length}</div></div>
      <div class="stat-card"><div class="stat-label">Đề có bảo vệ</div><div class="stat-value">${protectedCount}</div></div>
    </div>
    <div class="card">
      <h3>Danh sách lớp học</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Mã lớp</th><th>Tên lớp</th><th>Học kỳ</th><th>Giảng viên</th><th>Sĩ số</th><th>Bài tập</th></tr></thead>
          <tbody>
            ${classes
              .map(
                (c) => `<tr>
                  <td><strong>${escapeHtml(c.code)}</strong></td>
                  <td>${escapeHtml(c.name)}</td>
                  <td>${escapeHtml(c.term)}</td>
                  <td>${escapeHtml(c.lecturerName || '')}</td>
                  <td>${c.studentCount}</td>
                  <td>${c.assignmentCount}</td>
                </tr>`
              )
              .join('') || '<tr><td colspan="6">Chưa có lớp học.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

/* ==================== ASSIGNMENTS ==================== */
async function renderAssignments(container) {
  el('page-title').textContent = 'Bài tập & Nộp bài';
  el('page-subtitle').textContent =
    state.user.role === 'Student'
      ? 'Xem đề (tùy cờ protectionRequired), nộp file trực tiếp qua presigned URL và xem điểm Published.'
      : 'Quản lý đề bài, chuyển đổi DOCX→PDF, kiểm soát phát hành, chấm điểm Draft/Published.';

  const [{ items: assignments }, { items: classes }] = await Promise.all([
    api('/assignments'),
    api('/classes'),
  ]);

  let createHtml = '';
  if (state.user.role === 'Lecturer') {
    createHtml = `
      <div class="card">
        <h3>Tạo bài tập mới (FR-ASG-01)</h3>
        <form id="create-asg-form" class="form-stack">
          <div class="form-grid">
            <label>Lớp học
              <select name="classId" required>
                ${classes.map((c) => `<option value="${c.id}">${escapeHtml(c.code)} - ${escapeHtml(c.name)}</option>`).join('')}
              </select>
            </label>
            <label>Mã bài tập <input name="code" placeholder="SE101-BT03" /></label>
            <label>Tiêu đề <input name="title" required placeholder="Bài tập phân tích bảo mật" /></label>
            <label>Hạn nộp (dueAt) <input name="dueAt" type="datetime-local" /></label>
            <label>maxTakeovers (0–5) <input name="maxTakeovers" type="number" min="0" max="5" value="2" /></label>
            <label>Chính sách nộp trễ
              <select name="latePolicy">
                <option value="LOCK">LOCK (khóa nộp)</option>
                <option value="ALLOW_WITH_LATE_FLAG">ALLOW_WITH_LATE_FLAG</option>
              </select>
            </label>
            <label class="inline-check"><input name="protectionRequired" type="checkbox" checked /> Yêu cầu bảo vệ Windows App</label>
            <label class="inline-check"><input name="allowResubmit" type="checkbox" checked /> Cho phép nộp lại</label>
          </div>
          <label>Mô tả <textarea name="description" rows="2"></textarea></label>
          <div><button type="submit" class="btn btn-primary">Tạo bài tập (Draft)</button></div>
        </form>
      </div>
    `;
  }

  container.innerHTML = `
    ${createHtml}
    <div class="card">
      <h3>Danh sách bài tập</h3>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Mã / Tiêu đề</th>
              <th>Lớp</th>
              <th>Bảo vệ</th>
              <th>Hạn nộp</th>
              <th>Trạng thái</th>
              <th>Hành động</th>
            </tr>
          </thead>
          <tbody>
            ${assignments
              .map((a) => {
                const protBadge = a.protectionRequired
                  ? '<span class="badge badge-danger">Windows App</span>'
                  : '<span class="badge badge-success">Mở tự do</span>';
                const statusBadge =
                  a.status === 'PUBLISHED'
                    ? '<span class="badge badge-success">PUBLISHED</span>'
                    : `<span class="badge badge-warning">DRAFT (${escapeHtml(a.conversionStatus)})</span>`;
                const gradeLine =
                  state.user.role === 'Student' && a.publishedGrade
                    ? `<div style="margin-top:4px"><span class="badge badge-info">Điểm: ${a.publishedGrade.gradeScore}/10</span></div>`
                    : '';
                return `<tr>
                  <td>
                    <strong>${escapeHtml(a.code)}</strong> — ${escapeHtml(a.title)}
                    <div class="muted" style="font-size:12px">Takeover: ${a.maxTakeovers} | ${escapeHtml(a.latePolicy)}</div>
                    ${gradeLine}
                  </td>
                  <td>${escapeHtml(a.classCode || a.classId)}</td>
                  <td>${protBadge}</td>
                  <td>${fmtDate(a.effectiveDueAt || a.dueAt)}</td>
                  <td>${statusBadge}</td>
                  <td>
                    <div class="btn-group">
                      <button class="btn btn-sm btn-ghost" data-act="open-viewer" data-id="${a.id}" data-prot="${a.protectionRequired}">Mở đề (Web)</button>
                      ${state.user.role === 'Student' ? `<button class="btn btn-sm btn-primary" data-act="submit-modal" data-id="${a.id}" data-title="${escapeHtml(a.title)}">Nộp bài</button>` : ''}
                      ${state.user.role === 'Lecturer' ? `
                        <button class="btn btn-sm btn-ghost" data-act="upload-source" data-id="${a.id}">Tải đề PDF/DOCX</button>
                        <button class="btn btn-sm btn-ghost" data-act="preview-source" data-id="${a.id}">Preview</button>
                        ${a.status !== 'PUBLISHED' ? `<button class="btn btn-sm btn-success" data-act="publish" data-id="${a.id}">Phát hành</button>` : ''}
                        <button class="btn btn-sm btn-ghost" data-act="sessions" data-id="${a.id}">Phiên xem</button>
                      ` : ''}
                      <button class="btn btn-sm btn-ghost" data-act="submissions" data-id="${a.id}" data-title="${escapeHtml(a.title)}">
                        ${state.user.role === 'Student' ? 'Lịch sử nộp' : 'Bài nộp & Chấm'}
                      </button>
                    </div>
                  </td>
                </tr>`;
              })
              .join('') || '<tr><td colspan="6">Chưa có bài tập.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const form = el('create-asg-form');
  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      try {
        await api('/assignments', {
          method: 'POST',
          body: {
            classId: fd.get('classId'),
            code: fd.get('code'),
            title: fd.get('title'),
            description: fd.get('description'),
            dueAt: fd.get('dueAt') ? new Date(fd.get('dueAt')).toISOString() : undefined,
            maxTakeovers: Number(fd.get('maxTakeovers')),
            latePolicy: fd.get('latePolicy'),
            protectionRequired: fd.get('protectionRequired') === 'on',
            allowResubmit: fd.get('allowResubmit') === 'on',
          },
        });
        showToast('Đã tạo bài tập Draft. Tiếp theo hãy tải file đề và xem trước trước khi phát hành!', 'success');
        renderAssignments(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  }

  container.querySelectorAll('[data-act]').forEach((btn) => {
    btn.onclick = () => handleAssignmentAction(btn.dataset, container);
  });
}

async function handleAssignmentAction(ds, container) {
  const { act, id, title } = ds;
  try {
    if (act === 'open-viewer') {
      // Thử mở đề từ nền tảng web → bài bảo vệ sẽ bị Backend chặn 403 PLATFORM_NOT_SUPPORTED (AT-PLAT-01)
      const sess = await api(`/assignments/${id}/viewer-sessions`, {
        method: 'POST',
        body: { platform: 'web', appVersion: '1.6.0', takeover: false },
      });
      const content = await api(`/viewer-sessions/${sess.sessionId}/content`);
      const blob = b64ToBlob(content.pdfBase64, 'application/pdf');
      const url = URL.createObjectURL(blob);
      openModal(
        `Xem đề: ${content.assignment.title}`,
        `<div class="alert alert-info">Watermark: <code>${escapeHtml(content.watermark.text)}</code></div>
         <iframe class="pdf-frame" src="${url}"></iframe>`
      );
    } else if (act === 'upload-source') {
      openModal(
        'Tải đề gốc PDF hoặc DOCX (≤20 MB, chặn ZIP)',
        `<form id="src-form" class="form-stack">
          <label>Chọn file đề (.pdf, .docx) <input type="file" name="file" accept=".pdf,.docx" required /></label>
          <button type="submit" class="btn btn-primary">Tải lên & Chuyển đổi PDF</button>
        </form>`
      );
      el('src-form').onsubmit = async (e) => {
        e.preventDefault();
        const file = e.target.file.files[0];
        if (!file) return;
        const contentBase64 = await fileToBase64(file);
        const r = await api(`/assignments/${id}/source`, {
          method: 'POST',
          body: { fileName: file.name, contentBase64 },
        });
        showToast(`Trạng thái chuyển đổi: ${r.conversionStatus} — ${r.message}`, r.conversionStatus === 'FAILED' ? 'error' : 'success');
        closeModal();
        renderAssignments(container);
      };
    } else if (act === 'preview-source') {
      const res = await api(`/assignments/${id}/preview?confirm=true`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      openModal(
        'Xem trước & Xác nhận đề bài (bắt buộc trước khi phát hành)',
        `<div class="alert alert-info">Đã ghi nhận <code>previewConfirmedAt</code>. Bạn có thể bấm Phát hành nếu nội dung hiển thị chính xác.</div>
         <iframe class="pdf-frame" src="${url}"></iframe>`
      );
      renderAssignments(container);
    } else if (act === 'publish') {
      await api(`/assignments/${id}/publish`, { method: 'POST', body: {} });
      showToast('Đã phát hành bài tập thành công!', 'success');
      renderAssignments(container);
    } else if (act === 'submit-modal') {
      openModal(
        `Nộp bài: ${title}`,
        `<div class="alert alert-warning">
          Chấp nhận PDF, DOCX, JPG/JPEG, PNG (≤20 MB/file, ≤5 file, tổng ≤50 MB; từ chối ZIP).
          Luồng upload đi trực tiếp qua presigned URL kèm grace window 120 giây cho phiên presign trước <code>dueAt</code>.
        </div>
        <form id="submit-form" class="form-stack">
          <label>Chọn file bài làm <input type="file" name="files" multiple required /></label>
          <button type="submit" class="btn btn-primary">Presign & Upload bài nộp</button>
        </form>`
      );
      el('submit-form').onsubmit = async (e) => {
        e.preventDefault();
        const files = Array.from(e.target.files.files || []);
        const pre = await api(`/assignments/${id}/submissions/presign`, {
          method: 'POST',
          body: { files: files.map((f) => ({ fileName: f.name, sizeBytes: f.size })) },
        });
        for (let i = 0; i < files.length; i++) {
          const putRes = await fetch(pre.files[i].uploadUrl, {
            method: 'PUT',
            body: files[i],
          });
          if (!putRes.ok) {
            const errJson = await putRes.json().catch(() => ({ message: putRes.statusText }));
            throw new Error(`[${errJson.code || putRes.status}] ${errJson.message}`);
          }
        }
        const done = await api(`/assignments/${id}/submissions/complete`, {
          method: 'POST',
          body: { presignId: pre.presignId },
        });
        showToast(
          `Nộp thành công version #${done.version}${done.isLate ? ` (LATE ${done.lateMinutes} phút)` : ''}${done.withinGraceWindow ? ' (trong grace window 120s)' : ''}!`,
          'success'
        );
        closeModal();
        renderAssignments(container);
      };
    } else if (act === 'sessions') {
      const { items } = await api(`/assignments/${id}/viewer-sessions`);
      openModal(
        'Quản lý phiên xem (Force Terminate)',
        `<div class="table-wrap"><table>
          <thead><tr><th>Sinh viên</th><th>Nền tảng</th><th>Trạng thái</th><th>Env / Protection</th><th>Heartbeat cuối</th><th></th></tr></thead>
          <tbody>
            ${items
              .map(
                (s) => `<tr>
                  <td>${escapeHtml(s.fullName)} (${escapeHtml(s.studentCode)})</td>
                  <td>${escapeHtml(s.platform)}</td>
                  <td><span class="badge badge-info">${escapeHtml(s.state)}</span></td>
                  <td>${escapeHtml(s.envStatus)} / ${escapeHtml(s.protectionStatus)}</td>
                  <td>${fmtDate(s.lastHeartbeatAt)}</td>
                  <td>${['ACTIVE', 'RECONNECTING', 'INTERRUPTED', 'NEEDS_REVIEW'].includes(s.state) ? `<button class="btn btn-sm btn-danger" data-ft="${s.id}">Force Terminate</button>` : ''}</td>
                </tr>`
              )
              .join('') || '<tr><td colspan="6">Chưa có phiên xem nào.</td></tr>'}
          </tbody>
        </table></div>`
      );
      el('modal-body').querySelectorAll('[data-ft]').forEach((b) => {
        b.onclick = async () => {
          await api(`/viewer-sessions/${b.dataset.ft}/force-terminate`, { method: 'POST', body: {} });
          showToast('Đã buộc đóng phiên xem!', 'success');
          closeModal();
        };
      });
    } else if (act === 'submissions') {
      const { items } = await api(`/assignments/${id}/submissions`);
      openModal(
        `Bài nộp: ${title}`,
        `<div class="table-wrap"><table>
          <thead><tr><th>SV / Version</th><th>File</th><th>Trạng thái</th><th>Quét mã độc</th><th>Điểm / Nhận xét</th><th>Hành động</th></tr></thead>
          <tbody>
            ${items
              .map(
                (s) => `<tr>
                  <td>
                    <strong>${escapeHtml(s.studentName)}</strong> (v${s.version})
                    <div class="muted" style="font-size:11px">${fmtDate(s.submittedAt)}</div>
                    ${s.isLate ? `<span class="badge badge-danger">LATE ${s.lateMinutes}p</span>` : ''}
                    ${s.withinGraceWindow ? '<span class="badge badge-warning">GRACE 120s</span>' : ''}
                  </td>
                  <td>${s.files.map((f) => `${escapeHtml(f.fileName)} (${fmtBytes(f.sizeBytes)})`).join('<br>')}</td>
                  <td>${escapeHtml(s.gradeStatus)}</td>
                  <td><span class="badge ${s.malwareScanStatus === 'CLEAN' ? 'badge-success' : s.malwareScanStatus === 'INFECTED' ? 'badge-danger' : 'badge-warning'}">${escapeHtml(s.malwareScanStatus)}</span></td>
                  <td>${s.gradeScore !== null ? `<strong>${s.gradeScore}/10</strong><div class="muted" style="font-size:12px">${escapeHtml(s.gradeFeedback)}</div>` : '—'}</td>
                  <td>
                    <div class="btn-group">
                      <button class="btn btn-sm btn-ghost" data-prev-sub="${s.id}">Xem bài</button>
                      ${state.user.role !== 'Student' ? `<button class="btn btn-sm btn-ghost" data-dl-sub="${s.id}">Tải gốc</button>` : ''}
                      ${state.user.role === 'Lecturer' ? `<button class="btn btn-sm btn-primary" data-grade-sub="${s.id}" data-score="${s.gradeScore ?? ''}" data-fb="${escapeHtml(s.gradeFeedback)}">Chấm</button>` : ''}
                      ${state.user.role === 'Lecturer' && s.gradeStatus === 'DRAFT' ? `<button class="btn btn-sm btn-success" data-pub-sub="${s.id}">Publish</button>` : ''}
                    </div>
                  </td>
                </tr>`
              )
              .join('') || '<tr><td colspan="6">Chưa có bài nộp nào.</td></tr>'}
          </tbody>
        </table></div>`
      );
      bindSubmissionModalActions(id, title);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function bindSubmissionModalActions(assignmentId, title) {
  el('modal-body').querySelectorAll('[data-prev-sub]').forEach((b) => {
    b.onclick = async () => {
      const res = await api(`/submissions/${b.dataset.prevSub}/preview`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
    };
  });
  el('modal-body').querySelectorAll('[data-dl-sub]').forEach((b) => {
    b.onclick = async () => {
      try {
        const res = await api(`/submissions/${b.dataset.dlSub}/download-original`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `submission_${b.dataset.dlSub}`;
        a.click();
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  });
  el('modal-body').querySelectorAll('[data-grade-sub]').forEach((b) => {
    b.onclick = async () => {
      const score = prompt('Nhập điểm (0 - 10):', b.dataset.score || '8.5');
      if (score === null) return;
      const feedback = prompt('Nhận xét cho sinh viên:', b.dataset.fb || 'Bài làm tốt.');
      try {
        await api(`/submissions/${b.dataset.gradeSub}/grade`, {
          method: 'PUT',
          body: { score: Number(score), feedback: feedback || '' },
        });
        showToast('Đã lưu điểm Draft (sinh viên chưa thấy cho tới khi Publish).', 'success');
        handleAssignmentAction({ act: 'submissions', id: assignmentId, title }, el('view-container'));
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  });
  el('modal-body').querySelectorAll('[data-pub-sub]').forEach((b) => {
    b.onclick = async () => {
      try {
        await api(`/submissions/${b.dataset.pubSub}/publish-grade`, { method: 'POST', body: {} });
        showToast('Đã công bố điểm (Published)!', 'success');
        handleAssignmentAction({ act: 'submissions', id: assignmentId, title }, el('view-container'));
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  });
}

function b64ToBlob(base64, contentType) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: contentType });
}

/* ==================== EXCEPTIONS 6 BƯỚC ==================== */
async function renderExceptions(container) {
  el('page-title').textContent = 'Quy trình xử lý ngoại lệ (6 bước)';
  el('page-subtitle').textContent = `Ngưỡng duyệt Admin thường: ≤ ${state.config?.exceptionThresholdMinutes || 15} phút. Vượt ngưỡng tự chuyển canApproveEscalation.`;

  const [{ items, thresholdMinutes }, { items: assignments }] = await Promise.all([
    api('/exceptions'),
    api('/assignments'),
  ]);

  let createCard = '';
  if (state.user.role === 'Lecturer') {
    createCard = `
      <div class="card">
        <h3>Bước 1: Giảng viên tạo yêu cầu ngoại lệ</h3>
        <form id="exc-form" class="form-stack">
          <div class="form-grid">
            <label>ID sinh viên <input name="studentId" value="usr_sv1" required /></label>
            <label>Bài tập
              <select name="assignmentId">
                ${assignments.map((a) => `<option value="${a.id}">${escapeHtml(a.code)} - ${escapeHtml(a.title)}</option>`).join('')}
              </select>
            </label>
            <label>Phạm vi áp dụng
              <select name="scope">
                <option value="EXTEND_DEADLINE">EXTEND_DEADLINE (cộng giờ)</option>
                <option value="REOPEN_ASSIGNMENT">REOPEN_ASSIGNMENT (mở lại bài)</option>
                <option value="WAIVE_ENV_BLOCK">WAIVE_ENV_BLOCK (bỏ chặn VM/RDP tạm)</option>
              </select>
            </label>
            <label>Số phút cộng thêm <input name="requestedExtraMinutes" type="number" min="0" value="10" /></label>
          </div>
          <label>Lỗi gặp phải & lý do <textarea name="reason" rows="2" required placeholder="SV mất mạng trong giờ thi"></textarea></label>
          <div><button type="submit" class="btn btn-primary">Gửi yêu cầu ngoại lệ</button></div>
        </form>
      </div>
    `;
  }

  container.innerHTML = `
    ${createCard}
    <div class="card">
      <h3>Danh sách yêu cầu ngoại lệ (ngưỡng mặc định: ${thresholdMinutes} phút)</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>SV / Bài tập</th><th>Phạm vi / Số phút</th><th>Lý do</th><th>Trạng thái</th><th>Hành động</th></tr></thead>
          <tbody>
            ${items
              .map(
                (e) => `<tr>
                  <td><strong>${escapeHtml(e.studentName)}</strong><div class="muted" style="font-size:12px">${escapeHtml(e.classCode)} · ${escapeHtml(e.assignmentTitle)}</div></td>
                  <td>${escapeHtml(e.scope)}<br><strong>+${e.requestedExtraMinutes} phút</strong>${e.requiresEscalation ? ' <span class="badge badge-danger">Escalation</span>' : ''}</td>
                  <td>${escapeHtml(e.reason)}</td>
                  <td><span class="badge ${e.status === 'APPROVED' || e.status === 'APPLIED' ? 'badge-success' : e.status === 'REJECTED' ? 'badge-danger' : 'badge-warning'}">${escapeHtml(e.status)}</span></td>
                  <td>
                    <div class="btn-group">
                      ${state.user.role === 'Admin' && e.status.startsWith('PENDING') ? `
                        <button class="btn btn-sm btn-success" data-exc-act="approve" data-id="${e.id}">Duyệt</button>
                        <button class="btn btn-sm btn-danger" data-exc-act="reject" data-id="${e.id}">Từ chối</button>
                      ` : ''}
                      ${state.user.role === 'Lecturer' && e.status === 'APPROVED' ? `
                        <button class="btn btn-sm btn-primary" data-exc-act="apply" data-id="${e.id}">Bước 4: Áp dụng</button>
                      ` : ''}
                    </div>
                  </td>
                </tr>`
              )
              .join('') || '<tr><td colspan="5">Chưa có yêu cầu ngoại lệ.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const form = el('exc-form');
  if (form) {
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      try {
        const created = await api('/exceptions', {
          method: 'POST',
          body: {
            studentId: fd.get('studentId'),
            assignmentId: fd.get('assignmentId'),
            scope: fd.get('scope'),
            requestedExtraMinutes: Number(fd.get('requestedExtraMinutes')),
            reason: fd.get('reason'),
          },
        });
        showToast(`Đã gửi yêu cầu (${created.status})`, 'success');
        renderExceptions(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  }

  container.querySelectorAll('[data-exc-act]').forEach((b) => {
    b.onclick = async () => {
      try {
        const { excAct, id } = b.dataset;
        if (excAct === 'approve') {
          await api(`/exceptions/${id}/approve`, { method: 'POST', body: { reason: 'Phê duyệt trên Web Portal' } });
          showToast('Đã phê duyệt ngoại lệ!', 'success');
        } else if (excAct === 'reject') {
          const reason = prompt('Nhập lý do từ chối:');
          if (!reason) return;
          await api(`/exceptions/${id}/reject`, { method: 'POST', body: { reason } });
          showToast('Đã từ chối ngoại lệ.', 'success');
        } else if (excAct === 'apply') {
          await api(`/exceptions/${id}/apply`, { method: 'POST', body: { validHours: 24 } });
          showToast('Đã áp dụng ngoại lệ cho sinh viên!', 'success');
        }
        renderExceptions(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  });
}

/* ==================== BREAK-GLASS ==================== */
async function renderBreakGlass(container) {
  el('page-title').textContent = 'Break-glass (Kiểm soát chéo 2 người)';
  el('page-subtitle').textContent = 'Admin không được xem đề/bài nộp/điểm mặc định và nghiêm cấm tự duyệt chính mình (403 SELF_APPROVAL_NOT_ALLOWED).';

  const { items } = await api('/admin/academic-access-requests');
  container.innerHTML = `
    <div class="card">
      <h3>Tạo yêu cầu Break-glass tạm thời (Just-in-Time)</h3>
      <form id="bg-form" class="form-stack">
        <div class="form-grid">
          <label>Lý do kiểm tra học vụ <input name="reason" required placeholder="Hỗ trợ xác minh khiếu nại điểm lớp SE101" /></label>
          <label>Thời hạn (giờ, mặc định 24h) <input name="requestedHours" type="number" min="1" max="72" value="24" /></label>
        </div>
        <div><button type="submit" class="btn btn-primary">Gửi yêu cầu Break-glass</button></div>
      </form>
    </div>
    <div class="card">
      <h3>Danh sách yêu cầu</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Người yêu cầu</th><th>Lý do</th><th>Thời hạn</th><th>Trạng thái</th><th>Người duyệt</th><th>Hành động</th></tr></thead>
          <tbody>
            ${items
              .map(
                (r) => `<tr>
                  <td>${escapeHtml(r.requesterName || r.requesterId)}</td>
                  <td>${escapeHtml(r.reason)}</td>
                  <td>${r.requestedHours}h${r.expiresAt ? `<div class="muted" style="font-size:11px">Hết hạn: ${fmtDate(r.expiresAt)}</div>` : ''}</td>
                  <td><span class="badge ${r.status === 'APPROVED' ? 'badge-success' : r.status === 'REJECTED' ? 'badge-danger' : 'badge-warning'}">${escapeHtml(r.status)}</span></td>
                  <td>${escapeHtml(r.approverName || '—')}</td>
                  <td>
                    ${r.status === 'PENDING' ? `
                      <div class="btn-group">
                        <button class="btn btn-sm btn-success" data-bg-act="approve" data-id="${r.id}">Phê duyệt</button>
                        <button class="btn btn-sm btn-danger" data-bg-act="reject" data-id="${r.id}">Từ chối</button>
                      </div>
                    ` : ''}
                  </td>
                </tr>`
              )
              .join('') || '<tr><td colspan="6">Chưa có yêu cầu Break-glass.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;

  el('bg-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/admin/academic-access-requests', {
        method: 'POST',
        body: { reason: fd.get('reason'), requestedHours: Number(fd.get('requestedHours')) },
      });
      showToast('Đã gửi yêu cầu Break-glass. Cần Admin khác có canApproveBreakGlass phê duyệt.', 'success');
      renderBreakGlass(container);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  container.querySelectorAll('[data-bg-act]').forEach((b) => {
    b.onclick = async () => {
      try {
        if (b.dataset.bgAct === 'approve') {
          await api(`/admin/academic-access-requests/${b.dataset.id}/approve`, { method: 'POST', body: {} });
          showToast('Đã phê duyệt Break-glass!', 'success');
        } else {
          const reason = prompt('Lý do từ chối:');
          if (!reason) return;
          await api(`/admin/academic-access-requests/${b.dataset.id}/reject`, { method: 'POST', body: { reason } });
          showToast('Đã từ chối yêu cầu.', 'success');
        }
        renderBreakGlass(container);
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  });
}

/* ==================== ADMIN USERS ==================== */
async function renderAdminUsers(container) {
  el('page-title').textContent = 'Quản lý Người dùng & Lớp học';
  el('page-subtitle').textContent = '3 role gốc (Student, Lecturer, Admin) + 2 quyền phụ cho Admin cấp cao.';

  const [{ items: users }] = await Promise.all([api('/admin/users')]);
  container.innerHTML = `
    <div class="card">
      <h3>Danh sách tài khoản</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Họ tên</th><th>Email</th><th>Role</th><th>Sub-permissions</th><th>Đơn vị</th></tr></thead>
          <tbody>
            ${users
              .map(
                (u) => `<tr>
                  <td><code>${escapeHtml(u.id)}</code></td>
                  <td>${escapeHtml(u.fullName)}</td>
                  <td>${escapeHtml(u.email)}</td>
                  <td><span class="badge badge-info">${escapeHtml(u.role)}</span></td>
                  <td>${(u.subPermissions || []).map((p) => `<span class="badge badge-warning">${escapeHtml(p)}</span>`).join(' ') || '—'}</td>
                  <td>${escapeHtml(u.department)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

/* ==================== AUDIT LOG ==================== */
async function renderAuditLogs(container) {
  el('page-title').textContent = state.user.role === 'Admin' ? 'System Audit Log (bất biến)' : 'Audit Log lớp phụ trách';
  el('page-subtitle').textContent = 'Lưu nóng (online) 12 tháng; lưu trữ lạnh (archive) tối thiểu 3–5 năm.';

  let items = [];
  if (state.user.role === 'Admin') {
    const res = await api('/admin/audit-logs?limit=150');
    items = res.items;
  } else {
    const { items: classes } = await api('/classes');
    if (classes.length > 0) {
      const res = await api(`/classes/${classes[0].id}/audit-logs?limit=150`);
      items = res.items;
    }
  }

  container.innerHTML = `
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Thời điểm</th><th>Sự kiện</th><th>Actor / Role</th><th>Resource</th><th>Outcome</th><th>Lý do / Metadata</th></tr></thead>
          <tbody>
            ${items
              .map(
                (a) => `<tr>
                  <td style="white-space:nowrap">${fmtDate(a.timestamp)}</td>
                  <td><code>${escapeHtml(a.event)}</code></td>
                  <td>${escapeHtml(a.actorId || '—')}<div class="muted" style="font-size:11px">${escapeHtml(a.role || '')}</div></td>
                  <td>${escapeHtml(a.resource || '—')}</td>
                  <td><span class="badge ${a.outcome === 'DENIED' || a.outcome === 'FAILED' ? 'badge-danger' : 'badge-neutral'}">${escapeHtml(a.outcome)}</span></td>
                  <td style="font-size:12px">${escapeHtml(a.reason || '')} ${Object.keys(a.metadata || {}).length ? `<code>${escapeHtml(JSON.stringify(a.metadata))}</code>` : ''}</td>
                </tr>`
              )
              .join('') || '<tr><td colspan="6">Chưa có bản ghi Audit Log.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

/* ==================== PROFILE ==================== */
function renderProfile(container) {
  el('page-title').textContent = 'Hồ sơ cá nhân';
  el('page-subtitle').textContent = 'Người dùng không được tự thay đổi vai trò hoặc quyền phụ (FR-PROFILE-01).';
  const u = state.user;
  container.innerHTML = `
    <div class="card" style="max-width:600px">
      <form id="profile-form" class="form-stack">
        <label>Họ tên <input name="fullName" value="${escapeHtml(u.fullName)}" required /></label>
        <label>Số điện thoại <input name="phone" value="${escapeHtml(u.phone)}" /></label>
        <label>Khoa / Đơn vị <input name="department" value="${escapeHtml(u.department)}" /></label>
        <label>Vai trò (chỉ đọc) <input value="${escapeHtml(u.role)}" disabled /></label>
        <label>Quyền phụ (chỉ đọc) <input value="${escapeHtml((u.subPermissions || []).join(', ') || 'Không có')}" disabled /></label>
        <div><button type="submit" class="btn btn-primary">Lưu cập nhật</button></div>
      </form>
    </div>
  `;
  el('profile-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const updated = await api('/users/me', {
      method: 'PATCH',
      body: { fullName: fd.get('fullName'), phone: fd.get('phone'), department: fd.get('department') },
    });
    state.user = updated;
    renderSidebar();
    showToast('Đã cập nhật hồ sơ cá nhân!', 'success');
  };
}

/* ==================== BOOTSTRAP ==================== */
async function enterApp() {
  try {
    state.config = await api('/config/public');
    state.user = await api('/users/me');
    el('login-view').classList.add('hidden');
    el('app-view').classList.remove('hidden');
    renderSidebar();
    await switchTab('dashboard');
  } catch {
    localStorage.removeItem('pas_access_token');
    state.token = '';
    el('login-view').classList.remove('hidden');
    el('app-view').classList.add('hidden');
  }
}

el('login-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const res = await api('/auth/login', {
      method: 'POST',
      body: { email: el('login-email').value, password: el('login-password').value },
    });
    state.token = res.accessToken;
    state.refreshToken = res.refreshToken;
    localStorage.setItem('pas_access_token', state.token);
    localStorage.setItem('pas_refresh_token', state.refreshToken);
    showToast(`Đăng nhập thành công (${res.user.role})`, 'success');
    await enterApp();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

document.querySelectorAll('.chip[data-email]').forEach((chip) => {
  chip.onclick = () => {
    el('login-email').value = chip.dataset.email;
    el('login-password').value = 'Demo@123';
  };
});

el('logout-btn').onclick = async () => {
  try {
    await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } });
  } catch { /* ignore */ }
  localStorage.removeItem('pas_access_token');
  localStorage.removeItem('pas_refresh_token');
  state.token = '';
  state.refreshToken = '';
  state.user = null;
  el('app-view').classList.add('hidden');
  el('login-view').classList.remove('hidden');
};

el('modal-close').onclick = closeModal;
el('modal-backdrop').onclick = (e) => {
  if (e.target === el('modal-backdrop')) closeModal();
};

if (state.token) {
  enterApp();
}
