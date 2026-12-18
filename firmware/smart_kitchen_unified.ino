/**
 * Code mẫu đồng nhất cho Proteus (Arduino/ESP32 UART) và Mạch thật (ESP32 WiFi)
 * - Khi mô phỏng trên Proteus: giữ nguyên USE_WIFI = 0 (giao tiếp qua COMPIM UART 9600)
 * - Khi nạp lên ESP32 thật: đổi USE_WIFI = 1, điền WiFi & IP máy chạy Web Server
 *
 * Thư viện cần cài trong Arduino IDE: ArduinoJson, LiquidCrystal_I2C, ESP32Servo (hoặc Servo)
 */

#define USE_WIFI 0 // 0 = Proteus UART (COMPIM), 1 = ESP32 WiFi thật

#if USE_WIFI
  #include <WiFi.h>
  #include <HTTPClient.h>
  const char* WIFI_SSID = "TEN_WIFI_CUA_BAN";
  const char* WIFI_PASS = "MAT_KHAU_WIFI";
  const char* SERVER_URL = "http://192.168.1.100:3000/api/telemetry";
#endif

// Khai báo chân linh kiện (tùy chỉnh theo sơ đồ Proteus / ESP32 của bạn)
const int PIN_GAS      = A0; // ESP32 dùng GPIO 34
const int PIN_LIGHT    = A1; // ESP32 dùng GPIO 35
const int PIN_FLAME    = 2;  // Digital input (0 hoặc 1 tùy module)
const int PIN_TRIG     = 3;
const int PIN_ECHO     = 4;
const int PIN_BTN_MODE = 5;  // Nút bấm chuyển trang LCD / chế độ

const int PIN_RELAY_LIGHT = 6;
const int PIN_RELAY_FAN   = 7;
const int PIN_RELAY_PUMP  = 8;
const int PIN_BUZZER      = 9;
const int PIN_MUSIC_LED   = 10;

unsigned long lastSendMs = 0;

int readDistanceCm() {
  digitalWrite(PIN_TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(PIN_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PIN_TRIG, LOW);
  long duration = pulseIn(PIN_ECHO, HIGH, 25000);
  if (duration == 0) return 150;
  return (int)(duration * 0.034 / 2);
}

void setup() {
  Serial.begin(9600);
  pinMode(PIN_FLAME, INPUT);
  pinMode(PIN_TRIG, OUTPUT);
  pinMode(PIN_ECHO, INPUT);
  pinMode(PIN_BTN_MODE, INPUT_PULLUP);

  pinMode(PIN_RELAY_LIGHT, OUTPUT);
  pinMode(PIN_RELAY_FAN, OUTPUT);
  pinMode(PIN_RELAY_PUMP, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_MUSIC_LED, OUTPUT);

#if USE_WIFI
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
  }
#endif
}

void applyCommandJson(String jsonStr) {
  // Parse đơn giản hoặc dùng ArduinoJson để điều khiển Relay/Servo đồng bộ từ Web
  if (jsonStr.indexOf("\"light\":1") >= 0) digitalWrite(PIN_RELAY_LIGHT, HIGH);
  else if (jsonStr.indexOf("\"light\":0") >= 0) digitalWrite(PIN_RELAY_LIGHT, LOW);

  if (jsonStr.indexOf("\"fan\":1") >= 0) digitalWrite(PIN_RELAY_FAN, HIGH);
  else if (jsonStr.indexOf("\"fan\":0") >= 0) digitalWrite(PIN_RELAY_FAN, LOW);

  if (jsonStr.indexOf("\"pump\":1") >= 0) digitalWrite(PIN_RELAY_PUMP, HIGH);
  else if (jsonStr.indexOf("\"pump\":0") >= 0) digitalWrite(PIN_RELAY_PUMP, LOW);

  if (jsonStr.indexOf("\"music_led\":1") >= 0) digitalWrite(PIN_MUSIC_LED, HIGH);
  else if (jsonStr.indexOf("\"music_led\":0") >= 0) digitalWrite(PIN_MUSIC_LED, LOW);
}

void loop() {
  // Nhận lệnh từ Web gửi xuống qua Serial (Proteus)
  if (Serial.available()) {
    String cmd = Serial.readStringUntil('\n');
    cmd.trim();
    if (cmd.startsWith("{")) {
      applyCommandJson(cmd);
    }
  }

  // Gửi dữ liệu cảm biến mỗi 1.5 giây
  if (millis() - lastSendMs >= 1500) {
    lastSendMs = millis();

    int gasVal = analogRead(PIN_GAS);
    int lightVal = analogRead(PIN_LIGHT);
    int flameVal = digitalRead(PIN_FLAME) == LOW ? 1 : 0; // Đảo nếu module active-LOW
    int distCm = readDistanceCm();

    String payload = "{";
    payload += "\"source\":\"" + String(USE_WIFI ? "esp32" : "proteus") + "\",";
    payload += "\"gas\":" + String(gasVal) + ",";
    payload += "\"flame\":" + String(flameVal) + ",";
    payload += "\"light\":" + String(lightVal) + ",";
    payload += "\"distance\":" + String(distCm);
    payload += "}";

#if USE_WIFI
    if (WiFi.status() == WL_CONNECTED) {
      HTTPClient http;
      http.begin(SERVER_URL);
      http.addHeader("Content-Type", "application/json");
      int code = http.POST(payload);
      if (code > 0) {
        String resp = http.getString();
        applyCommandJson(resp);
      }
      http.end();
    }
#else
    Serial.println(payload);
#endif
  }
}
