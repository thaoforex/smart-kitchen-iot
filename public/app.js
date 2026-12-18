let authToken = localStorage.getItem('sk_token') || '';
let currentUser = null;

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    logoutUser();
    throw new Error('Phiên đăng nhập hết hạn');
  }
  if (res.status === 403) {
    const err = await res.json().catch(() => ({}));
    alert(err.error || 'Bạn chỉ có quyền xem, không thể điều khiển!');
    throw new Error(err.error || 'Forbidden');
  }
  return res;
}

function showAuthOverlay(show) {
  document.getElementById('auth-overlay').classList.toggle('hidden', !show);
}

function applyUserUI(user) {
  currentUser = user;
  const roleLabel = user.role === 'admin' ? 'Admin' : 'Chỉ xem';
  document.getElementById('topbar-user-pill').textContent = `👤 ${user.full_name} (${roleLabel})`;
  showAuthOverlay(false);
}

function logoutUser() {
  authToken = '';
  currentUser = null;
  localStorage.removeItem('sk_token');
  showAuthOverlay(true);
}

document.getElementById('tab-login').addEventListener('click', () => {
  document.getElementById('tab-login').classList.add('active');
  document.getElementById('tab-register').classList.remove('active');
  document.getElementById('form-login').classList.remove('hidden');
  document.getElementById('form-register').classList.add('hidden');
});

document.getElementById('tab-register').addEventListener('click', () => {
  document.getElementById('tab-register').classList.add('active');
  document.getElementById('tab-login').classList.remove('active');
  document.getElementById('form-register').classList.remove('hidden');
  document.getElementById('form-login').classList.add('hidden');
});

document.getElementById('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('login-error');
  errEl.classList.add('hidden');
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: document.getElementById('login-username').value,
      password: document.getElementById('login-password').value
    })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    errEl.textContent = data.error || 'Đăng nhập thất bại';
    errEl.classList.remove('hidden');
    return;
  }
  authToken = data.token;
  localStorage.setItem('sk_token', authToken);
  applyUserUI(data.user);
});

document.getElementById('form-register').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('reg-error');
  errEl.classList.add('hidden');
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: document.getElementById('reg-fullname').value,
      username: document.getElementById('reg-username').value,
      password: document.getElementById('reg-password').value
    })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    errEl.textContent = data.error || 'Đăng ký thất bại';
    errEl.classList.remove('hidden');
    return;
  }
  authToken = data.token;
  localStorage.setItem('sk_token', authToken);
  applyUserUI(data.user);
});

document.getElementById('btn-logout').addEventListener('click', logoutUser);

