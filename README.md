# Hệ thống Giao & Nộp bài tập trực tuyến có bảo vệ nội dung (v1.6)

Dự án được triển khai đầy đủ theo 3 tài liệu trong thư mục `../Tài liệu hệ thống/` (URD v1.6, SRS v1.6, API Specification v1.6).
Thư mục mã nguồn tách biệt hoàn toàn và **không chỉnh sửa** bất kỳ file nào trong thư mục tài liệu của bạn.

---

## 1. Cấu trúc thư mục (gọn, dễ review)

```
protected-assignment-system/
├── package.json                       # Script chạy server, seed và 12 test AT
├── render.yaml                        # Cấu hình Render Blueprint (deploy nhanh)
├── README.md                          # Tài liệu hướng dẫn review & deploy này
├── backend/
│   └── src/
│       ├── config.js                  # Toàn bộ hằng số v1.6 tập trung tại 1 chỗ
│       ├── db.js                      # Schema SQLite (node:sqlite) + seed dữ liệu demo
│       ├── app.js                     # Gắn route /api/v1 + phục vụ Web Portal
│       ├── server.js                  # Khởi chạy HTTP server
│       ├── seed.js                    # Script seed riêng
│       ├── utils/
│       │   ├── http.js                # ApiError, Router tối giản, readJson/Raw
│       │   ├── jwt.js                 # HS256 JWT + scrypt password hashing
│       │   └── pdf.js                 # Bộ sinh PDF tối giản (POC fallback/demo)
│       ├── middleware/
│       │   └── auth.js                # Bearer auth, RBAC, sub-permissions, Break-glass, effective dueAt
│       ├── services/
│       │   ├── audit.js               # Audit Log bất biến (append-only)
│       │   ├── converter.js           # Chuyển đổi DOCX→PDF (ưu tiên LibreOffice, fallback POC)
│       │   ├── storage.js             # Private Object Storage cục bộ + magic bytes + async malware scan
│       │   └── viewerState.js         # State machine Heartbeat (<30s / 30–120s / >120s) & auto-expire ngoại lệ
│       └── routes/
│           ├── auth.js                # /auth/login, /refresh, /logout; GET/PATCH /users/me
│           ├── classes.js             # /classes, /classes/:id/members, /classes/:id/audit-logs
│           ├── assignments.js         # /assignments, /source, /conversion-status, /preview, /publish
│           ├── viewerSessions.js      # /viewer-sessions, environment-check, protection-status, content, heartbeat, force-terminate, close
│           ├── submissions.js         # /submissions/presign, /storage/upload/:token, /complete, /preview, /download-original, /grade, /publish-grade
│           ├── exceptions.js          # /exceptions (quy trình ngoại lệ 6 bước)
│           └── admin.js               # /admin/users, /academic-access-requests (chống tự duyệt), /audit-logs, /config/public
├── web-portal/                        # SPA thuần HTML/CSS/JS (không cần build step)
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── desktop-client/                    # Windows Desktop Client (Electron)
│   ├── package.json
│   ├── main.js                        # setContentProtection(true) → WDA_EXCLUDEFROMCAPTURE, chặn DevTools/Ctrl+S/Ctrl+P/link ngoài
│   ├── preload.js                     # contextBridge an toàn
│   ├── envCheck.js                    # Best-effort VM/RDP/AnyDesk/TeamViewer → OK/BLOCKED/UNKNOWN
│   └── viewer.html                    # Fail-closed viewer + watermark động + Heartbeat 10s + xóa nội dung khi 410
└── tests/
    └── acceptance.test.js             # Đầy đủ 12 ca kiểm thử nghiệm thu (AT)
```

---

## 2. Yêu cầu môi trường & Cách chạy

**Backend + Web Portal (0 dependency ngoài — chỉ cần Node.js >= 22.5):**
```powershell
cd d:\Project_Individual\protected-assignment-system
npm start
```
Mở trình duyệt: `http://127.0.0.1:3000`

**Chạy 12 ca kiểm thử nghiệm thu (AT-CAP-01 → AT-PERF-01):**
```powershell
npm test
```

**Windows Desktop Client (Electron — cần mạng để tải Electron):**
```powershell
cd d:\Project_Individual\protected-assignment-system\desktop-client
npm install
npm start
```

---

## 3. Tài khoản demo (mật khẩu chung: `Demo@123`)

