const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const { initDB, saveDB, queryAll, queryOne, runStmt } = require('./db');

const PORT = process.env.PORT || 3000;
const AUTH_SECRET = process.env.AUTH_SECRET || 'smart-kitchen-iot-secret-2026';

function signToken(user) {
  const payload = Buffer.from(JSON.stringify({ id: user.id, username: user.username, full_name: user.full_name, role: user.role, exp: Date.now() + 7 * 86400000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  if (sig !== expected) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const user = verifyToken(token);
  if (!user) return res.status(401).json({ ok: false, error: 'Vui lòng đăng nhập để thực hiện thao tác này' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Tài khoản chỉ có quyền xem, không có quyền điều khiển/cấu hình' });
    }
    next();
  });
}

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let liveState = {
  source: 'simulator',
  gas: 195,
  flame: 0,
  light: 620,
  distance: 110,
  status: 'safe', // safe | warning | danger
  lastTelemetryAt: new Date().toISOString(),
  proteusConnected: false,
  esp32Connected: false
};

let lastAlertTimeMs = {
  gas_warn: 0,
  gas_danger: 0,
  flame: 0
};

function getSettingsMap() {
  const rows = queryAll('SELECT key, value FROM settings');
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

function getDevicesMap() {
  const rows = queryAll('SELECT * FROM devices');
  const map = {};
  for (const r of rows) map[r.id] = r;
  return map;
}

function updateDeviceState(deviceId, newState, persist = true) {
  const dev = queryOne('SELECT * FROM devices WHERE id = ?', [deviceId]);
  if (!dev) return false;
  const normalized = Number(newState);
  if (dev.state === normalized) return false;

  const now = new Date();
  let extraSeconds = 0;
  if (dev.state > 0 && normalized === 0 && dev.last_changed_at) {
    extraSeconds = Math.max(0, Math.round((now.getTime() - new Date(dev.last_changed_at).getTime()) / 1000));
  }
  runStmt(
    'UPDATE devices SET state = ?, total_on_seconds = total_on_seconds + ?, last_changed_at = ? WHERE id = ?',
    [normalized, extraSeconds, now.toISOString(), deviceId],
    persist
  );
  return true;
}

function buildLcdLines(settings) {
  const gasStr = String(liveState.gas).padStart(4, ' ');
  const flameStr = liveState.flame ? 'CHAY!' : 'OK   ';
  const modeStr = (settings.mode || 'auto').toUpperCase();
  if (liveState.status === 'danger') {
    return [
      '!! CANH BAO !!  ',
      liveState.flame ? 'PHAT HIEN LUA!  ' : `RO RI GAS:${gasStr} `
    ];
  }
  return [
    `GAS:${gasStr} L:${flameStr}`.slice(0, 16).padEnd(16, ' '),
    `AS:${String(liveState.light).padEnd(4, ' ')} M:${modeStr}`.slice(0, 16).padEnd(16, ' ')
  ];
}

function getFullState() {
  const settings = getSettingsMap();
  const devices = queryAll('SELECT * FROM devices ORDER BY id');
  const recentAlerts = queryAll('SELECT * FROM alerts ORDER BY id DESC LIMIT 5');
  return {
    telemetry: liveState,
    mode: settings.mode || 'auto',
    buzzerMuted: settings.buzzer_muted === '1',
    settings,
    devices,
    lcd: buildLcdLines(settings),
    recentAlerts
  };
}

function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload, timestamp: new Date().toISOString() });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
}

function broadcastState() {
  const state = getFullState();
  broadcast('state_update', state);
  const commandPayload = {
    mode: state.mode,
    buzzer_muted: state.buzzerMuted ? 1 : 0,
    devices: {}
  };
  for (const d of state.devices) {
    commandPayload.devices[d.id] = d.state;
  }
  broadcast('device_command', commandPayload);
}

async function sendTelegramAlert(settings, text) {
  const token = (settings.telegram_bot_token || '').trim();
  const chatId = (settings.telegram_chat_id || '').trim();
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text })
    });
    return res.ok;
  } catch (err) {
    console.error('Telegram send error:', err.message);
    return false;
  }
}

