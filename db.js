const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

const DB_PATH = path.join(__dirname, 'smart_kitchen.db');

let db = null;

async function initDB() {
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    const buffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin'
    );

    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      state INTEGER NOT NULL DEFAULT 0,
      power_watts REAL NOT NULL DEFAULT 0,
      total_on_seconds INTEGER NOT NULL DEFAULT 0,
      last_changed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sensor_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      gas INTEGER NOT NULL,
      flame INTEGER NOT NULL,
      light INTEGER NOT NULL,
      distance INTEGER NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      gas_value INTEGER,
      flame_value INTEGER,
      source TEXT,
      notified_channels TEXT DEFAULT 'web',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      device_id TEXT NOT NULL,
      action_state INTEGER NOT NULL,
      time_hhmm TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_triggered_date TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  seedDefaults();
  saveDB();
  return db;
}

function saveDB() {
  if (!db) return;
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function runStmt(sql, params = [], persist = true) {
  db.run(sql, params);
  if (persist) saveDB();
}

function seedDefaults() {
  const userCount = queryOne('SELECT COUNT(*) AS cnt FROM users').cnt;
  if (userCount === 0) {
    runStmt(
      'INSERT INTO users (username, password, full_name, role) VALUES (?, ?, ?, ?)',
      ['admin', '123456', 'Quản trị viên Nhà Bếp', 'admin'],
      false
    );
    runStmt(
      'INSERT INTO users (username, password, full_name, role) VALUES (?, ?, ?, ?)',
      ['user', '123456', 'Thành viên (Chỉ xem)', 'viewer'],
      false
    );
  } else {
    const viewer = queryOne('SELECT id FROM users WHERE username = ?', ['user']);
    if (!viewer) {
      runStmt(
        'INSERT INTO users (username, password, full_name, role) VALUES (?, ?, ?, ?)',
        ['user', '123456', 'Thành viên (Chỉ xem)', 'viewer'],
        false
      );
    }
  }

  const deviceCount = queryOne('SELECT COUNT(*) AS cnt FROM devices').cnt;
  if (deviceCount === 0) {
    const now = new Date().toISOString();
    const defaultDevices = [
      ['light', 'Đèn bếp (10-15W Relay)', 'relay', 0, 12.0],
      ['fan', 'Quạt hút thông gió', 'relay', 0, 25.0],
      ['pump', 'Máy bơm dập cháy / Phun nước', 'relay', 0, 18.0],
      ['window_servo', 'Cửa sổ thông gió (Servo)', 'servo', 0, 2.5],
      ['door_servo', 'Cửa chính bếp (Servo)', 'servo', 0, 2.5],
      ['music_led', 'LED trang trí / Nháy nhạc', 'led', 0, 5.0]
    ];
    for (const [id, name, type, state, watts] of defaultDevices) {
      runStmt(
        'INSERT INTO devices (id, name, type, state, power_watts, total_on_seconds, last_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, name, type, state, watts, 0, now],
        false
      );
    }
  }

  const defaultSettings = {
    mode: 'auto',
    gas_warn: '400',
    gas_danger: '700',
    light_threshold: '350',
    door_distance: '25',
    project_name: 'NHA BEP THONG MINH',
    team_members: 'Nhom IoT - ESP32',
    telegram_bot_token: '',
    telegram_chat_id: '',
    alert_email: '',
    buzzer_muted: '0'
  };

  for (const [k, v] of Object.entries(defaultSettings)) {
    const existing = queryOne('SELECT key FROM settings WHERE key = ?', [k]);
    if (!existing) {
      runStmt('INSERT INTO settings (key, value) VALUES (?, ?)', [k, v], false);
    }
  }

  const scheduleCount = queryOne('SELECT COUNT(*) AS cnt FROM schedules').cnt;
  if (scheduleCount === 0) {
    runStmt(
      'INSERT INTO schedules (name, device_id, action_state, time_hhmm, enabled) VALUES (?, ?, ?, ?, ?)',
      ['Bật đèn bếp buổi tối', 'light', 1, '18:30', 1],
      false
    );
    runStmt(
      'INSERT INTO schedules (name, device_id, action_state, time_hhmm, enabled) VALUES (?, ?, ?, ?, ?)',
      ['Tắt đèn bếp ban đêm', 'light', 0, '23:00', 1],
      false
    );
  }

  const logCount = queryOne('SELECT COUNT(*) AS cnt FROM sensor_logs').cnt;
  if (logCount === 0) {
    const nowMs = Date.now();
    for (let i = 19; i >= 0; i--) {
      const ts = new Date(nowMs - i * 60000).toISOString();
      const gas = 180 + Math.round(Math.sin(i * 0.5) * 35 + Math.random() * 25);
      const light = 580 + Math.round(Math.cos(i * 0.3) * 60);
      const distance = 90 + Math.round(Math.random() * 40);
      runStmt(
        'INSERT INTO sensor_logs (source, gas, flame, light, distance, mode, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ['simulator', gas, 0, light, distance, 'auto', 'safe', ts],
        false
      );
    }
  }
}

module.exports = {
  initDB,
  saveDB,
  queryAll,
  queryOne,
  runStmt
};