| Email | Role | Sub-permissions | Ghi chú |
|---|---|---|---|
| `sv1@edu.vn` | Student | — | Học lớp SE101 |
| `sv2@edu.vn` | Student | — | Học lớp SE101 & MA201 |
| `gv1@edu.vn` | Lecturer | — | Phụ trách SE101 (có sẵn BT01 bảo vệ, BT02 mở tự do) |
| `gv2@edu.vn` | Lecturer | — | Phụ trách MA201 (dùng test chặn xem chéo lớp AT-RBAC-01) |
| `admin1@edu.vn` | Admin | — | Duyệt ngoại lệ `≤15 phút`; xem System Audit |
| `superadmin1@edu.vn` | Admin | `canApproveEscalation`, `canApproveBreakGlass` | Duyệt vượt 15 phút & Break-glass |
| `superadmin2@edu.vn` | Admin | `canApproveEscalation`, `canApproveBreakGlass` | Người thứ 2 để duyệt chéo Break-glass |

---

## 4. Các thông số v1.6 đã khóa (tập trung tại `backend/src/config.js`)

- `MAX_TAKEOVERS_DEFAULT = 2` (cấu hình dải `0–5` theo từng bài)
- `UPLOAD_GRACE_WINDOW_SECONDS = 120` (chỉ áp dụng cho phiên đã gọi `/submissions/presign` trước `dueAt`)
- `EXCEPTION_ESCALATION_THRESHOLD_MINUTES = 15` (cấu hình `5–30`)
- `BREAK_GLASS_DEFAULT_HOURS = 24` (cấm tự duyệt: `403 SELF_APPROVAL_NOT_ALLOWED`)
- Giới hạn file: `≤20 MB/file`, `≤5 file/lần nộp`, tổng `≤50 MB`, chấp nhận `.pdf/.docx/.jpg/.jpeg/.png`, **từ chối `.zip`** (kiểm tra cả đuôi file lẫn magic bytes)
- Heartbeat: `<30s` `ACTIVE`, `30–120s` `RECONNECTING`, `>120s` `INTERRUPTED / NEEDS_REVIEW`
- Audit Log Retention metadata: online `12` tháng, archive `3–5` năm (bảng `audit_logs` chỉ cho `INSERT`, không có API sửa/xóa)

---

## 5. Điểm lưu ý khi đưa lên Production sau POC

1. **CSDL & Object Storage:** POC dùng `node:sqlite` và thư mục local (`backend/data/storage`) để chạy ngay không cần cài Docker; khi triển khai thật chỉ cần thay `db.js` (PostgreSQL) và `storage.js` (S3/MinIO presigned URL thật).
2. **Hash mật khẩu:** POC dùng `crypto.scryptSync` có sẵn của Node.js (memory-hard). Có thể đổi sang Argon2id/bcrypt tại `backend/src/utils/jwt.js`.
3. **DOCX → PDF:** `converter.js` tự động dùng LibreOffice headless (`soffice`) nếu có trên máy chủ; khi chưa cài sẽ fallback sang PDF tóm tắt kèm cảnh báo `WARNING` bắt buộc giảng viên xem trước.
4. **Code Signing:** Bản build phát hành Windows Desktop Client cần ký số **Standard OV Code Signing + timestamp** (lưu khóa trên USB token FIPS / Cloud HSM) theo tư vấn trong URD Mục 5.2.
5. **Tải 200–500 CCU & Submission Peak:** Kiến trúc tách presigned upload trực tiếp khỏi API xem đề đã sẵn sàng; cần thêm load test bằng `k6` hoặc `artillery` ở môi trường staging tương đương production.

---

## 6. Hướng dẫn Deploy lên Render

Hệ thống gồm **Backend + Web Portal** chạy chung trên 1 Node.js Web Service (đã tích hợp sẵn `/api/v1/health`, `.node-version` = `22` và `render.yaml`). Riêng **Windows Desktop Client (Electron)** cài trên máy tính Windows của sinh viên, không deploy lên Render — chỉ cần trỏ biến `API_BASE` về URL Render.

### Bước 1: Đưa code lên GitHub

Mở PowerShell trong thư mục `protected-assignment-system` (để repo gọn, không đẩy kèm thư mục `Tài liệu hệ thống` nếu bạn muốn tách riêng):

```powershell
cd d:\Project_Individual\protected-assignment-system
git init
git add .
git commit -m "Initial commit: Protected Assignment System v1.6"
git branch -M main
git remote add origin https://github.com/Dohau172/Protected-assignment-system.git
git push -u origin main
```

> Nếu máy đã `git init` và commit sẵn rồi thì chỉ cần chạy:
> ```powershell
> git remote add origin https://github.com/Dohau172/Protected-assignment-system.git
> git branch -M main
> git push -u origin main
> ```

> Đã có sẵn file `.gitignore` để bỏ qua `node_modules/` và `backend/data/` (tránh commit file SQLite/bài nộp local lên Git).

### Bước 2: Tạo Web Service trên Render

Bạn có thể chọn **1 trong 2 cách**:

