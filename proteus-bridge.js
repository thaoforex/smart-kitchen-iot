/**
 * Cầu nối Serial (Proteus COMPIM) <-> Web Server (WebSocket)
 * Chạy: node proteus-bridge.js COM2 9600
 * (hoặc set biến môi trường COM_PORT=COM2 BAUD_RATE=9600)
 */
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const WebSocket = require('ws');

const COM_PORT = process.argv[2] || process.env.COM_PORT || 'COM2';
const BAUD_RATE = Number(process.argv[3] || process.env.BAUD_RATE || 9600);
const WS_URL = process.env.WS_URL || 'ws://localhost:3000';

let port = null;
let ws = null;

function connectWS() {
  ws = new WebSocket(WS_URL);

  ws.on('open', () => {
    console.log(`[Bridge] Đã kết nối Web Server: ${WS_URL}`);
    ws.send(JSON.stringify({ type: 'register', role: 'proteus' }));
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'device_command' && port && port.isOpen) {
        // Gửi lệnh JSON xuống Proteus qua UART (kết thúc bằng \n)
        const cmdLine = JSON.stringify(msg.payload) + '\n';
        port.write(cmdLine);
      }
    } catch (err) {
      console.error('[Bridge] Lỗi xử lý lệnh từ Web:', err.message);
    }
  });

  ws.on('close', () => {
    console.log('[Bridge] Mất kết nối Web Server, thử lại sau 3s...');
    setTimeout(connectWS, 3000);
  });

  ws.on('error', (err) => {
    console.error('[Bridge] WS Error:', err.message);
  });
}

function connectSerial() {
  console.log(`[Bridge] Đang mở cổng ${COM_PORT} @ ${BAUD_RATE} baud...`);
  port = new SerialPort({ path: COM_PORT, baudRate: BAUD_RATE, autoOpen: false });
  const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));

  port.open((err) => {
    if (err) {
      console.error(`[Bridge] Không mở được ${COM_PORT}: ${err.message}`);
      console.log('[Bridge] Hãy kiểm tra VSPE/com0com và đảm bảo Proteus đang chạy COMPIM. Thử lại sau 5s...');
      setTimeout(connectSerial, 5000);
      return;
    }
    console.log(`[Bridge] Đã kết nối cổng Serial ${COM_PORT} thành công!`);
  });

  parser.on('data', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    try {
      const data = JSON.parse(trimmed);
      data.source = data.source || 'proteus';
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'telemetry', payload: data }));
        console.log('[Proteus -> Web]', data);
      }
    } catch (err) {
      console.warn('[Bridge] Chuỗi JSON từ Proteus không hợp lệ:', trimmed);
    }
  });

  port.on('close', () => {
    console.log(`[Bridge] Cổng ${COM_PORT} đã đóng. Thử mở lại sau 5s...`);
    setTimeout(connectSerial, 5000);
  });
}

connectWS();
connectSerial();