async function createAlert(type, severity, message, gasValue, flameValue, source, settings) {
  const channels = ['web'];
  const sentTele = await sendTelegramAlert(
    settings,
    `🚨 [NHÀ BẾP THÔNG MINH]\n${message}\n- Khí Gas: ${gasValue} ppm\n- Cảm biến lửa: ${flameValue ? 'CÓ LỬA' : 'Bình thường'}\n- Nguồn: ${source}`
  );
  if (sentTele) channels.push('telegram');
  if ((settings.alert_email || '').trim()) channels.push('email(sim)');

  runStmt(
    'INSERT INTO alerts (type, severity, message, gas_value, flame_value, source, notified_channels, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [type, severity, message, gasValue, flameValue, source, channels.join(', '), new Date().toISOString()]
  );
}

async function processTelemetry(data) {
  const settings = getSettingsMap();
  const source = data.source || 'unknown';
  const gas = Number(data.gas ?? liveState.gas);
  const flame = Number(data.flame ?? 0) ? 1 : 0;
  const light = Number(data.light ?? liveState.light);
  const distance = Number(data.distance ?? liveState.distance);

  if (data.mode && (data.mode === 'auto' || data.mode === 'manual')) {
    runStmt('UPDATE settings SET value = ? WHERE key = ?', [data.mode, 'mode'], false);
  }
  const currentMode = data.mode || settings.mode || 'auto';

  const gasWarn = Number(settings.gas_warn || 400);
  const gasDanger = Number(settings.gas_danger || 700);
  const lightThreshold = Number(settings.light_threshold || 350);
  const doorDistance = Number(settings.door_distance || 25);

  let status = 'safe';
  if (flame === 1 || gas >= gasDanger) {
    status = 'danger';
  } else if (gas >= gasWarn) {
    status = 'warning';
  }

  liveState = {
    ...liveState,
    source,
    gas,
    flame,
    light,
    distance,
    status,
    lastTelemetryAt: new Date().toISOString(),
    proteusConnected: source === 'proteus' ? true : liveState.proteusConnected,
    esp32Connected: source === 'esp32' ? true : liveState.esp32Connected
  };

  runStmt(
    'INSERT INTO sensor_logs (source, gas, flame, light, distance, mode, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [source, gas, flame, light, distance, currentMode, status, new Date().toISOString()],
    false
  );

  // Auto mode rules
  if (currentMode === 'auto') {
    if (flame === 1) {
      updateDeviceState('pump', 1, false);
      updateDeviceState('fan', 1, false);
      updateDeviceState('window_servo', 90, false);
      updateDeviceState('door_servo', 90, false);
    } else if (gas >= gasWarn) {
      updateDeviceState('pump', 0, false);
      updateDeviceState('fan', 1, false);
      updateDeviceState('window_servo', 90, false);
      updateDeviceState('door_servo', gas >= gasDanger ? 90 : (distance <= doorDistance ? 90 : 0), false);
    } else {
      updateDeviceState('pump', 0, false);
      updateDeviceState('fan', 0, false);
      updateDeviceState('window_servo', 0, false);
      updateDeviceState('door_servo', distance <= doorDistance ? 90 : 0, false);
    }

    updateDeviceState('light', light < lightThreshold ? 1 : 0, false);
  }

  saveDB();

  // Alert creation with 15s cooldown per category
  const nowMs = Date.now();
  if (flame === 1 && nowMs - lastAlertTimeMs.flame > 15000) {
    lastAlertTimeMs.flame = nowMs;
    await createAlert('fire', 'danger', 'Phát hiện CHÁY tại khu vực bếp! Đã kích hoạt còi & máy bơm.', gas, flame, source, settings);
  } else if (gas >= gasDanger && nowMs - lastAlertTimeMs.gas_danger > 15000) {
    lastAlertTimeMs.gas_danger = nowMs;
    await createAlert('gas_leak', 'danger', `Rò rỉ khí GAS NGUY HIỂM (${gas} ppm)! Đã mở cửa sổ & bật quạt hút.`, gas, flame, source, settings);
  } else if (gas >= gasWarn && gas < gasDanger && nowMs - lastAlertTimeMs.gas_warn > 20000) {
    lastAlertTimeMs.gas_warn = nowMs;
    await createAlert('gas_warn', 'warning', `Cảnh báo nồng độ khí Gas tăng cao (${gas} ppm).`, gas, flame, source, settings);
  }

  broadcastState();
}