#### Cách A — Nhanh bằng Blueprint (`render.yaml`)
1. Đăng nhập https://dashboard.render.com → bấm **New +** → **Blueprint**.
2. Kết nối repo GitHub vừa đẩy.
3. Render tự đọc [render.yaml](render.yaml) (Node 22, `startCommand: npm start`, `healthCheckPath: /api/v1/health`, tự sinh `JWT_SECRET`).
4. Bấm **Apply** để build và chạy.

#### Cách B — Tạo thủ công (Web Service)
1. Đăng nhập Render → bấm **New +** → **Web Service** → chọn repo GitHub.
2. Điền đúng các thông số sau:
   - **Name:** `protected-assignment-system` (hoặc tên tùy ý)
   - **Root Directory:** để trống (nếu đẩy riêng folder `protected-assignment-system`), hoặc nhập `protected-assignment-system` (nếu đẩy cả folder `Project_Individual`).
   - **Runtime:** `Node`
   - **Build Command:** `node -v` (backend không có dependency ngoài nên build gần như tức thì)
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/v1/health`
3. Trong mục **Environment Variables**, thêm:
   - `NODE_VERSION` = `22` *(bắt buộc vì backend dùng `node:sqlite` có sẵn từ Node 22.5+)*
   - `HOST` = `0.0.0.0` *(bắt buộc để Render proxy truy cập được; `config.js` cũng tự nhận `PORT`)*
   - `JWT_SECRET` = `<chuỗi ngẫu nhiên bảo mật dài>`
   - `EXCEPTION_THRESHOLD_MINUTES` = `15` *(tùy chọn, mặc định 15 phút)*
4. Bấm **Create Web Service**.

### Bước 3: Kiểm tra sau khi Deploy

- Mở `https://<ten-app>.onrender.com/api/v1/health` → trả `{"status":"ok","version":"1.6.0"}`.
- Mở `https://<ten-app>.onrender.com` → vào thẳng **Web Portal**, đăng nhập bằng các tài khoản demo (`Demo@123`).
- Render tự cấp **HTTPS/TLS** miễn phí (đáp ứng `NFR-SEC-01`).

### Bước 4: Kết nối Windows Desktop Client (Electron) tới Render

Trên máy Windows chạy app desktop, đặt biến môi trường `API_BASE` trỏ về URL Render trước khi chạy:

```powershell
cd d:\Project_Individual\protected-assignment-system\desktop-client
npm install
$env:API_BASE = "https://<ten-app>.onrender.com/api/v1"
npm start
```

### Lưu ý quan trọng khi chạy trên Render

1. **Kết nối Render PostgreSQL (đã hỗ trợ sẵn trong code):**
   - Backend tự động dùng **PostgreSQL** (`pg`) khi có biến môi trường `DATABASE_URL`; nếu không có (chạy local/test) sẽ dùng **`node:sqlite`**.
   - Vào trang DB trên Render (`protected-assignment-db`) → copy **Internal Database URL**.
   - Vào Web Service `protected-assignment-system` → **Environment** → thêm biến **`DATABASE_URL`** = dán **Internal Database URL** → **Save, rebuild, and deploy**.
   - Kiểm tra `https://<url-cua-ban>/api/v1/health` → trả về `{"status":"ok","version":"1.6.0","db":"postgres"}`.
   - **Xem bảng & dữ liệu trực tiếp:** copy **External Database URL** rồi dán vào **DBeaver / pgAdmin / TablePlus** (hoặc chạy `PSQL Command` trên máy có `psql`) — tất cả bảng và dữ liệu demo đã được tự động tạo khi server khởi động!
   - *(Lưu ý: gói Free Postgres trên Render chỉ giữ được 30 ngày; khi dùng lâu dài cần nâng gói hoặc backup định kỳ. File upload PDF/ảnh nộp bài vẫn nằm trên ổ đĩa tạm của gói Free — khi lên Production hãy chuyển `storage.js` sang S3 / Cloudflare R2 / MinIO.)*
2. **Cold start ở gói Free:** Dịch vụ Free tự tạm nghỉ sau ~15 phút không có truy cập; request đầu tiên sau khi ngủ có thể mất 30–50 giây để khởi động lại.
3. **Chuyển đổi DOCX → PDF:** Runtime Node mặc định trên Render không cài sẵn LibreOffice (`soffice`), nên hệ thống tự dùng chế độ fallback POC và gắn nhãn `WARNING` (đúng nguyên tắc `FR-ASG-03` bắt buộc giảng viên xem trước). Nếu cần convert DOCX đầy đủ trên Render, cần chuyển sang deploy bằng `Dockerfile` có cài `libreoffice`.
4. **Đổi `JWT_SECRET` & mật khẩu demo:** Trước khi cho người dùng thật truy cập, nhớ đổi `JWT_SECRET` ngẫu nhiên và thay mật khẩu demo trong `db.js` hoặc tạo tài khoản mới qua Admin.

