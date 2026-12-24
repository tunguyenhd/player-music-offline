# Aura Music — Cloudflare Worker Backend (Không cần nuôi server)

Worker serverless chạy miễn phí trên **Cloudflare Workers** (`100.000 lượt/ngày`, có sẵn HTTPS), đóng vai trò cầu nối cho tab **Tải nhạc** trong Aura Music `v1.9.1`:
- Kiểm tra mã PIN cá nhân (`Authorization: Bearer <API_PIN>`).
- Gọi sang API trích xuất bạn chọn (`cobalt`, `rapidapi`, hoặc `custom`).
- Bọc link tải qua `/proxy` có chữ ký **HMAC-SHA256** (hết hạn sau 15 phút) + header **CORS** & `Content-Disposition: attachment` để iPhone lưu thẳng về ứng dụng **Tệp (Files)** mà không lỗi CORS và không lưu vào IndexedDB.

---

## Cách 1: Deploy trực tiếp trên trình duyệt (3 phút, không cần cài CLI)

1. Đăng nhập [dash.cloudflare.com](https://dash.cloudflare.com) → chọn **Workers & Pages** → **Create** → **Create Worker**.
2. Đặt tên Worker (ví dụ `aura-music-worker`) → nhấn **Deploy** → chọn **Edit code**.
3. Copy toàn bộ nội dung tệp [`src/worker.js`](./src/worker.js) dán đè vào trình soạn thảo rồi nhấn **Deploy**.
4. Vào tab **Settings → Variables and Secrets** của Worker → thêm các biến sau:

| Tên biến | Loại | Ví dụ giá trị |
| :--- | :--- | :--- |
| `ALLOWED_ORIGIN` | Text | `https://tunguyenhd.github.io,http://localhost:4173` |
| `API_PIN` | Secret | `123456` *(mật khẩu tự đặt để không ai dùng ké)* |
| `UPSTREAM_MODE` | Text | `cobalt` hoặc `rapidapi` hoặc `custom` |
| `UPSTREAM_API_URL` | Secret / Text | URL endpoint từ nhà cung cấp API bạn đăng ký |
| `UPSTREAM_API_KEY` | Secret | API Key từ nhà cung cấp *(để trống nếu không cần)* |
| `UPSTREAM_RAPIDAPI_HOST` | Text | Chỉ điền khi dùng `rapidapi` *(vd: `youtube-mp36.p.rapidapi.com`)* |

---

## Cách 2: Deploy bằng Wrangler CLI (từ thư mục `cloudflare-worker`)

```bash
cd D:\dev\aura-music-pwa\cloudflare-worker
npx wrangler login
npx wrangler secret put API_PIN
npx wrangler secret put UPSTREAM_API_URL
npx wrangler secret put UPSTREAM_API_KEY
npx wrangler deploy
```

---

## Kết nối vào Aura Music trên iPhone

1. Mở **Aura Music → Cài đặt → Đường dẫn lưu & Tải nhạc**.
2. Điền **URL Backend / Cloudflare Worker**:
   ```text
   https://aura-music-worker.<subdomain-cua-ban>.workers.dev/api/download
   ```
3. Điền **Mã bảo vệ API Key / PIN** trùng với `API_PIN` đã đặt → nhấn **Lưu cấu hình** → nhấn **Kiểm tra** (thấy `HTTP 200` là kết nối thành công).
4. Chuyển sang tab **Tải nhạc**, dán link, chọn định dạng (`MP3`, `M4A`, `FLAC`, ...) rồi nhấn **Tải về Tệp**.