// WebSocket handling
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'state_update', payload: getFullState(), timestamp: new Date().toISOString() }));

  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'register') {
        ws.clientRole = msg.role || 'ui';
        if (ws.clientRole === 'proteus') liveState.proteusConnected = true;
        if (ws.clientRole === 'esp32') liveState.esp32Connected = true;
        broadcastState();
      } else if (msg.type === 'telemetry') {
        await processTelemetry(msg.payload || msg);
      }
    } catch (err) {
      console.error('WS parse error:', err.message);
    }
  });

  ws.on('close', () => {
    if (ws.clientRole === 'proteus') {
      liveState.proteusConnected = false;
      broadcastState();
    } else if (ws.clientRole === 'esp32') {
      liveState.esp32Connected = false;
      broadcastState();
    }
  });
});

// REST API Endpoints
app.get('/api/state', (req, res) => {
  res.json(getFullState());
});

app.post('/api/telemetry', async (req, res) => {
  await processTelemetry(req.body || {});
  const state = getFullState();
  const deviceMap = {};
  for (const d of state.devices) deviceMap[d.id] = d.state;
  res.json({
    ok: true,
    mode: state.mode,
    status: state.telemetry.status,
    buzzer_muted: state.buzzerMuted ? 1 : 0,
    devices: deviceMap
  });
});

app.post('/api/control', requireAdmin, (req, res) => {
  const { mode, devices, buzzer_muted } = req.body || {};

  if (mode === 'auto' || mode === 'manual') {
    runStmt('UPDATE settings SET value = ? WHERE key = ?', [mode, 'mode'], false);
  }
  if (buzzer_muted !== undefined) {
    runStmt('UPDATE settings SET value = ? WHERE key = ?', [buzzer_muted ? '1' : '0', 'buzzer_muted'], false);
  }
  if (devices && typeof devices === 'object') {
    for (const [id, val] of Object.entries(devices)) {
      updateDeviceState(id, val, false);
    }
  }
  saveDB();
  broadcastState();
  res.json({ ok: true, state: getFullState() });
});

app.get('/api/analytics', (req, res) => {
  const limit = Math.min(Number(req.query.limit || 40), 200);
  const logs = queryAll('SELECT * FROM sensor_logs ORDER BY id DESC LIMIT ?', [limit]).reverse();
  const devices = queryAll('SELECT * FROM devices');

  const nowMs = Date.now();
  const energyStats = devices.map((d) => {
    let activeSec = d.total_on_seconds;
    if (d.state > 0 && d.last_changed_at) {
      activeSec += Math.max(0, Math.round((nowMs - new Date(d.last_changed_at).getTime()) / 1000));
    }
    const hours = activeSec / 3600;
    const wh = Number((hours * d.power_watts).toFixed(3));
    return {
      id: d.id,
      name: d.name,
      power_watts: d.power_watts,
      active_seconds: activeSec,
      energy_wh: wh,
      state: d.state
    };
  });

  const alertCounts = queryAll('SELECT severity, COUNT(*) as count FROM alerts GROUP BY severity');
  res.json({ logs, energyStats, alertCounts });
});

app.get('/api/alerts', (req, res) => {
  const severity = req.query.severity;
  let rows;
  if (severity && severity !== 'all') {
    rows = queryAll('SELECT * FROM alerts WHERE severity = ? ORDER BY id DESC LIMIT 100', [severity]);
  } else {
    rows = queryAll('SELECT * FROM alerts ORDER BY id DESC LIMIT 100');
  }
  res.json({ alerts: rows });
});

app.get('/api/alerts/export', (req, res) => {
  const rows = queryAll('SELECT * FROM alerts ORDER BY id DESC');
  const header = 'ID,Loai,MucDo,ThongBao,KhiGas_ppm,Lua,Nguon,KenhThongBao,ThoiGian\n';
  const body = rows
    .map((r) =>
      [
        r.id,
        r.type,
        r.severity,
        `"${String(r.message).replace(/"/g, '""')}"`,
        r.gas_value ?? '',
        r.flame_value ?? '',
        r.source ?? '',
        `"${r.notified_channels || ''}"`,
        r.created_at
      ].join(',')
    )
    .join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="bao_cao_canh_bao_nha_bep.csv"');
  res.send('\uFEFF' + header + body);
});

