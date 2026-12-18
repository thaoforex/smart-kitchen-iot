# Hệ thống Nhà Bếp Thông Minh IoT — Cảnh Báo Cháy & Rò Rỉ Khí Gas

Ứng dụng Web Dashboard + CSDL SQLite + Cầu nối Proteus + Firmware đồng nhất cho ESP32.

## 1. Chạy Web Server & CSDL
```bash
npm start
```
Mở trình duyệt tại: **http://localhost:3000**

## 2. Kết nối mô phỏng Proteus (khi chưa có mạch thật)
1. Cài phần mềm tạo cổng COM ảo (ví dụ **com0com** hoặc **VSPE**) để tạo cặp cổng nối nhau, ví dụ `COM1 <-> COM2`.
2. Trong **Proteus**, đặt linh kiện **COMPIM** nối vào chân TX/RX của vi điều khiển:
   - Port: `COM1`
   - Baud Rate: `9600`
3. Chạy cầu nối Serial trên máy tính:
   ```bash
   node proteus-bridge.js COM2 9600
   ```
4. Nạp file `firmware/smart_kitchen_unified.ino` (đã biên dịch ra `.hex`) vào vi điều khiển trong Proteus. Dữ liệu sẽ tự động đồng bộ lên Web và CSDL.

## 3. Chuyển sang mạch thật ESP32
- Mở `firmware/smart_kitchen_unified.ino`, đổi `#define USE_WIFI 1`, điền tên WiFi và địa chỉ IP máy chạy `server.js` rồi nạp vào ESP32. Không cần sửa code Web hay CSDL.
