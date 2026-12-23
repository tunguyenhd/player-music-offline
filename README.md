# Aura Music — WebApp Nghe Nhạc PWA cho iPhone

Trình phát nhạc web độc lập (PWA) thiết kế riêng cho **iPhone (Add to Home Screen)** và máy tính: chọn trực tiếp các tệp nhạc từ máy, lưu trữ cục bộ bằng **IndexedDB** để nghe offline hoàn toàn mà không cần mạng hay máy chủ backend.

## Tính năng chính

- **Cài ra màn hình chính iPhone (PWA)**: Hỗ trợ `apple-mobile-web-app-capable`, `apple-touch-icon` 180×180, `viewport-fit=cover` tối ưu Tai thỏ / Dynamic Island / thanh Home Indicator, và Service Worker cache giao diện chạy offline.
- **Chọn tệp nhạc & Lưu trữ Offline**: Hỗ trợ `MP3, M4A, AAC, WAV, FLAC, OGG, OPUS` từ ứng dụng **Tệp (Files) / iCloud Drive** trên iPhone (kèm nút dự phòng mở mọi định dạng) và kéo-thả trên máy tính.
- **Đọc Metadata & Ảnh bìa tự động (Offline)**: Tích hợp trình đọc pure-JS cho **ID3v2 (MP3)**, **MP4/M4A atoms** (chuẩn Apple), và **FLAC** — tự lấy tên bài, nghệ sĩ, album, ảnh bìa và lời bài hát.
- **Đầy đủ tính năng nghe nhạc**:
  - Phát / Tạm dừng, Bài trước / Tiếp theo, Tua thanh thời gian, Tua nhanh `-15s` / `+15s`
  - **Trộn bài (Shuffle)** & **Lặp lại** (Tắt / Toàn bộ / 1 bài)
  - **Equalizer 5 băng tần** (`60Hz`, `230Hz`, `910Hz`, `3.6kHz`, `12kHz`) với 8 cấu hình có sẵn (`Tăng Bass`, `Giọng hát`, `Pop`, `Rock`, `Jazz`, `Chill`, `EDM`...)
  - **Sóng nhạc trực tiếp (Audio Visualizer)** chạy Canvas 60fps
  - **Lời bài hát đồng bộ Karaoke (.LRC)** — tự cuộn theo nhạc và chạm vào câu hát để tua tới đúng đoạn đó
  - **Hẹn giờ tắt nhạc (Sleep Timer)**: 5–60 phút hoặc dừng khi hết bài, tự động nhỏ âm lượng êm ái trong 5 giây cuối
  - **Tốc độ phát (0.5x – 2.0x)** & **Lặp đoạn A–B**
  - **Điều khiển màn hình khóa iPhone (Media Session API)**: hiển thị tên bài, ảnh bìa, thanh tiến độ và nút chuyển bài ngoài Lock Screen / Control Center
  - **Quản lý thư viện**: Tìm kiếm, sắp xếp, lọc Yêu thích, phân nhóm theo **Album & Nghệ sĩ**, tạo **Playlist cá nhân**, chỉnh sửa thông tin bài hát & ảnh bìa, quản lý **Hàng chờ phát**

## Chạy thử trên máy tính & iPhone qua Wi-Fi

```bash
npm start
```

Mở đường dẫn hiển thị trong terminal:
- Trên máy tính: `http://localhost:4173`
- Trên iPhone (cùng Wi-Fi): `http://<IP-LAN-của-bạn>:4173`

## Cách thêm ra màn hình chính iPhone

1. Mở đường dẫn ứng dụng bằng **Safari** trên iPhone.
2. Nhấn nút **Chia sẻ (Share)** (hình ô vuông có mũi tên hướng lên ở thanh dưới cùng).
3. Cuộn xuống chọn **Thêm vào MH chính (Add to Home Screen)** → nhấn **Thêm**.

> **Lưu ý để bật chế độ 100% Offline trên iPhone:** Safari iOS yêu cầu **HTTPS** để kích hoạt Service Worker cache giao diện khi tắt mạng. Bạn có thể kéo-thả thẳng thư mục này lên [Netlify Drop](https://app.netlify.com/drop), **Cloudflare Pages**, **Vercel** hoặc **GitHub Pages** (hoàn toàn miễn phí, có sẵn HTTPS) rồi mở link trên Safari iPhone và thêm ra màn hình chính.