app.get('/api/schedules', (req, res) => {
  res.json({ schedules: queryAll('SELECT * FROM schedules ORDER BY time_hhmm ASC') });
});

app.post('/api/schedules', requireAdmin, (req, res) => {
  const { name, device_id, action_state, time_hhmm } = req.body || {};
  if (!name || !device_id || !time_hhmm) {
    return res.status(400).json({ error: 'Thiếu thông tin lịch hẹn giờ' });
  }
  runStmt(
    'INSERT INTO schedules (name, device_id, action_state, time_hhmm, enabled) VALUES (?, ?, ?, ?, 1)',
    [name, device_id, Number(action_state) ? 1 : 0, time_hhmm]
  );
  res.json({ ok: true, schedules: queryAll('SELECT * FROM schedules ORDER BY time_hhmm ASC') });
});

app.patch('/api/schedules/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { enabled } = req.body || {};
  runStmt('UPDATE schedules SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  res.json({ ok: true });
});

app.delete('/api/schedules/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  runStmt('DELETE FROM schedules WHERE id = ?', [id]);
  res.json({ ok: true });
});

app.get('/api/settings', (req, res) => {
  res.json({ settings: getSettingsMap() });
});

app.post('/api/settings', requireAdmin, (req, res) => {
  const updates = req.body || {};
  for (const [k, v] of Object.entries(updates)) {
    const existing = queryOne('SELECT key FROM settings WHERE key = ?', [k]);
    if (existing) {
      runStmt('UPDATE settings SET value = ? WHERE key = ?', [String(v), k], false);
    } else {
      runStmt('INSERT INTO settings (key, value) VALUES (?, ?)', [k, String(v)], false);
    }
  }
  saveDB();
  broadcastState();
  res.json({ ok: true, settings: getSettingsMap() });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = queryOne('SELECT id, username, full_name, role FROM users WHERE username = ? AND password = ?', [
    (username || '').trim(),
    password || ''
  ]);
  if (!user) {
    return res.status(401).json({ ok: false, error: 'Sai tên đăng nhập hoặc mật khẩu' });
  }
  const token = signToken(user);
  res.json({ ok: true, token, user });
});

app.post('/api/auth/register', (req, res) => {
  const { username, password, full_name } = req.body || {};
  const uname = (username || '').trim();
  if (!uname || !password || password.length < 4) {
    return res.status(400).json({ ok: false, error: 'Tên đăng nhập và mật khẩu (>= 4 ký tự) là bắt buộc' });
  }
  const existing = queryOne('SELECT id FROM users WHERE username = ?', [uname]);
  if (existing) {
    return res.status(409).json({ ok: false, error: 'Tên đăng nhập đã tồn tại' });
  }
  runStmt(
    'INSERT INTO users (username, password, full_name, role) VALUES (?, ?, ?, ?)',
    [uname, password, (full_name || uname).trim(), 'viewer']
  );
  const user = queryOne('SELECT id, username, full_name, role FROM users WHERE username = ?', [uname]);
  const token = signToken(user);
  res.json({ ok: true, token, user });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ ok: true, user: req.user });
});

// Background schedule checker every 15s
setInterval(() => {
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const today = now.toISOString().slice(0, 10);
  const due = queryAll(
    'SELECT * FROM schedules WHERE enabled = 1 AND time_hhmm = ? AND (last_triggered_date IS NULL OR last_triggered_date != ?)',
    [hhmm, today]
  );
  if (due.length > 0) {
    for (const s of due) {
      updateDeviceState(s.device_id, s.action_state, false);
      runStmt('UPDATE schedules SET last_triggered_date = ? WHERE id = ?', [today, s.id], false);
    }
    saveDB();
    broadcastState();
  }
}, 15000);

initDB().then(() => {
  server.listen(PORT, () => {
    console.log(`Smart Kitchen IoT Server running at http://localhost:${PORT}`);
  });
});