async function checkSession() {
  if (!authToken) {
    showAuthOverlay(true);
    return;
  }
  try {
    const res = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${authToken}` } });
    if (!res.ok) throw new Error('Invalid');
    const data = await res.json();
    applyUserUI(data.user);
  } catch {
    logoutUser();
  }
}

const SCREEN_TITLES = {
  dashboard: 'Tổng quan hệ thống',
  controls: 'Điều khiển thiết bị & Giọng nói',
  automation: 'Hẹn giờ & Tự động hóa',
  analytics: 'Thống kê biểu đồ & Điện năng',
  alerts: 'Nhật ký cảnh báo & Báo cáo',
  hardware: 'Mô phỏng Proteus / ESP32 & Cài đặt'
};

let currentState = null;
let lcdPage = 0; // 0 = sensors, 1 = project/team info
let buzzerMutedLocal = false;
let liveChart = null;
let historyChart = null;
let energyChart = null;
let liveLabels = [];
let liveGasData = [];
let liveLightData = [];
let ws = null;
let audioCtx = null;
let lastBeepMs = 0;

function playBeep() {
  if (buzzerMutedLocal || (currentState && currentState.buzzerMuted)) return;
  const now = Date.now();
  if (now - lastBeepMs < 1500) return;
  lastBeepMs = now;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'square';
    osc.frequency.value = 880;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    setTimeout(() => osc.stop(), 220);
  } catch (_) {}
}

// Navigation
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.screen;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    document.getElementById(`screen-${target}`).classList.add('active');
    document.getElementById('page-title').textContent = SCREEN_TITLES[target] || target;

    if (target === 'analytics') loadAnalytics();
    if (target === 'alerts') loadAlerts();
    if (target === 'automation') loadSchedules();
  });
});

// WebSocket Connection
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'register', role: 'ui' }));
    document.getElementById('ws-status-pill').innerHTML = '<span class="dot online"></span> Đã kết nối Server';
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'state_update') {
      renderState(msg.payload);
    } else if (msg.type === 'device_command') {
      document.getElementById('json-command-live').textContent = JSON.stringify(msg.payload, null, 2);
    }
  };

  ws.onclose = () => {
    document.getElementById('ws-status-pill').innerHTML = '<span class="dot offline"></span> Mất kết nối — Đang thử lại...';
    setTimeout(connectWS, 2500);
  };
}

function initLiveChart() {
  const ctx = document.getElementById('liveChart').getContext('2d');
  liveChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: liveLabels,
      datasets: [
        {
          label: 'Khí Gas (ppm)',
          data: liveGasData,
          borderColor: '#f59e0b',
          backgroundColor: 'rgba(245,158,11,0.12)',
          tension: 0.3,
          fill: true
        },
        {
          label: 'Ánh sáng (lux)',
          data: liveLightData,
          borderColor: '#38bdf8',
          backgroundColor: 'rgba(56,189,248,0.08)',
          tension: 0.3,
          fill: false
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      scales: {
        x: { ticks: { color: '#94a3b8' }, grid: { color: '#1e293b' } },
        y: { ticks: { color: '#94a3b8' }, grid: { color: '#334155' } }
      },
      plugins: { legend: { labels: { color: '#f1f5f9' } } }
    }
  });
}

function renderState(state) {
  currentState = state;
  const { telemetry, mode, settings, devices, lcd } = state;

  // Topbar & Sidebar badges
  const modeBadge = document.getElementById('topbar-mode-badge');
  modeBadge.textContent = `Chế độ: ${mode.toUpperCase()}`;
  modeBadge.classList.toggle('manual', mode === 'manual');

  document.getElementById('btn-mode-auto').classList.toggle('active', mode === 'auto');
  document.getElementById('btn-mode-manual').classList.toggle('active', mode === 'manual');

  const pBadge = document.getElementById('badge-proteus');
  pBadge.textContent = `Proteus: ${telemetry.proteusConnected ? 'Online' : 'Off'}`;
  pBadge.classList.toggle('on', telemetry.proteusConnected);

  const eBadge = document.getElementById('badge-esp32');
  eBadge.textContent = `ESP32: ${telemetry.esp32Connected ? 'Online' : 'Off'}`;
  eBadge.classList.toggle('on', telemetry.esp32Connected);

  document.getElementById('last-source-text').textContent = `Nguồn dữ liệu: ${telemetry.source}`;

  // Sensors
  document.getElementById('val-gas').textContent = telemetry.gas;
  document.getElementById('val-light').textContent = telemetry.light;
  document.getElementById('val-distance').textContent = telemetry.distance;

  const gasCard = document.getElementById('card-gas');
  gasCard.classList.remove('warning', 'danger');
  const gasWarn = Number(settings.gas_warn || 400);
  const gasDanger = Number(settings.gas_danger || 700);
  if (telemetry.gas >= gasDanger) {
    gasCard.classList.add('danger');
    document.getElementById('meta-gas').textContent = 'NGUY HIỂM: Rò rỉ khí gas cao!';
  } else if (telemetry.gas >= gasWarn) {
    gasCard.classList.add('warning');
    document.getElementById('meta-gas').textContent = 'Cảnh báo: Khí gas vượt ngưỡng';
  } else {
    document.getElementById('meta-gas').textContent = 'Trạng thái: An toàn';
  }

  const flameCard = document.getElementById('card-flame');
  flameCard.classList.toggle('danger', telemetry.flame === 1);
  document.getElementById('val-flame').textContent = telemetry.flame ? 'CÓ CHÁY!' : 'An toàn';
  document.getElementById('meta-flame').textContent = telemetry.flame ? 'Đã kích hoạt máy bơm & còi!' : 'Không phát hiện tia lửa';

  const lightThreshold = Number(settings.light_threshold || 350);
  document.getElementById('meta-light').textContent = telemetry.light < lightThreshold ? 'Trời tối (Tự bật đèn)' : 'Đủ ánh sáng';

  const doorDist = Number(settings.door_distance || 25);
  document.getElementById('meta-distance').textContent = telemetry.distance <= doorDist ? 'Có người trước cửa' : 'Không có người';

  // Alert banner
  const banner = document.getElementById('global-alert-banner');
  const bannerText = document.getElementById('global-alert-text');
  if (telemetry.status === 'danger') {
    banner.classList.remove('hidden', 'warning');
    bannerText.textContent = telemetry.flame
      ? '🔥 CẢNH BÁO CHÁY! Phát hiện lửa trong nhà bếp — Hệ thống đã kích hoạt dập cháy & thông gió!'
      : `⚠️ NGUY HIỂM RÒ RỈ GAS (${telemetry.gas} ppm)! Đã mở cửa sổ & bật quạt hút!`;
    playBeep();
  } else if (telemetry.status === 'warning') {
    banner.classList.remove('hidden');
    banner.classList.add('warning');
    bannerText.textContent = `⚠️ Cảnh báo nồng độ khí gas tăng cao (${telemetry.gas} ppm).`;
  } else {
    banner.classList.add('hidden');
  }

  // LCD 16x2 Mirror
  if (lcdPage === 0) {
    document.getElementById('lcd-line-1').textContent = lcd[0];
    document.getElementById('lcd-line-2').textContent = lcd[1];
  } else {
    document.getElementById('lcd-line-1').textContent = (settings.project_name || 'NHA BEP THONG MINH').slice(0, 16).padEnd(16, ' ');
    document.getElementById('lcd-line-2').textContent = (settings.team_members || 'Nhom IoT - ESP32').slice(0, 16).padEnd(16, ' ');
  }

  // Quick devices & Controls screen
  renderDevices(devices, mode);

  // Live Chart push
  const timeLabel = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  liveLabels.push(timeLabel);
  liveGasData.push(telemetry.gas);
  liveLightData.push(telemetry.light);
  if (liveLabels.length > 25) {
    liveLabels.shift();
    liveGasData.shift();
    liveLightData.shift();
  }
  if (liveChart) liveChart.update();

  // Populate settings inputs if not currently focused
  fillSettingsForm(settings);
}

function renderDevices(devices, mode) {
  const quickGrid = document.getElementById('quick-devices-grid');
  quickGrid.innerHTML = devices
    .map((d) => {
      const isOn = d.state > 0;
      const label = d.type === 'servo' ? (isOn ? `Mở (${d.state}°)` : 'Đóng (0°)') : isOn ? 'BẬT' : 'TẮT';
      return `<div class="quick-chip">
        <span>${d.name}</span>
        <span class="status-tag ${isOn ? 'on' : 'off'}">${label}</span>
      </div>`;
    })
    .join('');

  const ctrlGrid = document.getElementById('device-controls-grid');
  ctrlGrid.innerHTML = devices
    .map((d) => {
      const isOn = d.state > 0;
      const stateLabel = d.type === 'servo' ? (isOn ? `Đang mở (${d.state}°)` : 'Đang đóng (0°)') : isOn ? 'ĐANG BẬT' : 'ĐANG TẮT';
      const nextVal = d.type === 'servo' ? (isOn ? 0 : 90) : isOn ? 0 : 1;
      const btnText = d.type === 'servo' ? (isOn ? 'Đóng lại' : 'Mở ra (90°)') : isOn ? 'Tắt thiết bị' : 'Bật thiết bị';
      return `<div class="card device-card">
        <div>
          <div class="card-header">
            <h3>${d.name}</h3>
            <span class="status-tag ${isOn ? 'on' : 'off'}">${stateLabel}</span>
          </div>
          <p class="hint">Công suất: ${d.power_watts} W | Loại: ${d.type.toUpperCase()}</p>
        </div>
        <button class="btn ${isOn ? 'btn-danger' : 'btn-primary'}" onclick="toggleDevice('${d.id}', ${nextVal})">
          ${btnText}
        </button>
      </div>`;
    })
    .join('');
}

async function toggleDevice(deviceId, nextVal) {
  await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'manual', devices: { [deviceId]: nextVal } })
  });
}

document.getElementById('btn-mode-auto').addEventListener('click', () => setMode('auto'));
document.getElementById('btn-mode-manual').addEventListener('click', () => setMode('manual'));

async function setMode(mode) {
  await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode })
  });
}

document.getElementById('btn-lcd-page').addEventListener('click', () => {
  lcdPage = lcdPage === 0 ? 1 : 0;
  if (currentState) renderState(currentState);
});

document.getElementById('btn-mute-buzzer').addEventListener('click', () => {
  buzzerMutedLocal = !buzzerMutedLocal;
  document.getElementById('btn-mute-buzzer').textContent = buzzerMutedLocal ? '🔕 Âm báo: Tắt' : '🔔 Âm báo: Bật';
});

document.getElementById('btn-ack-alert').addEventListener('click', async () => {
  buzzerMutedLocal = true;
  document.getElementById('btn-mute-buzzer').textContent = '🔕 Âm báo: Tắt';
  await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ buzzer_muted: 1 })
  });
});

// Voice Control (Web Speech API)
let recognition = null;
let isListening = false;
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

document.getElementById('btn-voice-toggle').addEventListener('click', () => {
  if (!SpeechRecognition) {
    document.getElementById('voice-status').textContent = 'Trình duyệt không hỗ trợ Web Speech API (Hãy dùng Chrome hoặc Edge).';
    return;
  }
  if (!recognition) {
    recognition = new SpeechRecognition();
    recognition.lang = 'vi-VN';
    recognition.continuous = false;
    recognition.interimResults = false;

    recognition.onresult = async (e) => {
      const text = e.results[0][0].transcript.toLowerCase();
      document.getElementById('voice-transcript').textContent = text;
      await handleVoiceCommand(text);
    };
    recognition.onend = () => {
      isListening = false;
      document.getElementById('btn-voice-toggle').textContent = '🎤 Bắt đầu nghe lệnh';
      document.getElementById('voice-status').textContent = 'Đã xử lý xong. Nhấn nút để nói tiếp.';
    };
    recognition.onerror = (err) => {
      document.getElementById('voice-status').textContent = `Lỗi micro: ${err.error}`;
    };
  }
  if (!isListening) {
    isListening = true;
    recognition.start();
    document.getElementById('btn-voice-toggle').textContent = '🛑 Đang nghe...';
    document.getElementById('voice-status').textContent = 'Hãy đọc lệnh (ví dụ: "Bật đèn")...';
  } else {
    recognition.stop();
  }
});

async function handleVoiceCommand(text) {
  if (text.includes('tự động') || text.includes('auto')) return setMode('auto');
  if (text.includes('bật đèn')) return toggleDevice('light', 1);
  if (text.includes('tắt đèn')) return toggleDevice('light', 0);
  if (text.includes('bật quạt')) return toggleDevice('fan', 1);
  if (text.includes('tắt quạt')) return toggleDevice('fan', 0);
  if (text.includes('mở cửa sổ')) return toggleDevice('window_servo', 90);
  if (text.includes('đóng cửa sổ')) return toggleDevice('window_servo', 0);
  if (text.includes('mở cửa')) return toggleDevice('door_servo', 90);
  if (text.includes('đóng cửa')) return toggleDevice('door_servo', 0);
  if (text.includes('bật bơm') || text.includes('máy bơm')) return toggleDevice('pump', 1);
  if (text.includes('tắt bơm')) return toggleDevice('pump', 0);
  if (text.includes('nhạc') || text.includes('led')) return toggleDevice('music_led', text.includes('tắt') ? 0 : 1);
  document.getElementById('voice-status').textContent = 'Không nhận diện được lệnh hợp lệ.';
}

// Settings & Thresholds
let settingsLoadedOnce = false;
function fillSettingsForm(s) {
  if (settingsLoadedOnce) return;
  settingsLoadedOnce = true;
  document.getElementById('set-gas-warn').value = s.gas_warn || 400;
  document.getElementById('set-gas-danger').value = s.gas_danger || 700;
  document.getElementById('set-light-threshold').value = s.light_threshold || 350;
  document.getElementById('set-door-distance').value = s.door_distance || 25;
  document.getElementById('set-project-name').value = s.project_name || '';
  document.getElementById('set-team-members').value = s.team_members || '';
  document.getElementById('set-tele-token').value = s.telegram_bot_token || '';
  document.getElementById('set-tele-chat').value = s.telegram_chat_id || '';
  document.getElementById('set-alert-email').value = s.alert_email || '';
}

document.getElementById('form-thresholds').addEventListener('submit', async (e) => {
  e.preventDefault();
  await saveSettings({
    gas_warn: document.getElementById('set-gas-warn').value,
    gas_danger: document.getElementById('set-gas-danger').value,
    light_threshold: document.getElementById('set-light-threshold').value,
    door_distance: document.getElementById('set-door-distance').value
  });
  alert('Đã lưu ngưỡng tự động!');
});

document.getElementById('form-system-settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  await saveSettings({
    project_name: document.getElementById('set-project-name').value,
    team_members: document.getElementById('set-team-members').value,
    telegram_bot_token: document.getElementById('set-tele-token').value,
    telegram_chat_id: document.getElementById('set-tele-chat').value,
    alert_email: document.getElementById('set-alert-email').value
  });
  alert('Đã lưu cấu hình hệ thống!');
});

async function saveSettings(payload) {
  await apiFetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

// Schedules
async function loadSchedules() {
  const res = await fetch('/api/schedules');
  const data = await res.json();
  const list = document.getElementById('schedules-list');
  list.innerHTML = data.schedules
    .map(
      (s) => `<div class="schedule-item">
        <div>
          <strong>${s.time_hhmm}</strong> — ${s.name}
          <div class="hint">${s.device_id} → ${s.action_state ? 'BẬT' : 'TẮT'}</div>
        </div>
        <button class="btn btn-danger btn-sm" onclick="deleteSchedule(${s.id})">Xóa</button>
      </div>`
    )
    .join('');
}

document.getElementById('form-schedule').addEventListener('submit', async (e) => {
  e.preventDefault();
  await apiFetch('/api/schedules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: document.getElementById('sched-name').value,
      device_id: document.getElementById('sched-device').value,
      action_state: Number(document.getElementById('sched-action').value),
      time_hhmm: document.getElementById('sched-time').value
    })
  });
  document.getElementById('sched-name').value = '';
  loadSchedules();
});

async function deleteSchedule(id) {
  await apiFetch(`/api/schedules/${id}`, { method: 'DELETE' });
  loadSchedules();
}

// Analytics
async function loadAnalytics() {
  const res = await fetch('/api/analytics?limit=40');
  const data = await res.json();

  const labels = data.logs.map((l) => new Date(l.created_at).toLocaleTimeString('vi-VN', { hour12: false }));
  const gasVals = data.logs.map((l) => l.gas);
  const lightVals = data.logs.map((l) => l.light);

  if (historyChart) historyChart.destroy();
  historyChart = new Chart(document.getElementById('historyChart').getContext('2d'), {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Khí Gas (ppm)', data: gasVals, borderColor: '#f59e0b', tension: 0.3 },
        { label: 'Ánh sáng (lux)', data: lightVals, borderColor: '#38bdf8', tension: 0.3 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: { x: { ticks: { color: '#94a3b8' } }, y: { ticks: { color: '#94a3b8' } } },
      plugins: { legend: { labels: { color: '#f1f5f9' } } }
    }
  });

  if (energyChart) energyChart.destroy();
  energyChart = new Chart(document.getElementById('energyChart').getContext('2d'), {
    type: 'bar',
    data: {
      labels: data.energyStats.map((e) => e.name),
      datasets: [
        {
          label: 'Điện năng tiêu thụ (Wh)',
          data: data.energyStats.map((e) => e.energy_wh),
          backgroundColor: '#22c55e'
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: { x: { ticks: { color: '#94a3b8' } }, y: { ticks: { color: '#94a3b8' } } },
      plugins: { legend: { labels: { color: '#f1f5f9' } } }
    }
  });

  document.getElementById('energy-table-body').innerHTML = data.energyStats
    .map(
      (e) => `<tr>
        <td>${e.name}</td>
        <td>${e.power_watts} W</td>
        <td><span class="status-tag ${e.state > 0 ? 'on' : 'off'}">${e.state > 0 ? 'Đang bật' : 'Tắt'}</span></td>
        <td>${e.active_seconds} s</td>
        <td><strong>${e.energy_wh} Wh</strong></td>
      </tr>`
    )
    .join('');
}

document.getElementById('btn-refresh-analytics').addEventListener('click', loadAnalytics);

// Alerts
async function loadAlerts() {
  const sev = document.getElementById('filter-alert-severity').value;
  const res = await fetch(`/api/alerts?severity=${sev}`);
  const data = await res.json();
  document.getElementById('alerts-table-body').innerHTML = data.alerts
    .map(
      (a) => `<tr>
        <td>#${a.id}</td>
        <td><span class="status-tag ${a.severity}">${a.severity.toUpperCase()}</span></td>
        <td>${a.message}</td>
        <td>${a.gas_value ?? '-'}</td>
        <td>${a.flame_value ? 'Có lửa' : 'Không'}</td>
        <td>${a.source || '-'}</td>
        <td>${a.notified_channels}</td>
        <td>${new Date(a.created_at).toLocaleString('vi-VN')}</td>
      </tr>`
    )
    .join('');
}

document.getElementById('filter-alert-severity').addEventListener('change', loadAlerts);
document.getElementById('btn-print-report').addEventListener('click', () => window.print());

// Simulator Panel
const simGas = document.getElementById('sim-gas');
const simLight = document.getElementById('sim-light');
const simDist = document.getElementById('sim-dist');
const simFlame = document.getElementById('sim-flame');

simGas.oninput = () => (document.getElementById('sim-gas-lbl').textContent = simGas.value);
simLight.oninput = () => (document.getElementById('sim-light-lbl').textContent = simLight.value);
simDist.oninput = () => (document.getElementById('sim-dist-lbl').textContent = simDist.value);

async function sendSimTelemetry() {
  await fetch('/api/telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'simulator',
      gas: Number(simGas.value),
      flame: simFlame.checked ? 1 : 0,
      light: Number(simLight.value),
      distance: Number(simDist.value)
    })
  });
}

document.getElementById('btn-sim-send').addEventListener('click', sendSimTelemetry);
document.getElementById('btn-sim-fire').addEventListener('click', () => {
  simGas.value = 820;
  simGas.oninput();
  simFlame.checked = true;
  sendSimTelemetry();
});
document.getElementById('btn-sim-reset').addEventListener('click', () => {
  simGas.value = 180;
  simLight.value = 650;
  simDist.value = 110;
  simFlame.checked = false;
  simGas.oninput();
  simLight.oninput();
  simDist.oninput();
  sendSimTelemetry();
});

// Boot
checkSession();
initLiveChart();
connectWS();
