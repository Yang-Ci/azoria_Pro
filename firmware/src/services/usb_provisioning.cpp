#include "services/usb_provisioning.h"

#include <Arduino.h>
#include <WiFi.h>
#include <atomic>

#include "services/device_config.h"
#include "platform/board.h"
#include "platform/touch_samples.h"
#include "features/touch_extras/view.h"
#include "features/wallpaper/wallpaper.h"
#include "features/display_control/usage_view.h"
#include "features/display_control/computer_view.h"
#include "features/display_control/power_view.h"
#include "features/display_control/screen.h"

namespace {

String input;
std::atomic<bool> wifi_busy{false};
constexpr uint16_t kScreenWidth = 480;
constexpr uint16_t kScreenHeight = 480;
constexpr size_t kScreenshotBytes =
    static_cast<size_t>(kScreenWidth) * kScreenHeight * sizeof(uint16_t);

int hexValue(char value) {
  if (value >= '0' && value <= '9') return value - '0';
  if (value >= 'a' && value <= 'f') return value - 'a' + 10;
  if (value >= 'A' && value <= 'F') return value - 'A' + 10;
  return -1;
}

String urlDecode(const String &value) {
  String result;
  result.reserve(value.length());
  for (size_t i = 0; i < value.length(); ++i) {
    if (value[i] == '+') {
      result += ' ';
    } else if (value[i] == '%' && i + 2 < value.length()) {
      int high = hexValue(value[i + 1]);
      int low = hexValue(value[i + 2]);
      if (high >= 0 && low >= 0) {
        result += static_cast<char>((high << 4) | low);
        i += 2;
      } else {
        result += value[i];
      }
    } else {
      result += value[i];
    }
  }
  return result;
}

String urlEncode(const String &value) {
  constexpr char hex[] = "0123456789ABCDEF";
  String result;
  result.reserve(value.length() * 2);
  for (size_t i = 0; i < value.length(); ++i) {
    uint8_t byte = static_cast<uint8_t>(value[i]);
    if ((byte >= 'a' && byte <= 'z') || (byte >= 'A' && byte <= 'Z') ||
        (byte >= '0' && byte <= '9') || byte == '-' || byte == '_' ||
        byte == '.' || byte == '~') {
      result += static_cast<char>(byte);
    } else {
      result += '%';
      result += hex[byte >> 4];
      result += hex[byte & 0x0F];
    }
  }
  return result;
}

String formValue(const String &form, const char *key) {
  String marker = String(key) + "=";
  int start = form.indexOf(marker);
  while (start > 0 && form[start - 1] != '&') start = form.indexOf(marker, start + 1);
  if (start < 0) return {};
  start += marker.length();
  int end = form.indexOf('&', start);
  if (end < 0) end = form.length();
  return urlDecode(form.substring(start, end));
}

bool waitForWiFi(uint32_t timeout_ms) {
  uint32_t started = millis();
  while (WiFi.status() != WL_CONNECTED &&
         millis() - started < timeout_ms) {
    delay(50);
  }
  return WiFi.status() == WL_CONNECTED;
}

void restoreSavedWiFi(const DeviceConfig &saved) {
  Serial.println("AZORIA_RESTORING saved Wi-Fi");
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(false, true, 1000);
  WiFi.mode(WIFI_STA);
  WiFi.begin(saved.ssid.c_str(), saved.password.c_str());
  if (waitForWiFi(20000)) {
    WiFi.setAutoReconnect(true);
    Serial.printf("AZORIA_WIFI_RESTORED ip=%s\n",
                  WiFi.localIP().toString().c_str());
    return;
  }
  WiFi.disconnect(false, true, 1000);
  WiFi.setAutoReconnect(false);
  Serial.println("AZORIA_RESTORE_FAILED saved Wi-Fi is unavailable");
}

void scanNetworks() {
  Serial.println("AZORIA_SCAN_STARTED");
  DeviceConfig saved_config;
  const bool has_saved_wifi = loadDeviceConfig(saved_config) &&
                              !saved_config.ssid.isEmpty();

  // esp_wifi_scan_start rejects a scan while the station is still associating
  // with an unavailable saved network. Pause that retry before scanning, then
  // resume it afterwards so USB provisioning works away from the old router.
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(false, false, 1000);
  WiFi.mode(WIFI_STA);
  delay(100);
  WiFi.scanDelete();
  int count = WiFi.scanNetworks(false, false);
  if (count == WIFI_SCAN_FAILED) {
    // A failed driver allocation or an interrupted association can leave the
    // station interface present but unable to start a scan. Recreate it once
    // before reporting failure to Desktop.
    Serial.println("AZORIA_SCAN_RETRY resetting Wi-Fi driver");
    WiFi.scanDelete();
    WiFi.disconnect(true, false, 1000);
    delay(200);
    WiFi.mode(WIFI_STA);
    delay(300);
    count = WiFi.scanNetworks(false, false);
  }
  if (count < 0) {
    Serial.printf("AZORIA_ERROR Wi-Fi scan failed (%d)\n", count);
    Serial.println("AZORIA_NETWORKS_DONE");
    if (has_saved_wifi) {
      WiFi.setAutoReconnect(true);
      WiFi.begin(saved_config.ssid.c_str(), saved_config.password.c_str());
    }
    return;
  }

  String seen[24];
  size_t seen_count = 0;
  for (int index = 0; index < count && seen_count < 24; ++index) {
    String ssid = WiFi.SSID(index);
    if (ssid.isEmpty()) continue;
    bool duplicate = false;
    for (size_t prior = 0; prior < seen_count; ++prior) {
      if (seen[prior] == ssid) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    seen[seen_count++] = ssid;
    Serial.printf("AZORIA_NETWORK ssid=%s&rssi=%ld&secure=%d\n",
                  urlEncode(ssid).c_str(), static_cast<long>(WiFi.RSSI(index)),
                  WiFi.encryptionType(index) == WIFI_AUTH_OPEN ? 0 : 1);
  }
  WiFi.scanDelete();
  Serial.println("AZORIA_NETWORKS_DONE");
  if (has_saved_wifi) {
    WiFi.setAutoReconnect(true);
    WiFi.begin(saved_config.ssid.c_str(), saved_config.password.c_str());
  }
}

void testCredentials(const DeviceConfig &config) {
  DeviceConfig saved_config;
  bool has_saved_config = loadDeviceConfig(saved_config);
  Serial.println("AZORIA_CONNECTING testing Wi-Fi credentials");
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(false, true, 1000);
  WiFi.begin(config.ssid.c_str(), config.password.c_str());
  if (!waitForWiFi(20000)) {
    WiFi.disconnect(false, true, 1000);
    Serial.println("AZORIA_ERROR Wi-Fi connection failed; check the password");
    Serial.flush();
    // The new credentials were only tested and were never saved. Bring the
    // previous network back so a typo cannot strand an already configured
    // controller or interrupt its normal Desktop connection.
    if (has_saved_config && !saved_config.ssid.isEmpty()) restoreSavedWiFi(saved_config);
    return;
  }

  if (!saveDeviceConfig(config)) {
    WiFi.disconnect(false, true, 1000);
    Serial.println("AZORIA_ERROR configuration save failed");
    Serial.flush();
    if (has_saved_config && !saved_config.ssid.isEmpty()) restoreSavedWiFi(saved_config);
    return;
  }
  WiFi.setAutoReconnect(true);
  Serial.printf("AZORIA_DEVICE_ID %s\n", touchDeviceId().c_str());
  Serial.printf("AZORIA_WIFI_OK ip=%s\n", WiFi.localIP().toString().c_str());
  Serial.println("AZORIA_OK configuration saved");
  Serial.flush();
  delay(250);
  ESP.restart();
}

// The main task keeps servicing LVGL, BLE and USB throughout a scan or association.
void startWiFiJob(const DeviceConfig *config) {
  if (wifi_busy.exchange(true)) {
    Serial.println("AZORIA_ERROR Wi-Fi operation in progress");
    return;
  }
  static DeviceConfig candidate;
  if (config) candidate = *config;
  const auto run = [](void *arg) {
    if (arg) testCredentials(*static_cast<DeviceConfig *>(arg));
    else scanNetworks();
    wifi_busy.store(false);
    vTaskDelete(nullptr);
  };
  if (xTaskCreate(run, "usb-wifi", 6144, config ? &candidate : nullptr, 1, nullptr) != pdPASS) {
    wifi_busy.store(false);
    Serial.println("AZORIA_ERROR unable to start Wi-Fi operation");
  }
}

void sendScreenshot(void *source) {
  if (!source) {
    Serial.println("AZORIA_SCREENSHOT_ERROR framebuffer unavailable");
    return;
  }
  // USB commands and LVGL rendering run sequentially on the main task. DMA
  // only reads this buffer while Serial.write blocks, so streaming it directly
  // keeps the frame stable without reserving another 460 KB of scarce PSRAM.
  Serial.printf("AZORIA_SCREENSHOT_BEGIN %u %u RGB565LE %u\n", kScreenWidth,
                kScreenHeight, static_cast<unsigned>(kScreenshotBytes));
  Serial.flush();
  Serial.write(static_cast<const uint8_t *>(source), kScreenshotBytes);
  Serial.flush();
  Serial.println("AZORIA_SCREENSHOT_END");
}

void handleLine(String line) {
  line.trim();
  if (line == "AZORIA_IDENTIFY") {
    Serial.println("AZORIA_TOUCH_V1");
    return;
  }
  if (line == "AZORIA_SCREENSHOT" || line == "AZORIA_SCREENSHOT 0") {
    sendScreenshot(Board::frameBuffer(0));
    return;
  }
  if (line == "AZORIA_SCREENSHOT 1") {
    sendScreenshot(Board::frameBuffer(1));
    return;
  }
  if (line == "AZORIA_SCREENSHOT CURRENT") {
    sendScreenshot(Board::currentFrameBuffer());
    return;
  }
  if (line == "AZORIA_TOUCH_EXTRAS") { DisplayControl::openTouchExtras(); return; }
  if (line.startsWith("AZORIA_ALBUM_CONTACT ")) {
    int x, y, end_x, end_y, duration;
    char extra;
    const bool ok = (Wallpaper::active() || TouchExtras::visible()) &&
        sscanf(line.c_str(), "AZORIA_ALBUM_CONTACT %d %d %d %d %d%c", &x, &y, &end_x, &end_y, &duration, &extra) == 5 &&
        TouchSamples::replayAlbumContact(x, y, end_x, end_y, duration);
    Serial.println(ok ? "AZORIA_ALBUM_CONTACT_OK" : "AZORIA_ALBUM_CONTACT_REJECTED");
    return;
  }
  if (line == "AZORIA_WALLPAPER_STATE") {
    Serial.printf("AZORIA_WALLPAPER_STATE storage=%s limit=%u hash=%s\n",
                  Wallpaper::storageKind(), static_cast<unsigned>(Wallpaper::packageLimit()),
                  Wallpaper::currentHash().c_str());
    return;
  }
  if (line == "AZORIA_WALLPAPER") { Wallpaper::show(Wallpaper::OpenMode::Diagnostic); Serial.println("AZORIA_WALLPAPER_READY"); return; }
  if (line == "AZORIA_WALLPAPER_OPEN") {
    DisplayControl::openHomeWallpaper();
    Serial.println("AZORIA_WALLPAPER_OPEN_HANDLED");
    return;
  }
  if (line == "AZORIA_WALLPAPER_CLOSE") { DisplayControl::noteInteraction(); Wallpaper::hide(); Serial.println("AZORIA_WALLPAPER_CLOSED"); return; }
  if (line == "AZORIA_DISPLAY_STATE") {
    Serial.printf("AZORIA_DISPLAY_STATE rotation=%u frame_rotation=%u\n",
                  Board::rotation(), Board::currentFrameBufferRotation());
    return;
  }
  if (line == "AZORIA_USAGE 0" || line == "AZORIA_USAGE 1") {
    DisplayControl::openUsagePage(line.endsWith("1") ? 1 : 0);
    Serial.println(DisplayControl::UsageView::active() ? "AZORIA_USAGE_READY" : "AZORIA_USAGE_UNAVAILABLE");
    return;
  }
  if (line == "AZORIA_PC_STATUS") {
    DisplayControl::UsageView::hide();
    DisplayControl::ComputerView::show();
    Serial.println(DisplayControl::ComputerView::active() ? "AZORIA_PC_STATUS_READY" : "AZORIA_PC_STATUS_UNAVAILABLE");
    return;
  }
  if (line == "AZORIA_PC_STATUS_CLOSE") {
    DisplayControl::ComputerView::hide();
    Serial.println("AZORIA_PC_STATUS_CLOSED");
    return;
  }
  if (line == "AZORIA_POWER") {
    DisplayControl::wakeScreenTemporarily();
    DisplayControl::UsageView::hide(); DisplayControl::ComputerView::hide(); DisplayControl::PowerView::show();
    Serial.println(DisplayControl::PowerView::active() ? "AZORIA_POWER_READY" : "AZORIA_POWER_UNAVAILABLE");
    return;
  }
  if (line == "AZORIA_POWER_SCROLL") {
    DisplayControl::PowerView::runScrollDiagnostics();
    Serial.println("AZORIA_POWER_SCROLL_READY"); return;
  }
  if (line == "AZORIA_POWER_CLOSE") { DisplayControl::PowerView::hide(); Serial.println("AZORIA_POWER_CLOSED"); return; }
  if (line == "AZORIA_REBOOT") {
    Serial.println("AZORIA_OK rebooting");
    Serial.flush();
    delay(100);
    ESP.restart();
    return;
  }
  if (line == "AZORIA_SCAN") {
    startWiFiJob(nullptr);
    return;
  }
  if (line == "AZORIA_TOUCH_DIAG") {
    Board::printTouchDiagnostics();
    Board::TouchSnapshot snapshot;
    if (!Board::readTouchSnapshot(snapshot)) {
      Serial.println("AZORIA_TOUCH_ERROR snapshot read failed");
      return;
    }
    Board::printTouchSnapshot(snapshot);
    Serial.println("AZORIA_TOUCH_DIAG_DONE");
    return;
  }
  if (line == "AZORIA_TOUCH_TEST") {
    Board::printTouchDiagnostics();
    Serial.println("AZORIA_TOUCH_TEST_BEGIN 10000");
    Board::TouchSnapshot previous{};
    bool have_previous = false;
    uint32_t started = millis();
    while (millis() - started < 10000) {
      Board::TouchSnapshot snapshot;
      if (!Board::readTouchSnapshot(snapshot)) {
        Board::printTouchSnapshot(snapshot);
        have_previous = false;
      } else if (!have_previous || snapshot.status != previous.status ||
                 memcmp(snapshot.raw, previous.raw, sizeof(snapshot.raw)) != 0) {
        Board::printTouchSnapshot(snapshot);
        previous = snapshot;
        have_previous = true;
      }
      delay(10);
    }
    Serial.println("AZORIA_TOUCH_TEST_END");
    return;
  }
  constexpr char pair_prefix[] = "AZORIA_PAIR ";
  if (line.startsWith(pair_prefix)) {
    if (usbWiFiBusy()) { Serial.println("AZORIA_ERROR Wi-Fi operation in progress"); return; }
    String token = formValue(line.substring(sizeof(pair_prefix) - 1), "token");
    if (token.length() < 20 || token.length() > 128) {
      Serial.println("AZORIA_ERROR invalid pairing token");
      return;
    }
    DeviceConfig config;
    loadDeviceConfig(config);
    config.token = token;
    if (config.port == 0) config.port = 8732;
    if (!config.valid()) {
      Serial.println("AZORIA_ERROR invalid pairing configuration");
      return;
    }
    if (!saveDeviceConfig(config)) {
      Serial.println("AZORIA_ERROR configuration save failed");
      return;
    }
    Serial.println("AZORIA_OK Bluetooth pairing saved");
    Serial.flush();
    delay(250);
    ESP.restart();
    return;
  }
  constexpr char prefix[] = "AZORIA_CONFIG ";
  if (!line.startsWith(prefix)) return;

  String form = line.substring(sizeof(prefix) - 1);
  DeviceConfig config;
  config.ssid = formValue(form, "ssid");
  config.password = formValue(form, "pass");
  config.host = formValue(form, "host");
  const String port = formValue(form, "port");
  const long number = port.toInt();
  if (number < 1 || number > 65535 || strspn(port.c_str(), "0123456789") != port.length()) {
    Serial.println("AZORIA_ERROR invalid configuration");
    return;
  }
  config.port = static_cast<uint16_t>(number);
  config.token = formValue(form, "token");
  if (config.ssid.isEmpty() || !config.valid()) {
    Serial.println("AZORIA_ERROR invalid configuration");
    return;
  }

  startWiFiJob(&config);
}

}  // namespace

void beginUsbProvisioning() {
  input.reserve(512);
  Serial.println("AZORIA_READY usb provisioning");
}

void usbProvisioningLoop() {
  static uint32_t last_ready = 0;
  static bool discard_line = false;
  if (millis() - last_ready >= 5000) {
    Serial.println("AZORIA_READY usb provisioning");
    last_ready = millis();
  }
  while (Serial.available()) {
    char value = static_cast<char>(Serial.read());
    if (discard_line) {
      if (value == '\n') discard_line = false;
      continue;
    }
    if (value == '\r') continue;
    if (value == '\n') {
      handleLine(input);
      input = "";
    } else if (input.length() < 768) {
      input += value;
    } else {
      input = "";
      discard_line = true;
      Serial.println("AZORIA_ERROR command too long");
    }
  }
}

bool usbWiFiBusy() { return wifi_busy.load(); }
